import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fc-parity-test-"));
process.env.QT_DATA_DIR = tmpDir;

const { default: emaCross } = await import("../strategies/ema-cross.js");
const { backtestStrategy } = await import("../lib/algo/parity.js");
const { AlgoRunner } = await import("../lib/algo/runner.js");
const { AlgoScheduler } = await import("../lib/algo/scheduler.js");
const { checkRisk } = await import("../lib/algo/risk.js");
const { FeedRouter } = await import("../lib/feeds/router.js");

test("Backtest-to-live parity: AlgoRunner replay yields identical signal timestamps to backtestStrategy", async () => {
  const closes = [
    120, 118, 116, 114, 112, 110, 108, 106, 104, 102,
    100, 103, 107, 112, 118, 124, 122, 118, 112, 105,
    98, 92, 95, 102, 110,
  ];
  const bars = closes.map((c, i) => ({
    time: 1700000000 + i * 900,
    open: c,
    high: c + 1,
    low: c - 1,
    close: c,
    volume: 1000,
  }));

  const bt = backtestStrategy(bars, emaCross, {
    symbol: "US:AMZN",
    timeframe: "15m",
    params: { fast: 4, slow: 9, qty: 2 },
    feePct: 0,
    slippagePct: 0,
  });

  // Replay historical bars bar-by-bar through AlgoRunner
  let pos = null;
  const runnerSignals = [];
  const runner = new AlgoRunner({
    strategies: new Map([["ema-cross", emaCross]]),
    getAccount: () => ({ positions: pos ? { "US:AMZN": pos } : {} }),
    onSignal: async ({ signal, barTime, price }) => {
      runnerSignals.push({ time: barTime, action: signal.action });
      if (signal.action === "BUY") pos = { qty: signal.qty, avg: price };
      else if (signal.action === "CLOSE" || signal.action === "SELL") pos = null;
      return { ok: true };
    },
  });
  await runner.start({ strategyId: "ema-cross", symbol: "US:AMZN", timeframe: "15m", params: { fast: 4, slow: 9, qty: 2 } });

  for (let i = 1; i < bars.length; i++) {
    await runner.evaluateBars(bars.slice(0, i + 1), { feedSource: "Finnhub" });
  }
  runner.stop();

  assert.ok(bt.signals.length >= 2);
  assert.deepEqual(
    runnerSignals,
    bt.signals.map((s) => ({ time: s.time, action: s.action })),
  );
});

test("Active algo-bot symbols claim priority WS slots ahead of passive watchlist symbols", () => {
  const mockStream = { connected: true, setApiKey() {}, sync() {} };
  const mockRest = { setApiKey() {} };
  const router = new FeedRouter({
    finnhubEnabled: () => true,
    alpacaEnabled: () => true,
    getFinnhubKey: () => "k",
    finnhubStream: mockStream,
    finnhubRest: mockRest,
  });

  const passiveWatchlist = Array.from({ length: 60 }, (_, i) => `US:PASS${i + 1}`);
  router.setPrioritySymbols(["US:ALGO1", "US:ALGO2"]);
  const routes = router.routeSymbols(passiveWatchlist);

  assert.equal(routes.ALGO1.source, "Finnhub");
  assert.equal(routes.ALGO1.slot, 1);
  assert.equal(routes.ALGO2.source, "Finnhub");
  assert.equal(routes.ALGO2.slot, 2);
  // PASS48 is slot 50 (Finnhub), PASS49 overflows to Alpaca (slot 51)
  assert.equal(routes.PASS48.source, "Finnhub");
  assert.equal(routes.PASS49.source, "Alpaca");
});

test("AlgoScheduler persists concurrent bots and checkRisk enforces global maxTotalExposure", async () => {
  let priorityList = [];
  const sched = new AlgoScheduler({
    onPriorityChange: (syms) => { priorityList = syms; },
  });

  await sched.startBot({
    strategyId: "ema-cross",
    symbol: "US:AAPL",
    timeframe: "15m",
    maxTotalExposure: 15_000,
  });
  await sched.startBot({
    strategyId: "ema-cross",
    symbol: "US:NVDA",
    timeframe: "5m",
    maxTotalExposure: 15_000,
  });

  assert.equal(sched.list().length, 2);
  assert.deepEqual(priorityList.sort(), ["US:AAPL", "US:NVDA"]);

  // Reload from disk to verify persistence in algo-bots.json
  const sched2 = new AlgoScheduler();
  assert.equal(sched2.list().length, 2);
  assert.equal(sched2.maxTotalExposure, 15_000);

  // Global exposure cap check: existing 12,000 + new 4,000 > 15,000 -> blocked
  const risk = checkRisk({
    signal: { action: "BUY", qty: 40 },
    symbol: "US:NVDA",
    timeframe: "5m",
    barTime: 1000,
    price: 100,
    strategyId: "ema-cross",
    account: { positions: { "US:AAPL": { qty: 60, avg: 200 } } },
    limits: { maxPositionNotional: 25_000, maxOpenPositions: 5, dailyLossLimit: 1000, maxTotalExposure: 15_000 },
  });
  assert.equal(risk.allowed, false);
  assert.match(risk.reason, /MAX_TOTAL_EXPOSURE/);

  sched.killAll();
});
