import test from "node:test";
import assert from "node:assert/strict";
import sr150, { confirmedSwings, signalAt } from "../strategies/sr150.js";
import { backtestStrategy } from "../lib/algo/parity.js";
import { parseYahoo } from "../lib/providers.js";

const day = (i, o, h, l, c, v = 1000) => ({
  time: 1_700_000_000 + i * 86400,
  open: o,
  high: h,
  low: l,
  close: c,
  volume: v,
});

function flatBars(n, price = 100) {
  return Array.from({ length: n }, (_, i) => day(i, price, price + 1, price - 1, price, 1000));
}

test("a swing low is unused until the 10 following days have closed", () => {
  const bars = flatBars(21, 100);
  bars[10] = day(10, 100, 101, 90, 100, 1000);
  assert.equal(confirmedSwings(bars.slice(0, 20), 20).lows.length, 0);
  const ready = confirmedSwings(bars, 21);
  assert.equal(ready.lows.length, 1);
  assert.equal(ready.lows[0].price, 90);
  assert.equal(ready.lows[0].index, 10);
});

test("entry needs close above SMA150, volume, an up close, and a nearby swing low", () => {
  const bars = flatBars(180, 100);
  // Confirmed swing low well before the signal bar.
  bars[150] = day(150, 100, 101, 96, 100, 1000);
  const t = 170;
  bars[t] = day(t, 100, 102, 96.2, 101.5, 2000);
  const hit = signalAt(bars, t, null);
  assert.equal(hit.action, "BUY");
  assert.ok(hit.stop < 96);

  const quiet = bars.map((b) => ({ ...b }));
  quiet[t] = { ...quiet[t], volume: 1000 };
  assert.equal(signalAt(quiet, t, null).action, "HOLD");
});

test("a later bar cannot change a signal that was already decided", () => {
  const bars = flatBars(180, 100);
  bars[150] = day(150, 100, 101, 96, 100, 1000);
  bars[170] = day(170, 100, 102, 96.2, 101.5, 2000);
  const before = signalAt(bars.slice(0, 171), 170, null);
  bars.push(day(180, 80, 81, 70, 72, 5000));
  const after = signalAt(bars.slice(0, 171), 170, null);
  assert.deepEqual(after, before);
});

test("SR150 holds while the history is shorter than the SMA warm-up", () => {
  const bars = flatBars(40);
  const sig = sr150.onBar({ bars, bar: bars.at(-1), index: bars.length - 1, params: {}, position: null });
  assert.equal(sig.action, "HOLD");
  assert.equal(sr150.id, "sr150");
  assert.equal(sr150.timeframe, "1D");
  assert.equal(sr150.execution.fill, "nextOpen");
});

test("a close below the stop exits, and the stop only ratchets up when there is no target", async () => {
  const { signalAt, stateBefore } = await import("../strategies/sr150.js");
  const bars = flatBars(180, 100);
  bars[150] = day(150, 100, 101, 96, 100, 1000);
  bars[170] = day(170, 100, 102, 96.2, 101.5, 2000);
  const entry = signalAt(bars, 170, { side: "flat" });
  assert.equal(entry.action, "BUY");

  const held = { side: "long", stop: entry.stop, target: entry.target, entryIndex: 170 };
  bars[171] = day(171, 101, 102, 90, entry.stop - 0.01, 1000);
  assert.equal(signalAt(bars, 171, held).action, "CLOSE");

  const noTarget = { side: "long", stop: 80, target: null, entryIndex: 170 };
  bars[171] = day(171, 101, 103, 100.5, 102, 1000);
  const after = stateBefore(
    bars.map((b, i) => (i === 170 ? { ...b } : b)).slice(0, 172),
    172,
  );
  assert.equal(signalAt(bars.slice(0, 172), 171, noTarget).action, "HOLD");
  assert.ok(after.stop >= 80);
});

test("SR150 backtest fills the next open with 100% of equity and 0.05% slippage", () => {
  const bars = flatBars(180, 100);
  bars[150] = day(150, 100, 101, 96, 100, 1000);
  bars[170] = day(170, 100, 102, 96.2, 101.5, 2000);
  bars[171] = day(171, 110, 111, 109, 110.5, 1000);
  bars[172] = day(172, 100, 101, 90, 90, 1000);
  bars[173] = day(173, 88, 89, 87, 88, 1000);
  const res = backtestStrategy(bars, sr150, {
    symbol: "US:NVDA",
    timeframe: "1D",
    initialCapital: 10_000,
    feePct: 0,
    slippagePct: 0.05,
    start: "2023-01-01",
    end: "2024-12-31",
  });
  assert.ok(res.trades.length >= 1);
  const trade = res.trades[0];
  assert.equal(trade.entryTime, bars[171].time);
  assert.equal(trade.entryPrice, 110 * 1.0005);
  assert.ok(trade.qty > 80);
  assert.equal(res.stats.initialCapital, 10_000);
});

test("Yahoo daily bars can be split- and dividend-adjusted from adjclose", () => {
  const j = {
    chart: {
      result: [{
        meta: { gmtoffset: 0 },
        timestamp: [1_700_000_000, 1_700_086_400],
        indicators: {
          quote: [{ open: [100, 50], high: [110, 55], low: [90, 45], close: [100, 50], volume: [10, 20] }],
          adjclose: [{ adjclose: [80, 50] }],
        },
      }],
    },
  };
  const raw = parseYahoo(j, "1D");
  const adj = parseYahoo(j, "1D", { adjusted: true });
  assert.equal(raw[0].close, 100);
  assert.equal(adj[0].close, 80);
  assert.equal(adj[0].open, 80);
  assert.equal(adj[0].high, 88);
  assert.equal(adj[1].close, 50);
});
