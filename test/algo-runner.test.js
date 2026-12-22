import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Isolate store.DATA_DIR to a temp folder before importing algo modules
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fc-algo-test-"));
process.env.QT_DATA_DIR = tmpDir;

const { default: emaCross } = await import("../strategies/ema-cross.js");
const { AlgoRunner, loadStrategies } = await import("../lib/algo/runner.js");
const { checkRisk } = await import("../lib/algo/risk.js");
const { closeAllPaperPositions, readAlgoLogs, routeOrder } = await import("../lib/algo/router.js");
const store = await import("../lib/store.js");
const ta = await import("../public/lib/indicators.js");

test("ema-cross generates deterministic BUY and CLOSE signals", () => {
  // Downtrend followed by sharp rally to trigger fast EMA crossing above slow EMA
  const closes = [
    ...Array.from({ length: 25 }, (_, i) => 120 - i * 0.8),
    105,
    112,
    120,
  ];
  const bars = closes.map((c, i) => ({
    time: 1700000000 + i * 900,
    open: c,
    high: c + 1,
    low: c - 1,
    close: c,
    volume: 1000,
  }));

  const buySig = emaCross.onBar({ bars, params: { fast: 5, slow: 12, qty: 2 }, position: null, ta });
  assert.equal(buySig.action, "BUY");
  assert.equal(buySig.qty, 2);

  // Drop sharply to trigger bearish cross while holding a position
  const downBars = [
    ...bars,
    { time: 1700000000 + 28 * 900, open: 100, high: 101, low: 80, close: 80, volume: 1000 },
  ];
  const closeSig = emaCross.onBar({
    bars: downBars,
    params: { fast: 5, slow: 12, qty: 2 },
    position: { qty: 2, avg: 120 },
    ta,
  });
  assert.equal(closeSig.action, "CLOSE");
  assert.equal(closeSig.qty, 2);
});

test("AlgoRunner evaluates strictly once per closed bar and tags feedSource", async () => {
  const signals = [];
  const runner = new AlgoRunner({
    strategies: new Map([
      [
        "test-strat",
        {
          id: "test-strat",
          name: "Test",
          timeframe: "15m",
          params: { qty: 1 },
          onBar: (ctx) => {
            assert.equal(ctx.bar.feedSource, "Finnhub");
            return { action: "BUY", qty: 1, reason: "test" };
          },
        },
      ],
    ]),
    onSignal: async (s) => {
      signals.push(s);
      return { ok: true };
    },
  });

  await runner.start({ strategyId: "test-strat", symbol: "US:AAPL", timeframe: "15m" });
  const bars = [
    { time: 1000, open: 100, high: 101, low: 99, close: 100, volume: 10 },
    { time: 1900, open: 100, high: 102, low: 100, close: 101, volume: 10 },
  ];

  const r1 = await runner.evaluateBars(bars, { feedSource: "Finnhub" });
  assert.equal(r1.executed, true);
  assert.equal(signals.length, 1);

  // Re-evaluating the same bar.time must skip (zero duplicate intrabar triggers)
  const r2 = await runner.evaluateBars(bars, { feedSource: "Finnhub" });
  assert.equal(r2.skipped, true);
  assert.equal(r2.reason, "already_evaluated");
  assert.equal(signals.length, 1);

  // Advancing to a new closed bar triggers again
  const r3 = await runner.evaluateBars(
    [...bars, { time: 2800, open: 101, high: 103, low: 101, close: 102, volume: 10 }],
    { feedSource: "Finnhub" },
  );
  assert.equal(r3.executed, true);
  assert.equal(signals.length, 2);

  runner.stop();
});

test("Risk guardrails block oversized/daily-loss orders and routeOrder persists paper fills", async () => {
  const seenKeys = new Set();

  // 1. Oversized order blocked
  const big = await routeOrder({
    signal: { action: "BUY", qty: 500, reason: "too big" },
    symbol: "US:AMZN",
    timeframe: "15m",
    barTime: 1000,
    price: 200,
    strategyId: "ema-cross",
    feedSource: "Finnhub",
    limits: { maxPositionNotional: 10_000, maxOpenPositions: 5, dailyLossLimit: 500 },
    seenKeys,
  });
  assert.equal(big.blocked, true);
  assert.match(big.reason, /MAX_POSITION_NOTIONAL/);

  // 2. Valid fill updates paper ledger and persists
  const ok = await routeOrder({
    signal: { action: "BUY", qty: 5, reason: "ema cross" },
    symbol: "US:AMZN",
    timeframe: "15m",
    barTime: 1900,
    price: 200,
    strategyId: "ema-cross",
    feedSource: "Finnhub",
    limits: { maxPositionNotional: 10_000, maxOpenPositions: 5, dailyLossLimit: 500 },
    seenKeys,
  });
  assert.equal(ok.ok, true);

  const saved = store.read("state", {});
  assert.equal(saved.paper.positions["US:AMZN"].qty, 5);
  assert.equal(saved.paper.positions["US:AMZN"].avg, 200);
  assert.ok(saved.paper.cash < 100_000);

  // 3. Duplicate idempotencyKey blocked
  const dup = await routeOrder({
    signal: { action: "BUY", qty: 5, reason: "dup" },
    symbol: "US:AMZN",
    timeframe: "15m",
    barTime: 1900,
    price: 200,
    strategyId: "ema-cross",
    feedSource: "Finnhub",
    limits: { maxPositionNotional: 10_000, maxOpenPositions: 5, dailyLossLimit: 500 },
    seenKeys,
  });
  assert.equal(dup.blocked, true);
  assert.equal(dup.reason, "DUPLICATE_IDEMPOTENCY_KEY");

  // 4. Daily loss limit triggers pauseBot
  const lossCheck = checkRisk({
    signal: { action: "BUY", qty: 1 },
    symbol: "US:AAPL",
    timeframe: "15m",
    barTime: 2800,
    price: 200,
    strategyId: "ema-cross",
    account: saved.paper,
    limits: { maxPositionNotional: 10_000, maxOpenPositions: 5, dailyLossLimit: 500 },
    dailyPnlOverride: -600,
  });
  assert.equal(lossCheck.allowed, false);
  assert.equal(lossCheck.pauseBot, true);

  // 5. Kill switch closes open paper positions and logs
  const closed = closeAllPaperPositions("KILL_SWITCH");
  assert.equal(closed.length, 1);
  assert.equal(Object.keys(store.read("state", {}).paper.positions).length, 0);

  const logs = readAlgoLogs(20);
  assert.ok(logs.some((l) => l.type === "FILL"));
  assert.ok(logs.some((l) => l.type === "RISK_BLOCK"));
  assert.ok(logs.some((l) => l.type === "KILL_SWITCH"));
});

test("All bundled strategies load and execute cleanly on historical bars", async () => {
  const strats = await loadStrategies();
  assert.ok(strats.has("ema-cross"));
  assert.ok(strats.has("rsi-reversion"));
  assert.ok(strats.has("macd-momentum"));
  assert.ok(strats.has("bb-breakout"));

  const bars = Array.from({ length: 60 }, (_, i) => {
    const c = 100 + Math.sin(i / 4) * 15;
    return { time: 1700000000 + i * 900, open: c, high: c + 2, low: c - 2, close: c, volume: 1000 };
  });

  for (const s of strats.values()) {
    const res = s.onBar({ bars, bar: bars.at(-1), index: bars.length - 1, params: s.params, position: null, ta });
    assert.ok(["BUY", "SELL", "CLOSE", "HOLD"].includes(res.action), `${s.id} returned invalid action`);
  }
});
