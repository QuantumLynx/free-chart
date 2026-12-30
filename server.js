#!/usr/bin/env node
// Quant Terminal server. Node 18+ and nothing else: no npm install, no build step.
//   node server.js            start on http://localhost:3777 (or the next free port)
//   node server.js --open     start and open your browser
//   PORT=4000 node server.js  pick a port

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as data from "./lib/providers.js";
import * as feeds from "./lib/feeds.js";
import { feedRouter } from "./lib/feeds/router.js";
import { AlgoRunner, loadStrategies } from "./lib/algo/runner.js";
import { AlgoScheduler } from "./lib/algo/scheduler.js";
import { backtestStrategy } from "./lib/algo/parity.js";
import {
  appendAlgoLog,
  closeAllPaperPositions,
  ensurePaperAccount,
  readAlgoLogs,
  routeOrder,
} from "./lib/algo/router.js";
import { AlpacaBroker } from "./lib/algo/brokers/alpaca.js";
import { OandaBroker } from "./lib/algo/brokers/oanda.js";
import { assertSafeWebhookUrl, sendAlgoWebhook, validateWebhookUrlSync } from "./lib/algo/notify.js";
import { startReconciler } from "./lib/algo/reconcile.js";
import * as imports from "./lib/imports.js";
import * as alerts from "./lib/alerts.js";
import * as telegram from "./lib/telegram.js";
import * as store from "./lib/store.js";
import * as ptq from "./lib/ptq.js";
import * as info from "./lib/market-info.js";
import { registerIndicator, INDICATORS } from "./public/lib/indicators.js";
import { conditionFn, backtest, magnifierTf } from "./public/lib/backtest.js";
import { quantChecks } from "./public/lib/quant.js";
import { parseTf } from "./public/lib/series.js";
import { relaunchForProxy, proxyNote } from "./lib/proxy.js";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, "public");
const CUSTOM = path.join(ROOT, "custom");
const VERSION = JSON.parse(
  fs.readFileSync(path.join(ROOT, "package.json"), "utf8"),
).version;
const HOST = process.env.HOST || "127.0.0.1";
const START_PORT = Number(process.env.PORT) || 3777;

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
};

// ---------- helpers ----------
const httpError = (status, message) => Object.assign(new Error(message), { status });

const SEC_HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
};

function redactSecrets(msg) {
  return String(msg || "")
    .replace(/([?&](?:token|auth|apiKey|api_key|key)=)[^&\s]+/gi, "$1[REDACTED]")
    .replace(/(Bearer\s+)\S+/gi, "$1[REDACTED]")
    .replace(/\b(bot)?\d{3,20}:[A-Za-z0-9_-]{10,200}/g, "$1[REDACTED]");
}

function send(res, status, body, headers = {}) {
  const isStr = typeof body === "string" || Buffer.isBuffer(body);
  res.writeHead(status, {
    "Content-Type": isStr ? "text/plain; charset=utf-8" : "application/json",
    "Cache-Control": "no-store",
    ...SEC_HEADERS,
    ...headers,
  });
  res.end(isStr ? body : JSON.stringify(body));
}

async function readBody(req, limit = 2e6) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit)
      throw Object.assign(new Error("Request too large"), { status: 413 });
    chunks.push(c);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (!text) return {};
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw httpError(400, "The request body isn't valid JSON");
  }
  if (!body || typeof body !== "object" || Array.isArray(body))
    throw httpError(400, "The request body must be a JSON object");
  return body;
}

// A raw text body (CSV imports), up to `limit` bytes.
async function readText(req, limit = 300e6) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw httpError(413, `The file is over ${Math.round(limit / 1e6)} MB`);
    chunks.push(c);
  }
  return Buffer.concat(chunks).toString("utf8");
}

// The server only answers to this machine's browser. Writes need a custom header, which a random
// website can't add to a cross-site request, so other pages can't drive your terminal.
const isLoopbackAddr = (addr = "") =>
  addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";

function validBearerToken(headerValue, expectedToken) {
  if (!expectedToken || typeof headerValue !== "string" || !headerValue.startsWith("Bearer ")) {
    return false;
  }
  const got = Buffer.from(headerValue.slice(7), "utf8");
  const exp = Buffer.from(expectedToken, "utf8");
  return got.length === exp.length && crypto.timingSafeEqual(got, exp);
}

function allowed(req) {
  const host = (req.headers.host || "")
    .replace(/:\d+$/, "")
    .replace(/^\[|\]$/g, "");
  const okHosts = new Set(["localhost", "127.0.0.1", "::1", ...lanAddresses()]);
  if (!okHosts.has(host)) return false;
  // Block cross-site browser requests to API endpoints (prevents cross-site GET side effects).
  const sfs = req.headers["sec-fetch-site"];
  if (sfs && sfs !== "same-origin" && sfs !== "none" && String(req.url || "").startsWith("/api/")) {
    return false;
  }
  if (req.method !== "GET" && req.method !== "HEAD") {
    if (req.headers["x-qt"] !== "1") return false;
    const origin = req.headers.origin;
    if (origin) {
      try {
        if (new URL(origin).host !== req.headers.host) return false;
      } catch {
        return false; // "null" and other opaque origins
      }
    }
  }
  // Any non-loopback caller (e.g., when HOST=0.0.0.0) must authenticate with QT_AUTH_TOKEN.
  const remote = req.socket?.remoteAddress;
  if (remote && !isLoopbackAddr(remote)) {
    if (!validBearerToken(req.headers.authorization, process.env.QT_AUTH_TOKEN)) {
      return false;
    }
  }
  return true;
}

function lanAddresses() {
  if (HOST === "127.0.0.1" || HOST === "localhost") return [];
  return Object.values(os.networkInterfaces())
    .flat()
    .filter(Boolean)
    .map((i) => i.address);
}

const CSP = "script-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";

function serveStatic(res, baseDir, rel) {
  const file = path.normalize(path.join(baseDir, rel));
  if (!file.startsWith(baseDir + path.sep)) return send(res, 403, "Forbidden");
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return send(res, 404, "Not found");
    res.writeHead(200, {
      "Content-Type": MIME[path.extname(file)] || "application/octet-stream",
      ...SEC_HEADERS,
      // Only the app's own script files run: text that slips into the page as HTML can't execute.
      ...(path.extname(file) === ".html" ? { "Content-Security-Policy": CSP } : {}),
      "Cache-Control": rel.startsWith("vendor/")
        ? "public, max-age=86400"
        : "no-cache",
    });
    fs.createReadStream(file).pipe(res);
  });
}

// ---------- custom indicators (your own "Pine scripts", as plain JS files in /custom) ----------
const slug = (s) =>
  String(s)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60) || "indicator";
const customErrors = {};

function listCustom() {
  fs.mkdirSync(CUSTOM, { recursive: true });
  return fs
    .readdirSync(CUSTOM)
    .filter((f) => f.endsWith(".js"))
    .map((f) => ({
      file: f,
      id: `custom:${f.replace(/\.js$/, "")}`,
      mtime: fs.statSync(path.join(CUSTOM, f)).mtimeMs,
      error: customErrors[f] || null,
    }));
}

async function loadCustom(file) {
  try {
    const full = path.join(CUSTOM, file);
    const mod = await import(
      `${pathToFileURL(full).href}?v=${fs.statSync(full).mtimeMs}`
    );
    registerIndicator({
      ...mod.default,
      id: `custom:${file.replace(/\.js$/, "")}`,
    });
    delete customErrors[file];
  } catch (e) {
    customErrors[file] = e.message;
  }
}

// ---------- server-sent events (alerts pop up in the browser) ----------
const clients = new Set();
const MAX_SSE_CLIENTS = 50;
let algoReconciler = null;
const algoRunner = new AlgoRunner({
  fetchCandles: (s, tf, limit, opts) => data.getCandles(s, tf, limit, opts),
  getRoute: (s) => feedRouter.getRoute(s),
  getAccount: () => ensurePaperAccount(store.read("state", {})),
  onSignal: (args) => routeOrder(args),
  onLog: (entry) => appendAlgoLog(entry),
});
const syncAlgoPriority = () => {
  const syms = [
    ...(algoRunner.running && algoRunner.symbol ? [algoRunner.symbol] : []),
    ...algoScheduler.activeSymbols(),
  ];
  feedRouter.setPrioritySymbols(syms);
};
const algoScheduler = new AlgoScheduler({
  fetchCandles: (s, tf, limit, opts) => data.getCandles(s, tf, limit, opts),
  getRoute: (s) => feedRouter.getRoute(s),
  getAccount: () => ensurePaperAccount(store.read("state", {})),
  onSignal: (args) => routeOrder(args),
  onLog: (entry) => appendAlgoLog(entry),
  onPriorityChange: () => syncAlgoPriority(),
});
function broadcast(type, payload) {
  const msg = `event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) {
    try {
      if (res.writableEnded || res.destroyed) clients.delete(res);
      else res.write(msg);
    } catch {
      clients.delete(res);
    }
  }
}
alerts.onFire((e) => broadcast("alert", e));
alerts.onDelivery((e) => broadcast("alert-delivery", e));
setInterval(() => {
  for (const res of clients) {
    try {
      if (res.writableEnded || res.destroyed) clients.delete(res);
      else res.write(": keep-alive\n\n");
    } catch {
      clients.delete(res);
    }
  }
}, 25000).unref();

async function mapLimit(items, n, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length) {
        const k = i++;
        out[k] = await fn(items[k], k);
      }
    }),
  );
  return out;
}

// ---------- routes ----------
async function handle(req, res) {
  if (!allowed(req))
    return send(
      res,
      403,
      "Forbidden: Quant Terminal only answers to this computer.",
    );
  const url = new URL(req.url, "http://localhost");
  let p;
  try {
    p = decodeURIComponent(url.pathname);
  } catch {
    return send(res, 400, "Bad URL");
  }
  const q = Object.fromEntries(url.searchParams);

  if (!p.startsWith("/api/")) {
    if (p === "/" || p === "/index.html")
      return serveStatic(res, PUBLIC, "index.html");
    if (p.startsWith("/custom/")) return serveStatic(res, CUSTOM, p.slice(8));
    return serveStatic(res, PUBLIC, p.slice(1));
  }

  try {
    if (p === "/api/health") {
      return send(res, 200, {
        ok: true,
        app: "quant-terminal",
        root: ROOT,
        version: VERSION,
        node: process.version,
        platform: process.platform,
        providers: data.health,
        feeds: feeds.configured(),
        router: feedRouter.getStatus(),
        yahoo: data.yahooAvailable() ? "available" : "rate limited",
        alerts: alerts.list().filter((a) => a.active).length,
      });
    }
    if (p === "/api/probe") return send(res, 200, await data.probeAll());
    if (p === "/api/resolve")
      return send(res, 200, await data.resolve(q.symbol));
    if (p === "/api/search") return send(res, 200, await data.search(q.q));
    if (p === "/api/spread") return send(res, 200, await data.getSpread(q.symbol));
    if (p === "/api/candles")
      return send(
        res,
        200,
        await data.getCandles(q.symbol, q.tf || "1D", q.limit),
      );
    if (p === "/api/quotes")
      return send(
        res,
        200,
        await data.getQuotes(
          (q.symbols || "").split(",").filter(Boolean).slice(0, 200),
        ),
      );
    if (p === "/api/calendar")
      return send(res, 200, await data.economicCalendar());
    if (p === "/api/earnings") return send(res, 200, await info.earnings(Number(q.days) || 5));
    if (p === "/api/dividends") return send(res, 200, await info.dividends(Number(q.days) || 5));
    if (p === "/api/news") return send(res, 200, await info.news(q.symbol));
    if (p === "/api/snapshot") return send(res, 200, await info.snapshot(q.symbol));
    if (p === "/api/financials") return send(res, 200, await info.financials(q.symbol, q.frequency));
    if (p === "/api/screener") {
      const u = q.universe || "crypto";
      const rows =
        u === "crypto"
          ? await data.cryptoScreener()
          : u === "india"
            ? await data.indiaScreener()
            : await data.nasdaqScreener(u === "etf" ? "etf" : "stocks");
      return send(res, 200, rows);
    }
    if (p === "/api/scan" && req.method === "POST") {
      const body = await readBody(req);
      if (!Array.isArray(body.symbols) || !Array.isArray(body.rules ?? []))
        throw httpError(400, "Send { symbols: [...], rules: [...] }");
      const symbols = body.symbols.slice(0, 150);
      const rules = body.rules || [];
      const results = await mapLimit(symbols, 4, async (symbol) => {
        try {
          const { candles } = await data.getCandles(
            symbol,
            body.tf || "1D",
            400,
          );
          const make = conditionFn(candles, body.indicators || {});
          const i = candles.length - 1;
          const passes = rules.map((r) => make(r)(i));
          return {
            symbol,
            pass: passes.every(Boolean),
            passes,
            close: candles[i].close,
          };
        } catch (e) {
          return { symbol, error: e.message };
        }
      });
      return send(res, 200, results);
    }
    // The strategy tester on the server, for your own code (docs/api.md). Same rule format as the tester.
    if (p === "/api/backtest" && req.method === "POST") {
      const body = await readBody(req);
      const strategy = body.strategy;
      if (!body.symbol || !strategy || typeof strategy !== "object" || Array.isArray(strategy))
        throw httpError(400, "Send { symbol, tf, strategy: { indicators, entryLong, exitLong, ... } }");
      const tf = body.tf || "1D";
      const { symbol, provider, candles } = await data.getCandles(body.symbol, tf, body.limit || 1500);
      if (candles.length < 2) throw httpError(422, "Not enough bars to test on");
      let subBars = null;
      if (strategy.intrabar === "magnifier") {
        const sec = parseTf(tf).seconds;
        const span = candles.at(-1).time - candles[0].time + sec;
        const m = magnifierTf(sec, span);
        if (m) {
          const r = await data.getCandles(symbol, m.tf, Math.ceil(span / m.seconds) + 10);
          subBars = r.candles.filter((c) => c.time >= candles[0].time && c.time < candles.at(-1).time + sec);
        }
      }
      let r, q;
      try {
        r = backtest(candles, strategy, { subBars });
        if (body.quantChecks) q = quantChecks(candles, strategy, { subBars });
      } catch (e) {
        throw httpError(400, e.message);
      }
      return send(res, 200, {
        symbol,
        tf,
        provider,
        bars: candles.length,
        from: candles[0].time,
        to: candles.at(-1).time,
        stats: r.stats,
        trades: r.trades,
        ...(body.equity ? { equity: r.equity } : {}),
        ...(q
          ? {
              quantChecks: {
                passed: q.passed,
                total: q.gates.length,
                gates: q.gates.map(({ label, value, pass }) => ({ label, value, pass })),
                walkForward: q.walkForward,
                monteCarlo: q.monteCarlo,
              },
            }
          : {}),
      });
    }
    // Your own data files (lib/imports.js): bars chart as CSV:<NAME>; a signal becomes an indicator.
    if (p === "/api/imports") return send(res, 200, imports.listImports());
    if (p === "/api/import/bars" && req.method === "POST")
      return send(res, 200, imports.importBars(q.name, await readText(req)));
    if (p === "/api/import/signal" && req.method === "POST") {
      const name = imports.cleanName(q.name);
      const sig = imports.parseSignals(await readText(req, 100e6));
      const file = `signal-${name.toLowerCase()}.js`;
      const full = path.join(CUSTOM, file);
      fs.mkdirSync(CUSTOM, { recursive: true });
      const before = fs.existsSync(full) ? fs.readFileSync(full, "utf8") : null;
      fs.writeFileSync(full, imports.signalIndicatorSource(name, sig, q.name));
      await loadCustom(file);
      const error = customErrors[file];
      if (error) {
        if (before == null) fs.rmSync(full, { force: true });
        else fs.writeFileSync(full, before);
        delete customErrors[file];
        throw httpError(400, error);
      }
      const id = `custom:${file.replace(/\.js$/, "")}`;
      return send(res, 200, { ok: true, name, id, file, rows: sig.rows, changes: sig.changes.length, from: sig.from, to: sig.to, strategy: imports.signalStrategy(id) });
    }
    if (p === "/api/indicators")
      return send(
        res,
        200,
        INDICATORS.map((d) => ({
          id: d.id,
          name: d.name,
          inputs: (d.inputs || []).map(({ key, type, default: def, options }) => ({ key, type, default: def, ...(options ? { options } : {}) })),
          outputs: (d.outputs || []).map((o) => o.key),
        })),
      );
    if (p === "/api/algo/status") {
      const paper = ensurePaperAccount(store.read("state", {}));
      await algoRunner.ensureStrategies();
      return send(res, 200, {
        ...algoRunner.status(),
        maxTotalExposure: algoScheduler.maxTotalExposure,
        bots: algoScheduler.list(),
        paper: { cash: paper.cash, positions: paper.positions },
      });
    }
    if (p === "/api/algo/backtest" && req.method === "POST") {
      const body = await readBody(req);
      const strats = await loadStrategies();
      const strat = strats.get(body?.strategyId || "ema-cross");
      if (!strat) return send(res, 404, { error: "Unknown strategy" });
      const sym = body?.symbol || "US:AMZN";
      const tf = strat.id === "sr150" ? "1D" : body?.timeframe || strat.timeframe || "15m";
      const limit = Math.max(500, Number(strat.barsNeeded) || 500);
      const { candles } = await data.getCandles(sym, tf, limit, { adjusted: Boolean(strat.adjusted) });
      const end = strat.backtest?.end || "";
      const windowed = end
        ? candles.filter((b) => new Date(b.time * 1000).toISOString().slice(0, 10) <= end)
        : candles;
      const exec = strat.execution || {};
      return send(
        res,
        200,
        backtestStrategy(windowed, strat, {
          symbol: sym,
          timeframe: tf,
          params: body?.params || {},
          initialCapital: exec.initialCapital ?? 100_000,
          feePct: body?.feePct ?? exec.feePct ?? 0.05,
          slippagePct: body?.slippagePct ?? exec.slippagePct ?? 0.02,
          fill: exec.fill || "close",
          size: exec.size || "qty",
          start: strat.backtest?.start || "",
          end,
        }),
      );
    }
    if (p === "/api/algo/bots") {
      return send(res, 200, {
        maxTotalExposure: algoScheduler.maxTotalExposure,
        bots: algoScheduler.list(),
      });
    }
    if (p === "/api/algo/bots/start" && req.method === "POST") {
      const body = await readBody(req);
      const effectiveMode = body?.mode || algoScheduler.bots.get(body?.id)?.mode;
      if ((effectiveMode === "ALPACA_LIVE" || effectiveMode === "OANDA_LIVE") && body?.confirmLive !== true) {
        throw httpError(400, `${effectiveMode} requires explicit live trading confirmation (confirmLive: true).`);
      }
      if (body?.webhookUrl) validateWebhookUrlSync(body.webhookUrl);
      const resBot = await algoScheduler.startBot(body || {});
      syncAlgoPriority();
      return send(res, 200, resBot);
    }
    if (p === "/api/algo/bots/stop" && req.method === "POST") {
      const body = await readBody(req);
      const out = algoScheduler.stopBot(body?.id) || { ok: false };
      syncAlgoPriority();
      return send(res, 200, out);
    }
    if (p.startsWith("/api/algo/bots/") && req.method === "DELETE") {
      const id = decodeURIComponent(p.slice("/api/algo/bots/".length));
      algoScheduler.removeBot(id);
      syncAlgoPriority();
      return send(res, 200, { ok: true });
    }
    if (p === "/api/algo/start" && req.method === "POST") {
      const body = await readBody(req);
      if ((body?.mode === "ALPACA_LIVE" || body?.mode === "OANDA_LIVE") && body?.confirmLive !== true) {
        throw httpError(400, `${body.mode} requires explicit live trading confirmation (confirmLive: true).`);
      }
      if (body?.webhookUrl) validateWebhookUrlSync(body.webhookUrl);
      const status = await algoRunner.start(body || {});
      syncAlgoPriority();
      algoReconciler?.stop?.();
      if (status.mode === "ALPACA_PAPER" || status.mode === "ALPACA_LIVE") {
        const broker = new AlpacaBroker({ mode: status.mode });
        algoReconciler = startReconciler({
          broker,
          getLocalPositions: () => ensurePaperAccount(store.read("state", {})).positions,
          onSync: (posMap) => {
            const st = store.read("state", {});
            ensurePaperAccount(st).positions = posMap;
            store.write("state", st);
          },
          onLog: (e) => appendAlgoLog(e),
        });
      }
      return send(res, 200, status);
    }
    if (p === "/api/algo/stop" && req.method === "POST") {
      algoReconciler?.stop?.();
      algoReconciler = null;
      const st = algoRunner.stop("Manual stop");
      syncAlgoPriority();
      return send(res, 200, st);
    }
    if (p === "/api/algo/kill" && req.method === "POST") {
      algoReconciler?.stop?.();
      algoReconciler = null;
      const prevMode = algoRunner.mode;
      const activeModes = new Set([prevMode, ...algoScheduler.list().map((b) => b.mode)]);
      const hook = algoRunner.webhookUrl;
      algoRunner.stop("KILL_SWITCH");
      algoScheduler.killAll("KILL_SWITCH");
      syncAlgoPriority();
      const brokerClosed = {};
      for (const m of activeModes) {
        if (m === "ALPACA_PAPER" || m === "ALPACA_LIVE") {
          try {
            brokerClosed[m] = await new AlpacaBroker({ mode: m }).closeAllPositions();
          } catch (e) {
            appendAlgoLog({ type: "KILL_SWITCH_ERROR", reason: redactSecrets(e.message), mode: m });
          }
        } else if (m === "OANDA_PRACTICE" || m === "OANDA_LIVE") {
          try {
            brokerClosed[m] = await new OandaBroker({ mode: m }).closeAllPositions();
          } catch (e) {
            appendAlgoLog({ type: "KILL_SWITCH_ERROR", reason: redactSecrets(e.message), mode: m });
          }
        }
      }
      const closed = closeAllPaperPositions("KILL_SWITCH");
      if (hook) await sendAlgoWebhook(hook, { type: "KILL_SWITCH", mode: prevMode, reason: `Closed ${closed.length} position(s)` });
      return send(res, 200, { ok: true, closed, brokerClosed, status: algoRunner.status() });
    }
    if (p === "/api/algo/logs") {
      return send(res, 200, readAlgoLogs(Number(q.limit) || 100));
    }
    if (p === "/api/watchlist/import-tv" && req.method === "POST") {
      const body = await readBody(req, 64e3);
      let u;
      try { u = new URL(String(body?.url || "").trim()); } catch { u = null; }
      if (!u || u.protocol !== "https:" || !/(^|\.)tradingview\.com$/i.test(u.hostname) || !/^\/watchlists\/\d+/i.test(u.pathname))
        return send(res, 400, { error: "Enter a valid public TradingView watchlist URL (https://www.tradingview.com/watchlists/...)." });
      const r = await fetch(u.toString(), { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(10000) });
      if (!r.ok) return send(res, 502, { error: `TradingView returned HTTP ${r.status}` });
      try {
        const finalHost = new URL(r.url).hostname;
        if (!/(^|\.)tradingview\.com$/i.test(finalHost)) {
          return send(res, 502, { error: "Unexpected redirect from TradingView" });
        }
      } catch {
        return send(res, 502, { error: "Invalid TradingView response URL" });
      }
      const cl = Number(r.headers.get("content-length") || 0);
      if (cl > 5e6) return send(res, 502, { error: "TradingView response too large" });
      const html = (await r.text()).slice(0, 5e6);
      const symMatch = html.match(/"symbols"\s*:\s*(\[[^\]]*\])/);
      if (!symMatch) return send(res, 404, { error: "Could not find symbols in that watchlist (make sure it is shared publicly)." });
      const rawSyms = JSON.parse(symMatch[1]);
      const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
      const name = (titleMatch?.[1] || "TradingView").replace(/\s*[—–-]\s*TradingView.*$/i, "").trim() || "TradingView";
      const US_EX = new Set(["NYSE", "NASDAQ", "AMEX", "ARCA", "BATS", "OTC"]);
      const symbols = [];
      for (const s of rawSyms) {
        const str = String(s || "").trim();
        if (!str) continue;
        if (str.startsWith("###")) { symbols.push(str); continue; }
        const parts = str.split(":");
        if (parts.length === 2 && US_EX.has(parts[0].toUpperCase())) {
          symbols.push(`US:${parts[1].toUpperCase()}`);
        } else {
          try {
            const resSym = await data.resolve(parts.length === 2 ? parts[1] : str);
            symbols.push(resSym.id);
          } catch { /* skip unsupported symbol */ }
        }
      }
      return send(res, 200, { name, symbols: [...new Set(symbols)] });
    }
    if (p === "/api/state") {
      if (req.method === "GET") return send(res, 200, store.read("state", {}));
      if (req.method === "PUT") {
        const patch = await readBody(req, 20e6);
        const cleanPatch = Object.create(null);
        for (const [k, v] of Object.entries(patch)) {
          if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
          cleanPatch[k] = v;
        }
        const next = { ...store.read("state", {}), ...cleanPatch };
        store.write("state", next);
        return send(res, 200, { ok: true });
      }
    }
    if (p === "/api/events") {
      if (clients.size >= MAX_SSE_CLIENTS) {
        return send(res, 429, { error: "Too many open event streams" });
      }
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        ...SEC_HEADERS,
      });
      res.write("retry: 3000\n\n");
      clients.add(res);
      req.on("close", () => clients.delete(res));
      return;
    }
    if (p === "/api/telegram") {
      if (req.method === "GET") return send(res, 200, telegram.settings());
      if (req.method === "PUT") return send(res, 200, telegram.save(await readBody(req, 16e3)));
      if (req.method === "DELETE") return send(res, 200, telegram.remove());
    }
    if (p === "/api/telegram/test" && req.method === "POST") {
      return send(res, 200, await telegram.test(await readBody(req, 16e3)));
    }
    if (p === "/api/alerts") {
      if (req.method === "GET") return send(res, 200, alerts.list());
      if (req.method === "POST")
        return send(res, 200, alerts.add(await readBody(req)));
    }
    if (p === "/api/alerts/log") {
      if (req.method === "DELETE") {
        alerts.clearHistory();
        return send(res, 200, { ok: true });
      }
      return send(res, 200, alerts.history());
    }
    if (p === "/api/alerts/check" && req.method === "POST") {
      await alerts.evaluate();
      return send(res, 200, { ok: true });
    }
    if (p.startsWith("/api/alerts/")) {
      const id = p.split("/")[3];
      if (req.method === "DELETE") {
        alerts.remove(id);
        return send(res, 200, { ok: true });
      }
      if (req.method === "PATCH")
        return send(res, 200, alerts.update(id, await readBody(req)));
    }
    if (p === "/api/webhook-test" && req.method === "POST") {
      const { url: hook } = await readBody(req);
      const safeUrl = await assertSafeWebhookUrl(hook);
      const r = await fetch(safeUrl.toString(), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          text: "Quant Terminal test alert",
          content: "Quant Terminal test alert",
        }),
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      });
      return send(res, 200, { ok: r.ok, status: r.status });
    }
    if (p === "/api/custom") {
      if (req.method === "GET") return send(res, 200, listCustom());
      if (req.method === "POST") {
        let { name, code } = await readBody(req);
        code = String(code || "");
        // Agents often write CommonJS; it means the same thing, so take it.
        if (!/export\s+default/.test(code) && /module\.exports\s*=/.test(code))
          code = code.replace(/module\.exports\s*=/, "export default");
        if (!/export\s+default/.test(code))
          throw httpError(
            400,
            /\/\/\s*@version|^\s*(indicator|study|strategy)\s*\(/m.test(code)
              ? "This is Pine Script. Quant Terminal indicators are JavaScript, so it can't run as is. Ask your Claude or Codex: \"turn this Pine Script into a Quant Terminal custom indicator\" and paste the code it writes here, or let it save the file for you."
              : "The file must `export default { name, calc(bars, params, ta) { ... } }`. Start from the template (New indicator), or ask your Claude or Codex to write it in the format in docs/custom-indicators.md.",
          );
        const file = `${slug(name)}.js`;
        const full = path.join(CUSTOM, file);
        fs.mkdirSync(CUSTOM, { recursive: true });
        const before = fs.existsSync(full) ? fs.readFileSync(full, "utf8") : null;
        fs.writeFileSync(full, code);
        await loadCustom(file);
        const error = customErrors[file];
        if (error) {
          // Refused: put back what was there (or nothing), so a broken save never replaces a working file.
          // The refused code never registered, so the working version is still the one loaded.
          if (before == null) fs.rmSync(full, { force: true });
          else fs.writeFileSync(full, before);
          delete customErrors[file];
          return send(res, 400, { error, file });
        }
        return send(res, 200, { ok: true, file, id: `custom:${file.replace(/\.js$/, "")}` });
      }
    }
    if (p.startsWith("/api/custom/") && req.method === "DELETE") {
      const file = path.basename(p.slice(12));
      fs.rmSync(path.join(CUSTOM, file), { force: true });
      return send(res, 200, { ok: true });
    }
    if (p === "/api/shutdown" && req.method === "POST") {
      // Lets the installer stop a running copy before updating it, on any OS.
      send(res, 200, { ok: true });
      setTimeout(() => process.exit(0), 100);
      return;
    }
    // PTQ connector: reads and fail-safe controls only. There is no route here that arms a
    // strategy or places an order; that stays inside PTQ (`ptq arm-strategy`).
    if (p === "/api/ptq/status") return send(res, 200, await ptq.status());
    if (p === "/api/ptq/overview") return send(res, 200, await ptq.overview());
    if (p === "/api/ptq/check" && req.method === "POST") {
      try {
        return send(res, 200, await ptq.check(await readBody(req)));
      } catch (e) {
        return send(res, e.status || 502, { error: e.message, code: e.code, problems: e.problems || [], notes: e.notes || [] });
      }
    }
    if (p === "/api/ptq/kill-switch" && req.method === "POST") return send(res, 200, await ptq.engageKillSwitch());
    const disarmMatch = /^\/api\/ptq\/arms\/([^/]+)\/disarm$/.exec(p);
    if (disarmMatch && req.method === "POST") return send(res, 200, await ptq.disarm(decodeURIComponent(disarmMatch[1])));
    return send(res, 404, { error: "Unknown endpoint" });
  } catch (e) {
    // Upstream failures are a bad gateway, whatever status the provider used.
    const code = e.upstream ? 502 : e.status >= 400 && e.status < 600 ? e.status : 500;
    return send(res, code, { error: redactSecrets(e.message) });
  }
}

// ---------- start ----------
function openBrowser(url) {
  const cmd =
    process.platform === "win32"
      ? ["cmd", ["/c", "start", '""', url]]
      : process.platform === "darwin"
        ? ["open", [url]]
        : ["xdg-open", [url]];
  try {
    const child = spawn(cmd[0], cmd[1], { detached: true, stdio: "ignore" });
    child.on("error", () => {});
    child.unref();
  } catch {
    /* no desktop: the URL is printed anyway */
  }
}

export function start(port = START_PORT, tries = 20) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      handle(req, res).catch((e) => {
        if (!res.headersSent) send(res, 500, { error: e.message });
      });
    });
    server.once("error", (e) => {
      if (e.code === "EADDRINUSE" && tries > 0)
        resolve(start(port + 1, tries - 1));
      else reject(e);
    });
    server.listen(port, HOST, () => resolve({ server, port }));
  });
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
const relaunched = isMain ? relaunchForProxy() : null;
if (relaunched) process.exit(await relaunched);
if (isMain) {
  for (const c of listCustom()) await loadCustom(c.file);
  const { port } = await start();
  const url = `http://localhost:${port}`;
  alerts.start();
  console.log(
    `\n  Quant Terminal ${VERSION} is running\n\n  Open:  ${url}\n  Stop:  Ctrl+C\n  Data:  ${store.DATA_DIR}\n`,
  );
  if (proxyNote()) console.log(`  ${proxyNote()}\n`);
  if (HOST !== "127.0.0.1" && HOST !== "localhost") {
    console.log(
      `  Also on your network: ${lanAddresses()
        .filter((a) => a.includes(".") && a !== "127.0.0.1")
        .map((a) => `http://${a}:${port}`)
        .join("  ")}\n`,
    );
    if (!process.env.QT_AUTH_TOKEN) {
      console.warn(
        "  Security notice: non-loopback requests are blocked until QT_AUTH_TOKEN is set.\n",
      );
    }
  }
  if (process.argv.includes("--open") || process.env.QT_OPEN === "1")
    openBrowser(url);
  const bye = () => {
    console.log("\n  Stopped.");
    process.exit(0);
  };
  process.on("SIGINT", bye);
  process.on("SIGTERM", bye);
}
