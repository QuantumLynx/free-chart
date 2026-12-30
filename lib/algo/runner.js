// Algo Strategy Loader & Bar-Close Runner.
// Evaluates strategies strictly once per closed bar (bar.time !== lastEvaluatedBarTime).

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as ta from "../../public/lib/indicators.js";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const STRATEGIES_DIR = path.join(ROOT, "strategies");

export async function loadStrategies(dir = STRATEGIES_DIR) {
  const out = new Map();
  let files = [];
  try {
    files = fs.readdirSync(dir).filter((f) => f.endsWith(".js")).sort();
  } catch {
    return out;
  }
  for (const f of files) {
    try {
      const mod = await import(pathToFileURL(path.join(dir, f)).href);
      const strat = mod.default || mod;
      if (strat?.id && typeof strat.onBar === "function") {
        out.set(strat.id, strat);
      }
    } catch {
      /* skip broken strategy file */
    }
  }
  return out;
}

export class AlgoRunner {
  constructor({
    fetchCandles = null,
    getRoute = null,
    getAccount = () => ({ positions: {} }),
    onSignal = async () => ({ ok: true }),
    onLog = () => {},
    strategies = new Map(),
    pollMs = 15_000,
  } = {}) {
    this.fetchCandles = fetchCandles;
    this.getRoute = getRoute;
    this.getAccount = getAccount;
    this.onSignal = onSignal;
    this.onLog = onLog;
    this.strategies = strategies;
    this.pollMs = pollMs;

    this.running = false;
    this.mode = "INTERNAL_PAPER";
    this.strategyId = "ema-cross";
    this.symbol = "US:AMZN";
    this.timeframe = "15m";
    this.params = {};
    this.limits = {
      maxPositionNotional: 25_000,
      maxOpenPositions: 5,
      dailyLossLimit: 1_000,
    };
    this.lastEvaluatedBarTime = null;
    this.lastFeedSource = "Yahoo";
    this.lastSignal = null;
    this.pausedReason = null;
    this.webhookUrl = "";
    this.seenKeys = new Set();
    this.timer = null;
  }

  async ensureStrategies() {
    if (!this.strategies.size) {
      this.strategies = await loadStrategies();
    }
    return this.strategies;
  }

  /**
   * Evaluate the latest closed bar in `bars`. Guaranteed at most once per `bar.time`.
   */
  async evaluateBars(bars, { feedSource = "Yahoo", route = null, fillBar = null } = {}) {
    await this.ensureStrategies();
    if (!this.running) return { skipped: true, reason: "stopped" };
    if (!Array.isArray(bars) || bars.length < 2) return { skipped: true, reason: "no_bars" };

    const bar = bars[bars.length - 1];
    if (!bar || bar.time == null) return { skipped: true, reason: "invalid_bar" };
    if (bar.time === this.lastEvaluatedBarTime) {
      return { skipped: true, reason: "already_evaluated" };
    }

    const strat = this.strategies.get(this.strategyId);
    if (!strat) throw new Error(`Unknown strategy "${this.strategyId}"`);

    const taggedBar = { ...bar, feedSource };
    const taggedBars = bars.slice(0, -1).concat(taggedBar);
    const acct = this.getAccount() || { positions: {} };
    const position = acct.positions?.[this.symbol] || null;
    const mergedParams = { ...(strat.params || {}), ...(this.params || {}) };

    this.lastEvaluatedBarTime = bar.time;
    this.lastFeedSource = feedSource;

    const signal = strat.onBar({
      symbol: this.symbol,
      timeframe: this.timeframe,
      bars: taggedBars,
      bar: taggedBar,
      index: taggedBars.length - 1,
      params: mergedParams,
      position,
      ta,
      feedSource,
    }) || { action: "HOLD" };

    const fillPrice = fillBar?.open ?? bar.close;
    this.lastSignal = {
      ...signal,
      barTime: bar.time,
      price: fillPrice,
      feedSource,
      at: new Date().toISOString(),
    };

    if (!signal.action || signal.action === "HOLD") {
      return { skipped: false, signal, executed: false };
    }

    this.onLog({
      type: "SIGNAL",
      strategyId: this.strategyId,
      symbol: this.symbol,
      timeframe: this.timeframe,
      barTime: bar.time,
      action: signal.action,
      qty: signal.qty,
      price: fillPrice,
      reason: signal.reason || "",
      feedSource,
      mode: this.mode,
    });

    const res = await this.onSignal({
      signal,
      symbol: this.symbol,
      timeframe: this.timeframe,
      barTime: bar.time,
      price: fillPrice,
      strategyId: this.strategyId,
      feedSource,
      route,
      mode: this.mode,
      limits: this.limits,
      seenKeys: this.seenKeys,
      webhookUrl: this.webhookUrl,
    });

    if (res?.pauseBot) {
      this.stop(res.reason || "RISK_PAUSE");
    }
    return { skipped: false, signal, executed: Boolean(res?.ok), result: res };
  }

  async tick() {
    if (!this.running || !this.fetchCandles) return null;
    try {
      await this.ensureStrategies();
      const strat = this.strategies.get(this.strategyId);
      const need = Math.max(300, Number(strat?.barsNeeded) || 300);
      const { candles, provider } = await this.fetchCandles(this.symbol, this.timeframe, need + 1, {
        adjusted: Boolean(strat?.adjusted),
      });
      if (!Array.isArray(candles) || candles.length < 3) return null;
      // Drop the still-forming bar so strategies only evaluate closed bars.
      const closedBars = candles.slice(0, -1);
      const nextBar = candles[candles.length - 1];
      const route = this.getRoute ? this.getRoute(this.symbol) : null;
      const feedSource = route?.source || (provider?.startsWith("Alpaca") ? "Alpaca" : provider || "Yahoo");
      const fillBar = strat?.execution?.fill === "nextOpen" ? nextBar : null;
      return await this.evaluateBars(closedBars, { feedSource, route, fillBar });
    } catch (e) {
      this.onLog({
        type: "ERROR",
        strategyId: this.strategyId,
        symbol: this.symbol,
        timeframe: this.timeframe,
        reason: e.message,
      });
      return null;
    }
  }

  async start(cfg = {}) {
    await this.ensureStrategies();
    if (cfg.strategyId) this.strategyId = cfg.strategyId;
    if (!this.strategies.has(this.strategyId)) {
      throw new Error(`Unknown strategy "${this.strategyId}"`);
    }
    if (cfg.mode && ["INTERNAL_PAPER", "ALPACA_PAPER", "ALPACA_LIVE", "OANDA_PRACTICE", "OANDA_LIVE"].includes(cfg.mode)) {
      this.mode = cfg.mode;
    }
    if (cfg.webhookUrl !== undefined) this.webhookUrl = String(cfg.webhookUrl || "").trim();
    if (cfg.symbol) this.symbol = cfg.symbol.trim().toUpperCase();
    if (cfg.timeframe) this.timeframe = cfg.timeframe;
    if (cfg.params) this.params = { ...cfg.params };
    if (cfg.limits) this.limits = { ...this.limits, ...cfg.limits };
    this.pausedReason = null;
    this.running = true;
    this.lastEvaluatedBarTime = null;
    this.onLog({
      type: "START",
      strategyId: this.strategyId,
      symbol: this.symbol,
      timeframe: this.timeframe,
      mode: this.mode,
    });
    clearInterval(this.timer);
    if (this.fetchCandles) {
      this.tick().catch(() => {});
      this.timer = setInterval(() => this.tick().catch(() => {}), this.pollMs);
      if (typeof this.timer.unref === "function") this.timer.unref();
    }
    return this.status();
  }

  stop(reason = null) {
    this.running = false;
    this.pausedReason = reason;
    clearInterval(this.timer);
    this.timer = null;
    this.onLog({
      type: "STOP",
      strategyId: this.strategyId,
      symbol: this.symbol,
      timeframe: this.timeframe,
      reason: reason || "Manual stop",
    });
    return this.status();
  }

  status() {
    return {
      running: this.running,
      mode: this.mode,
      strategyId: this.strategyId,
      symbol: this.symbol,
      timeframe: this.timeframe,
      params: this.params,
      limits: this.limits,
      feedSource: this.lastFeedSource,
      pausedReason: this.pausedReason,
      webhookUrl: this.webhookUrl,
      lastEvaluatedBarTime: this.lastEvaluatedBarTime,
      lastSignal: this.lastSignal,
      strategies: [...this.strategies.values()].map((s) => ({
        id: s.id,
        name: s.name,
        timeframe: s.timeframe,
        params: s.params,
      })),
    };
  }
}
