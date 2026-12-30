// Unified Strategy Engine (Phase 3A): executes `strategies/*.js` modules identically
// in historical backtests (with configurable slippage & commission) and live AlgoRunner.

import * as ta from "../../public/lib/indicators.js";

const dayKey = (time) => new Date(Number(time) * 1000).toISOString().slice(0, 10);

function sharpeOf(equity) {
  if (equity.length < 3) return null;
  const rets = [];
  for (let i = 1; i < equity.length; i++) {
    const prev = equity[i - 1].value;
    if (prev > 0) rets.push(equity[i].value / prev - 1);
  }
  if (!rets.length) return null;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length);
  return sd > 0 ? (mean / sd) * Math.sqrt(252) : null;
}

function buyHoldPct(bars, slippagePct) {
  if (!bars.length) return null;
  const slip = (Number(slippagePct) || 0) / 100;
  const entry = bars[0].open * (1 + slip);
  if (!(entry > 0)) return null;
  return ((bars.at(-1).close - entry) / entry) * 100;
}

/**
 * Run a JS strategy module `{ id, name, timeframe, params, onBar(ctx) }` over historical `bars`.
 * Evaluates on each closed bar `i`, producing deterministic signals & trades matching AlgoRunner.
 * A strategy may set `execution.fill` to `nextOpen` so signals fill at the following bar's open.
 */
export function backtestStrategy(
  bars,
  strategy,
  {
    symbol = "US:AMZN",
    timeframe = strategy?.timeframe || "15m",
    params = {},
    initialCapital = strategy?.execution?.initialCapital ?? 100_000,
    feePct = strategy?.execution?.feePct ?? 0.05,
    slippagePct = strategy?.execution?.slippagePct ?? 0.02,
    fill = strategy?.execution?.fill || "close",
    size = strategy?.execution?.size || "qty",
    start = strategy?.backtest?.start || "",
    end = strategy?.backtest?.end || "",
  } = {},
) {
  if (!strategy || typeof strategy.onBar !== "function") {
    throw new Error("Invalid strategy module");
  }
  const mergedParams = {
    ...(strategy.params || {}),
    ...(params || {}),
    testStart: params?.testStart ?? start ?? "",
    testEnd: params?.testEnd ?? end ?? "",
  };
  const feeRate = (Number(feePct) || 0) / 100;
  const slipRate = (Number(slippagePct) || 0) / 100;
  const nextOpen = fill === "nextOpen";

  let cash = initialCapital;
  let position = null; // { side: 'long'|'short', qty, avg, entryTime }
  let pending = null;
  const trades = [];
  const signals = [];
  const equity = [];
  let peak = initialCapital;
  let maxDd = 0;

  const closeLong = (bar, fillPx, reason) => {
    const fee = position.qty * fillPx * feeRate;
    const pnl = (fillPx - position.avg) * position.qty - fee;
    cash += position.qty * fillPx - fee;
    trades.push({
      side: "long",
      qty: position.qty,
      entryTime: position.entryTime,
      exitTime: bar.time,
      entryPrice: position.avg,
      exitPrice: fillPx,
      fee,
      pnl,
      reason: reason || "",
      stop: position.stop ?? null,
      target: position.target ?? null,
    });
    position = null;
  };

  const openLong = (bar, fillPx, qty, sig) => {
    const fee = qty * fillPx * feeRate;
    cash -= qty * fillPx + fee;
    position = {
      side: "long",
      qty,
      avg: fillPx,
      entryTime: bar.time,
      stop: sig?.stop ?? null,
      target: sig?.target ?? null,
    };
  };

  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    if (nextOpen && pending) {
      const act = pending.action;
      if (act === "BUY" && !position) {
        const fillPx = bar.open * (1 + slipRate);
        const qty = size === "equity" || pending.size === "equity"
          ? cash / (fillPx * (1 + feeRate))
          : Math.max(0.0001, Number(pending.qty) || Number(mergedParams.qty) || 1);
        if (qty > 0) openLong(bar, fillPx, qty, pending);
      } else if ((act === "CLOSE" || act === "SELL") && position?.side === "long") {
        closeLong(bar, bar.open * (1 - slipRate), pending.reason);
      }
      pending = null;
    }

    const slice = bars.slice(0, i + 1);
    const sig = strategy.onBar({
      symbol,
      timeframe,
      bars: slice,
      bar,
      index: i,
      params: mergedParams,
      position: position ? { qty: position.side === "long" ? position.qty : -position.qty, avg: position.avg } : null,
      ta,
      feedSource: "Backtest",
    }) || { action: "HOLD" };

    const act = String(sig.action || "HOLD").toUpperCase();
    if (act !== "HOLD") {
      const signalQty = size === "equity" || sig.size === "equity"
        ? null
        : (sig.qty ?? mergedParams.qty ?? 1);
      signals.push({
        time: bar.time,
        action: act,
        qty: signalQty,
        price: bar.close,
        reason: sig.reason || "",
        stop: sig.stop ?? null,
        target: sig.target ?? null,
      });

      if (nextOpen) {
        pending = { ...sig, action: act };
      } else {
        const qty = Math.max(0.0001, Number(sig.qty) || Number(mergedParams.qty) || 1);
        if (act === "BUY") {
          if (position?.side === "short") {
            const fillPx = bar.close * (1 + slipRate);
            const fee = position.qty * fillPx * feeRate;
            const pnl = (position.avg - fillPx) * position.qty - fee;
            cash += position.qty * position.avg + pnl;
            trades.push({
              side: "short",
              qty: position.qty,
              entryTime: position.entryTime,
              exitTime: bar.time,
              entryPrice: position.avg,
              exitPrice: fillPx,
              fee,
              pnl,
            });
            position = null;
          }
          if (!position) {
            const fillPx = bar.close * (1 + slipRate);
            const fee = qty * fillPx * feeRate;
            cash -= qty * fillPx + fee;
            position = { side: "long", qty, avg: fillPx, entryTime: bar.time };
          }
        } else if (act === "SELL") {
          if (position?.side === "long") {
            const fillPx = bar.close * (1 - slipRate);
            const fee = position.qty * fillPx * feeRate;
            const pnl = (fillPx - position.avg) * position.qty - fee;
            cash += position.qty * fillPx - fee;
            trades.push({
              side: "long",
              qty: position.qty,
              entryTime: position.entryTime,
              exitTime: bar.time,
              entryPrice: position.avg,
              exitPrice: fillPx,
              fee,
              pnl,
            });
            position = null;
          } else if (!position) {
            const fillPx = bar.close * (1 - slipRate);
            const fee = qty * fillPx * feeRate;
            cash -= fee;
            position = { side: "short", qty, avg: fillPx, entryTime: bar.time };
          }
        } else if (act === "CLOSE" && position) {
          const isLong = position.side === "long";
          const fillPx = bar.close * (isLong ? 1 - slipRate : 1 + slipRate);
          const fee = position.qty * fillPx * feeRate;
          const pnl = isLong
            ? (fillPx - position.avg) * position.qty - fee
            : (position.avg - fillPx) * position.qty - fee;
          if (isLong) cash += position.qty * fillPx - fee;
          else cash += pnl;
          trades.push({
            side: position.side,
            qty: position.qty,
            entryTime: position.entryTime,
            exitTime: bar.time,
            entryPrice: position.avg,
            exitPrice: fillPx,
            fee,
            pnl,
          });
          position = null;
        }
      }
    }

    const mtm = position
      ? position.side === "long"
        ? position.qty * bar.close
        : (position.avg - bar.close) * position.qty
      : 0;
    const eq = cash + mtm;
    equity.push({ time: bar.time, value: eq });
    if (eq > peak) peak = eq;
    const dd = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
    if (dd > maxDd) maxDd = dd;
  }

  const windowBars = bars.filter((b) => {
    const day = dayKey(b.time);
    if (mergedParams.testStart && day < mergedParams.testStart) return false;
    if (mergedParams.testEnd && day > mergedParams.testEnd) return false;
    return true;
  });
  const windowEquity = equity.filter((e) => {
    const day = dayKey(e.time);
    if (mergedParams.testStart && day < mergedParams.testStart) return false;
    if (mergedParams.testEnd && day > mergedParams.testEnd) return false;
    return true;
  });
  const curve = windowEquity.length ? windowEquity : equity;
  let windowPeak = curve[0]?.value ?? initialCapital;
  let windowDd = 0;
  for (const e of curve) {
    if (e.value > windowPeak) windowPeak = e.value;
    const dd = windowPeak > 0 ? ((windowPeak - e.value) / windowPeak) * 100 : 0;
    if (dd > windowDd) windowDd = dd;
  }

  const finalEq = curve.at(-1)?.value ?? initialCapital;
  const startEq = curve[0]?.value ?? initialCapital;
  const closed = trades.filter((t) => {
    const day = dayKey(t.entryTime);
    if (mergedParams.testStart && day < mergedParams.testStart) return false;
    if (mergedParams.testEnd && day > mergedParams.testEnd) return false;
    return true;
  });
  const wins = closed.filter((t) => t.pnl > 0).length;
  const openTrade = position
    ? {
        side: position.side,
        qty: position.qty,
        entryTime: position.entryTime,
        entryPrice: position.avg,
        stop: position.stop ?? null,
        target: position.target ?? null,
        mark: bars.at(-1)?.close ?? null,
      }
    : null;
  return {
    strategyId: strategy.id,
    symbol,
    timeframe,
    signals,
    trades: closed,
    openTrade,
    equity: curve,
    stats: {
      trades: closed.length,
      wins,
      winRate: closed.length ? (wins / closed.length) * 100 : 0,
      netPnl: finalEq - startEq,
      returnPct: startEq ? ((finalEq - startEq) / startEq) * 100 : 0,
      maxDrawdownPct: mergedParams.testStart || mergedParams.testEnd ? windowDd : maxDd,
      finalEquity: finalEq,
      initialCapital,
      sharpe: sharpeOf(curve),
      buyHoldPct: buyHoldPct(windowBars.length ? windowBars : bars, slippagePct),
      fill: nextOpen ? "nextOpen" : "close",
      slippagePct: Number(slippagePct) || 0,
      feePct: Number(feePct) || 0,
    },
  };
}
