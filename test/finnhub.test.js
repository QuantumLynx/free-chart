import test from "node:test";
import assert from "node:assert/strict";
import {
  FinnhubRestClient,
  FinnhubStream,
  MAX_CALLS_PER_MIN,
  normalizeFinnhubTrade,
} from "../lib/feeds/finnhub.js";
import { ALPACA_CAP, FINNHUB_CAP, FeedRouter } from "../lib/feeds/router.js";

test("normalizeFinnhubTrade normalizes trade frames", () => {
  const tick = normalizeFinnhubTrade({ s: "aapl", p: 215.42, t: 1700000000500, v: 120 });
  assert.deepEqual(tick, {
    symbol: "US:AAPL",
    ticker: "AAPL",
    price: 215.42,
    volume: 120,
    time: 1700000000,
    source: "Finnhub",
    mode: "WS",
  });
  assert.equal(normalizeFinnhubTrade({ s: "AAPL" }), null);
});

test("FinnhubStream subscribes, emits ticks, and resubscribes on reconnect", async () => {
  const sockets = [];
  class MockWS {
    constructor(url) {
      this.url = url;
      this.readyState = 0;
      this.sent = [];
      this.listeners = {};
      sockets.push(this);
    }
    addEventListener(ev, fn) {
      (this.listeners[ev] ||= []).push(fn);
    }
    send(data) {
      this.sent.push(JSON.parse(data));
    }
    close() {
      this.readyState = 3;
      (this.listeners.close || []).forEach((fn) => fn());
    }
    triggerOpen() {
      this.readyState = 1;
      (this.listeners.open || []).forEach((fn) => fn());
    }
    triggerMessage(obj) {
      (this.listeners.message || []).forEach((fn) => fn({ data: JSON.stringify(obj) }));
    }
  }

  const stream = new FinnhubStream({
    apiKey: "test-key",
    WebSocketCtor: MockWS,
    minBackoffMs: 10,
    maxBackoffMs: 40,
  });

  const ticks = [];
  stream.on("tick", (t) => ticks.push(t));
  stream.subscribe("US:NVDA");
  stream.subscribe("MSFT");

  assert.equal(sockets.length, 1);
  sockets[0].triggerOpen();
  assert.deepEqual(sockets[0].sent, [
    { type: "subscribe", symbol: "NVDA" },
    { type: "subscribe", symbol: "MSFT" },
  ]);

  sockets[0].triggerMessage({
    type: "trade",
    data: [{ s: "NVDA", p: 142.5, t: 1700000005000, v: 50 }],
  });
  assert.equal(ticks.length, 1);
  assert.equal(ticks[0].symbol, "US:NVDA");
  assert.equal(stream.getLatest("NVDA").price, 142.5);

  // Drop socket and wait for exponential-backoff reconnect
  sockets[0].close();
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(sockets.length, 2);
  sockets[1].triggerOpen();
  assert.deepEqual(sockets[1].sent, [
    { type: "subscribe", symbol: "NVDA" },
    { type: "subscribe", symbol: "MSFT" },
  ]);

  stream.close();
});

test("FinnhubRestClient enforces 55/min cap, response cache, and 429 cooldown", async () => {
  let now = 1_000_000;
  let fetchCount = 0;
  let nextStatus = 200;

  const client = new FinnhubRestClient({
    apiKey: "test-key",
    nowFn: () => now,
    cacheMs: 3000,
    cooldownMs: 60_000,
    fetchFn: async () => {
      fetchCount++;
      if (nextStatus === 429) {
        return { ok: false, status: 429, json: async () => ({}) };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ c: 100 + fetchCount, dp: 1.5, h: 105, l: 99, o: 100, pc: 98.5, t: 1700000000 }),
      };
    },
  });

  // Cache hit within 3s does not increment fetchCount
  const q1 = await client.getQuote("AAPL");
  const q2 = await client.getQuote("US:AAPL");
  assert.equal(q1.price, q2.price);
  assert.equal(fetchCount, 1);
  assert.equal(q1.source, "Finnhub");
  assert.equal(q1.mode, "REST");

  // Fill remaining 54 calls in the 60s window
  for (let i = 1; i < MAX_CALLS_PER_MIN; i++) {
    await client.getQuote(`SYM${i}`);
  }
  assert.equal(fetchCount, MAX_CALLS_PER_MIN);
  assert.equal(client.remainingCalls(), 0);

  // 56th call in same minute is blocked by local rate limiter
  await assert.rejects(() => client.getQuote("OVERCAP"), (e) => e.status === 429 && e.rateLimited === true);
  assert.equal(fetchCount, MAX_CALLS_PER_MIN);

  // Advance past 60s window, then simulate upstream 429 cooldown
  now += 61_000;
  nextStatus = 429;
  await assert.rejects(() => client.getQuote("TRIG429"), (e) => e.status === 429);
  assert.equal(client.isCoolingDown(), true);
  const callsAt429 = fetchCount;
  nextStatus = 200;
  await assert.rejects(() => client.getQuote("DURING_COOLDOWN"), (e) => e.status === 429);
  assert.equal(fetchCount, callsAt429);
});

test("FeedRouter enforces 50 Finnhub + 30 Alpaca slots and overflows 81+ to Yahoo", () => {
  const synced = [];
  const mockStream = {
    connected: true,
    setApiKey() {},
    sync(syms) {
      synced.push([...syms]);
    },
  };
  const mockRest = { setApiKey() {} };

  const router = new FeedRouter({
    finnhubEnabled: () => true,
    alpacaEnabled: () => true,
    getFinnhubKey: () => "fh-key",
    finnhubStream: mockStream,
    finnhubRest: mockRest,
  });

  const syms = Array.from({ length: 90 }, (_, i) => `US:S${i + 1}`);
  const routes = router.routeSymbols(syms);

  assert.equal(routes.S1.source, "Finnhub");
  assert.equal(routes.S1.mode, "WS");
  assert.equal(routes.S50.source, "Finnhub");
  assert.equal(routes.S51.source, "Alpaca");
  assert.equal(routes.S51.mode, "WS");
  assert.equal(routes.S80.source, "Alpaca");
  assert.equal(routes.S81.source, "Yahoo");
  assert.equal(routes.S81.mode, "REST");
  assert.equal(routes.S90.source, "Yahoo");

  const st = router.getStatus();
  assert.equal(st.finnhub.slotsUsed, FINNHUB_CAP);
  assert.equal(st.alpaca.slotsUsed, ALPACA_CAP);
  assert.equal(st.overflowCount, 10);
  assert.equal(synced.at(-1).length, 50);

  // When Finnhub is disabled, Alpaca takes slots 1-30 and 31+ overflow to Yahoo
  const noFhRouter = new FeedRouter({
    finnhubEnabled: () => false,
    alpacaEnabled: () => true,
    getFinnhubKey: () => "",
    finnhubStream: mockStream,
    finnhubRest: mockRest,
  });
  const r2 = noFhRouter.routeSymbols(syms.slice(0, 35));
  assert.equal(r2.S1.source, "Alpaca");
  assert.equal(r2.S30.source, "Alpaca");
  assert.equal(r2.S31.source, "Yahoo");
});
