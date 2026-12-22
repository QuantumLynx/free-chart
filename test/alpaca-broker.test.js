import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fc-alpaca-test-"));
process.env.QT_DATA_DIR = tmpDir;

const { AlpacaBroker } = await import("../lib/algo/brokers/alpaca.js");
const { checkFeedQuality, reconcilePositions } = await import("../lib/algo/reconcile.js");
const { readAlgoLogs, routeOrder } = await import("../lib/algo/router.js");

test("AlpacaBroker sends auth headers, bracket orders, 429 backoff, and closeAllPositions", async () => {
  const calls = [];
  let attempt = 0;

  const broker = new AlpacaBroker({
    mode: "ALPACA_PAPER",
    keyId: "PK_TEST",
    secretKey: "SK_TEST",
    baseBackoffMs: 1,
    sleepFn: async () => {},
    fetchFn: async (url, opts) => {
      calls.push({ url, method: opts.method, headers: opts.headers, body: opts.body ? JSON.parse(opts.body) : null });
      attempt++;
      if (attempt === 1) {
        return {
          ok: false,
          status: 429,
          headers: new Map([["retry-after", "0"]]),
          text: async () => JSON.stringify({ message: "rate limited" }),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        text: async () => JSON.stringify({ id: "ord-1", status: "accepted" }),
      };
    },
  });

  // Bracket order with 429 retry
  const ord = await broker.submitOrder({
    symbol: "US:AAPL",
    qty: 5,
    side: "buy",
    type: "limit",
    limitPrice: 200,
    stopLoss: 190,
    takeProfit: 220,
  });
  assert.equal(ord.id, "ord-1");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, "https://paper-api.alpaca.markets/v2/orders");
  assert.equal(calls[0].headers["APCA-API-KEY-ID"], "PK_TEST");
  assert.equal(calls[0].headers["APCA-API-SECRET-KEY"], "SK_TEST");
  assert.deepEqual(calls[0].body, {
    symbol: "AAPL",
    qty: "5",
    side: "buy",
    type: "limit",
    time_in_force: "day",
    limit_price: "200",
    order_class: "bracket",
    stop_loss: { stop_price: "190" },
    take_profit: { limit_price: "220" },
  });

  await broker.closeAllPositions();
  assert.equal(calls.at(-1).method, "DELETE");
  assert.equal(calls.at(-1).url, "https://paper-api.alpaca.markets/v2/positions?cancel_orders=true");

  // ALPACA_LIVE targets live host
  const live = new AlpacaBroker({
    mode: "ALPACA_LIVE",
    keyId: "PK_LIVE",
    secretKey: "SK_LIVE",
    fetchFn: async (url) => ({
      ok: false,
      status: 401,
      headers: new Map(),
      text: async () => JSON.stringify({ message: "forbidden" }),
    }),
  });
  await assert.rejects(() => live.getAccount(), (e) => e.status === 401 && /forbidden/.test(e.message));
});

test("Feed-Quality Guard allows slots 1-80 WS and blocks slot 81+ Yahoo or stale bars", async () => {
  const nowSec = 1700000000;

  // Slot 12 (Finnhub WS), fresh bar -> allowed
  const okFq = checkFeedQuality({
    symbol: "US:AMZN",
    timeframe: "15m",
    barTime: nowSec - 600,
    route: { slot: 12, source: "Finnhub", mode: "WS" },
    nowSec,
  });
  assert.equal(okFq.ok, true);

  // Slot 81 (Yahoo overflow) -> blocked with FEED_DEGRADED_GUARD
  let submitCalled = false;
  const mockBroker = {
    submitOrder: async () => {
      submitCalled = true;
      return { id: "ord-2" };
    },
  };

  const blocked = await routeOrder({
    signal: { action: "BUY", qty: 1 },
    symbol: "US:OVR81",
    timeframe: "15m",
    barTime: nowSec - 60,
    price: 100,
    strategyId: "ema-cross",
    feedSource: "Yahoo",
    route: { slot: 81, source: "Yahoo", mode: "REST" },
    nowSec,
    mode: "ALPACA_PAPER",
    broker: mockBroker,
  });
  assert.equal(blocked.blocked, true);
  assert.equal(blocked.code, "FEED_DEGRADED_GUARD");
  assert.equal(submitCalled, false);

  // Slot 10 (Finnhub WS) but stale bar (> 2 * 15m) -> blocked
  const stale = checkFeedQuality({
    symbol: "US:AMZN",
    timeframe: "15m",
    barTime: nowSec - 2000,
    route: { slot: 10, source: "Finnhub", mode: "WS" },
    nowSec,
  });
  assert.equal(stale.ok, false);
  assert.equal(stale.code, "FEED_DEGRADED_GUARD");

  // Slot 10 (Finnhub WS) with fresh bar -> submits order to broker
  const passed = await routeOrder({
    signal: { action: "BUY", qty: 2 },
    symbol: "US:AMZN",
    timeframe: "15m",
    barTime: nowSec - 60,
    price: 200,
    strategyId: "ema-cross",
    feedSource: "Finnhub",
    route: { slot: 10, source: "Finnhub", mode: "WS" },
    nowSec,
    mode: "ALPACA_PAPER",
    broker: mockBroker,
  });
  assert.equal(passed.ok, true);
  assert.equal(submitCalled, true);

  const logs = readAlgoLogs(20);
  assert.ok(logs.some((l) => l.type === "FEED_DEGRADED_GUARD"));
});

test("reconcilePositions detects drift and syncs local state to broker", async () => {
  let synced = null;
  const logs = [];
  const res = await reconcilePositions({
    broker: {
      mode: "ALPACA_PAPER",
      getPositions: async () => [{ symbol: "NVDA", qty: "10", avg_entry_price: "135.50" }],
    },
    getLocalPositions: () => ({ "US:NVDA": { qty: 5, avg: 130 } }),
    onSync: (map) => { synced = map; },
    onLog: (e) => logs.push(e),
  });

  assert.equal(res.inSync, false);
  assert.equal(res.diffs.length, 1);
  assert.deepEqual(synced["US:NVDA"], { qty: 10, avg: 135.5 });
  assert.equal(logs[0].type, "RECONCILE_DRIFT");
});
