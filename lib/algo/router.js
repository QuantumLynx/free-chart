// Algo order router (MVP: INTERNAL_PAPER) + JSONL execution log.

import fs from "node:fs";
import path from "node:path";
import * as store from "../store.js";
import { checkRisk } from "./risk.js";
import { checkFeedQuality } from "./reconcile.js";
import { AlpacaBroker } from "./brokers/alpaca.js";
import { OandaBroker } from "./brokers/oanda.js";
import { sendAlgoWebhook } from "./notify.js";

function logFile() {
  return path.join(store.DATA_DIR, "algo-log.jsonl");
}

export function appendAlgoLog(entry) {
  const rec = { ts: new Date().toISOString(), ...entry };
  fs.mkdirSync(store.DATA_DIR, { recursive: true });
  fs.appendFileSync(logFile(), JSON.stringify(rec) + "\n");
  return rec;
}

export function readAlgoLogs(limit = 100) {
  const maxLines = Math.max(1, Math.min(Number(limit) || 100, 1000));
  const MAX_TAIL_BYTES = 256 * 1024;
  try {
    const file = logFile();
    const st = fs.statSync(file);
    let text;
    if (st.size > MAX_TAIL_BYTES) {
      const fd = fs.openSync(file, "r");
      try {
        const buf = Buffer.alloc(MAX_TAIL_BYTES);
        fs.readSync(fd, buf, 0, MAX_TAIL_BYTES, st.size - MAX_TAIL_BYTES);
        text = buf.toString("utf8");
        const nl = text.indexOf("\n");
        if (nl >= 0) text = text.slice(nl + 1);
      } finally {
        fs.closeSync(fd);
      }
    } else {
      text = fs.readFileSync(file, "utf8");
    }
    const lines = text.trim().split(/\r?\n/).filter(Boolean);
    return lines
      .slice(-maxLines)
      .reverse()
      .map((l) => {
        try { return JSON.parse(l); } catch { return null; }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

export function ensurePaperAccount(state) {
  return (state.paper ||= {
    initial: 100_000,
    cash: 100_000,
    feePct: 0.05,
    positions: {},
    orders: [],
    history: [],
  });
}

export function applyPaperFill(acct, { symbol, side, qty, price, note = "" }) {
  const signed = side === "buy" ? qty : -qty;
  const pos = acct.positions[symbol] || { qty: 0, avg: 0 };
  const fee = Math.abs(qty * price) * ((acct.feePct ?? 0.05) / 100);
  let realized = 0;
  if (pos.qty !== 0 && Math.sign(pos.qty) !== Math.sign(signed)) {
    const closing = Math.sign(signed) * Math.min(Math.abs(signed), Math.abs(pos.qty));
    realized = -closing * (price - pos.avg);
  }
  const nq = pos.qty + signed;
  if (Math.abs(nq) <= 1e-8) {
    delete acct.positions[symbol];
  } else if (pos.qty === 0 || Math.sign(nq) !== Math.sign(pos.qty)) {
    acct.positions[symbol] = { qty: nq, avg: price };
  } else if (Math.sign(signed) === Math.sign(pos.qty)) {
    acct.positions[symbol] = { qty: nq, avg: (pos.qty * pos.avg + signed * price) / nq };
  } else {
    acct.positions[symbol] = { qty: nq, avg: pos.avg };
  }
  acct.cash -= signed * price + fee;
  const trade = {
    time: Date.now(),
    symbol,
    side,
    qty,
    price,
    fee,
    realized,
    note,
  };
  acct.history.unshift(trade);
  acct.history = acct.history.slice(0, 500);
  return trade;
}

export async function routeOrder({
  signal,
  symbol,
  timeframe,
  barTime,
  price,
  strategyId,
  feedSource = "Yahoo",
  route = null,
  nowSec = Math.floor(Date.now() / 1000),
  mode = "INTERNAL_PAPER",
  limits,
  seenKeys,
  dailyPnlOverride = null,
  broker = null,
  webhookUrl = "",
}) {
  const isAlpaca = mode === "ALPACA_PAPER" || mode === "ALPACA_LIVE";
  const isOanda = mode === "OANDA_PRACTICE" || mode === "OANDA_LIVE";

  if (isAlpaca || isOanda) {
    const fq = checkFeedQuality({
      symbol,
      timeframe,
      barTime,
      route: isOanda ? { source: "OANDA", slot: 1 } : (route || { source: feedSource }),
      nowSec,
    });
    if (!fq.ok) {
      const ev = appendAlgoLog({
        type: "FEED_DEGRADED_GUARD",
        strategyId,
        symbol,
        timeframe,
        barTime,
        action: signal.action,
        price,
        reason: fq.reason,
        feedSource,
        mode,
      });
      if (webhookUrl) await sendAlgoWebhook(webhookUrl, ev);
      return { ok: false, blocked: true, code: fq.code, reason: fq.reason };
    }
  }

  const state = store.read("state", {});
  const acct = ensurePaperAccount(state);
  const sized = { ...signal };
  if (sized.action !== "CLOSE" && (sized.size === "equity" || sized.qty == null && sized.size === "equity")) {
    const cash = Number(acct.cash) || 0;
    sized.qty = price > 0 ? cash / price : 0;
  }

  const risk = checkRisk({
    signal: sized,
    symbol,
    timeframe,
    barTime,
    price,
    strategyId,
    account: acct,
    limits,
    seenKeys,
    dailyPnlOverride,
  });

  if (!risk.allowed) {
    const ev = appendAlgoLog({
      type: "RISK_BLOCK",
      strategyId,
      symbol,
      timeframe,
      barTime,
      action: signal.action,
      price,
      reason: risk.reason,
      pauseBot: risk.pauseBot,
      feedSource,
      mode,
      idempotencyKey: risk.idempotencyKey,
    });
    if (webhookUrl) await sendAlgoWebhook(webhookUrl, ev);
    return { ok: false, blocked: true, reason: risk.reason, pauseBot: risk.pauseBot };
  }

  if (seenKeys) seenKeys.add(risk.idempotencyKey);

  const curQty = acct.positions[symbol]?.qty || 0;
  let side, qty;
  if (sized.action === "CLOSE") {
    side = curQty > 0 ? "sell" : "buy";
    qty = Math.abs(curQty);
  } else {
    side = sized.action === "BUY" ? "buy" : "sell";
    qty = Math.max(0.0001, Number(sized.qty) || 1);
  }

  if (isAlpaca || isOanda) {
    const client = broker || (isOanda ? new OandaBroker({ mode }) : new AlpacaBroker({ mode }));
    const order = await client.submitOrder({
      symbol,
      qty,
      side,
      type: "market",
      trailingStopDistance: signal.trailingStopDistance ?? null,
    });
    const trade = applyPaperFill(acct, {
      symbol,
      side,
      qty,
      price,
      note: `algo:${strategyId}:${mode}`,
    });
    store.write("state", state);
    const logEntry = appendAlgoLog({
      type: "FILL",
      strategyId,
      symbol,
      timeframe,
      barTime,
      side,
      qty,
      price,
      brokerOrderId: order?.id || order?.orderFillTransaction?.id || null,
      reason: signal.reason || "",
      feedSource,
      mode,
      idempotencyKey: risk.idempotencyKey,
    });
    if (webhookUrl) await sendAlgoWebhook(webhookUrl, logEntry);
    return { ok: true, blocked: false, order, trade, log: logEntry };
  }

  const trade = applyPaperFill(acct, {
    symbol,
    side,
    qty,
    price,
    note: `algo:${strategyId}`,
  });
  store.write("state", state);

  const logEntry = appendAlgoLog({
    type: "FILL",
    strategyId,
    symbol,
    timeframe,
    barTime,
    side,
    qty,
    price,
    fee: trade.fee,
    realized: trade.realized,
    reason: signal.reason || "",
    feedSource,
    mode,
    idempotencyKey: risk.idempotencyKey,
  });
  if (webhookUrl) await sendAlgoWebhook(webhookUrl, logEntry);

  return { ok: true, blocked: false, trade, log: logEntry };
}

export function closeAllPaperPositions(reason = "KILL_SWITCH") {
  const state = store.read("state", {});
  const acct = ensurePaperAccount(state);
  const closed = [];
  for (const [symbol, pos] of Object.entries({ ...acct.positions })) {
    if (!pos || Math.abs(pos.qty) <= 0) continue;
    const side = pos.qty > 0 ? "sell" : "buy";
    const qty = Math.abs(pos.qty);
    const price = pos.avg;
    const trade = applyPaperFill(acct, { symbol, side, qty, price, note: reason });
    closed.push(trade);
    appendAlgoLog({
      type: "KILL_SWITCH_CLOSE",
      symbol,
      side,
      qty,
      price,
      realized: trade.realized,
      reason,
      mode: "INTERNAL_PAPER",
    });
  }
  store.write("state", state);
  appendAlgoLog({ type: "KILL_SWITCH", reason, closedCount: closed.length, mode: "INTERNAL_PAPER" });
  return closed;
}
