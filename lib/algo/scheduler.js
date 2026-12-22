// Multi-Instance Algo Scheduler & Portfolio Allocator (Phase 3B).
// Persists concurrent bot instances in data/algo-bots.json and prioritizes active bot symbols
// inside the 80 real-time WebSocket slots ahead of passive watchlist charts.

import * as store from "../store.js";
import { AlgoRunner } from "./runner.js";

const BOTS_STORE = "algo-bots";

export class AlgoScheduler {
  constructor({
    fetchCandles = null,
    getRoute = null,
    getAccount = () => ({ positions: {} }),
    onSignal = async () => ({ ok: true }),
    onLog = () => {},
    onPriorityChange = () => {},
    pollMs = 15_000,
  } = {}) {
    this.fetchCandles = fetchCandles;
    this.getRoute = getRoute;
    this.getAccount = getAccount;
    this.onSignal = onSignal;
    this.onLog = onLog;
    this.onPriorityChange = onPriorityChange;
    this.pollMs = pollMs;

    this.bots = new Map(); // id -> AlgoRunner
    this.maxTotalExposure = 50_000;
    this._loadSaved();
  }

  _loadSaved() {
    const saved = store.read(BOTS_STORE, { maxTotalExposure: 50_000, bots: [] });
    if (saved.maxTotalExposure > 0) this.maxTotalExposure = saved.maxTotalExposure;
    for (const cfg of saved.bots || []) {
      const id = cfg.id || this.makeId(cfg);
      const runner = this._makeRunner(cfg);
      runner.strategyId = cfg.strategyId || "ema-cross";
      runner.symbol = cfg.symbol || "US:AMZN";
      runner.timeframe = cfg.timeframe || "15m";
      runner.mode = cfg.mode || "INTERNAL_PAPER";
      runner.params = cfg.params || {};
      runner.limits = { ...(runner.limits || {}), ...(cfg.limits || {}), maxTotalExposure: this.maxTotalExposure };
      this.bots.set(id, runner);
    }
  }

  _save() {
    const bots = [];
    for (const [id, r] of this.bots.entries()) {
      bots.push({
        id,
        strategyId: r.strategyId,
        symbol: r.symbol,
        timeframe: r.timeframe,
        mode: r.mode,
        params: r.params,
        limits: r.limits,
        running: r.running,
      });
    }
    store.write(BOTS_STORE, { maxTotalExposure: this.maxTotalExposure, bots });
    this._syncPriority();
  }

  _syncPriority() {
    const activeSyms = [...this.bots.values()]
      .filter((r) => r.running)
      .map((r) => r.symbol);
    this.onPriorityChange(activeSyms);
  }

  _makeRunner() {
    return new AlgoRunner({
      fetchCandles: this.fetchCandles,
      getRoute: this.getRoute,
      getAccount: this.getAccount,
      onSignal: (args) =>
        this.onSignal({
          ...args,
          limits: { ...(args.limits || {}), maxTotalExposure: this.maxTotalExposure },
        }),
      onLog: this.onLog,
      pollMs: this.pollMs,
    });
  }

  makeId(cfg) {
    const s = String(cfg.symbol || "US:AMZN").trim().toUpperCase();
    return `${cfg.strategyId || "ema-cross"}:${s}:${cfg.timeframe || "15m"}`;
  }

  async startBot(cfg = {}) {
    const id = cfg.id || this.makeId(cfg);
    if (cfg.maxTotalExposure > 0) this.maxTotalExposure = Number(cfg.maxTotalExposure);
    let runner = this.bots.get(id);
    if (!runner) {
      runner = this._makeRunner();
      this.bots.set(id, runner);
    }
    const status = await runner.start({
      ...cfg,
      limits: { ...(cfg.limits || {}), maxTotalExposure: this.maxTotalExposure },
    });
    this._save();
    return { id, ...status };
  }

  stopBot(id, reason = "Manual stop") {
    const runner = this.bots.get(id);
    if (!runner) return null;
    const status = runner.stop(reason);
    this._save();
    return { id, ...status };
  }

  removeBot(id) {
    const runner = this.bots.get(id);
    if (runner) runner.stop("Removed");
    this.bots.delete(id);
    this._save();
  }

  killAll(reason = "KILL_SWITCH") {
    const stopped = [];
    for (const [id, r] of this.bots.entries()) {
      if (r.running) {
        r.stop(reason);
        stopped.push(id);
      }
    }
    this._save();
    return stopped;
  }

  list() {
    return [...this.bots.entries()].map(([id, r]) => ({ id, ...r.status() }));
  }

  activeSymbols() {
    return [...this.bots.values()].filter((r) => r.running).map((r) => r.symbol);
  }
}
