import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fc-oanda-test-"));
process.env.QT_DATA_DIR = tmpDir;

const { OandaBroker, computeAtrPositionSize, toOandaInstrument } = await import("../lib/algo/brokers/oanda.js");
const { formatAlgoWebhookText, sendAlgoWebhook } = await import("../lib/algo/notify.js");

test("toOandaInstrument and computeAtrPositionSize work accurately", () => {
  assert.equal(toOandaInstrument("OANDA:EURUSD"), "EUR_USD");
  assert.equal(toOandaInstrument("FX:XAUUSD"), "XAU_USD");
  assert.equal(toOandaInstrument("GBP/USD"), "GBP_USD");

  // Equity $100k, 1% risk = $1,000; ATR = 0.005, mult = 2 -> stopDistance = 0.01 -> 100,000 units
  const sz = computeAtrPositionSize({ equity: 100_000, riskPct: 1, atr: 0.005, atrMult: 2 });
  assert.equal(sz.qty, 100_000);
  assert.equal(sz.stopDistance, 0.01);
});

test("OandaBroker sends Bearer token, trailingStopLossOnFill, and closeAllPositions", async () => {
  const calls = [];
  const broker = new OandaBroker({
    mode: "OANDA_PRACTICE",
    token: "OANDA_TOK",
    accountId: "101-001-1",
    fetchFn: async (url, opts) => {
      calls.push({ url, method: opts.method, headers: opts.headers, body: opts.body ? JSON.parse(opts.body) : null });
      if (url.endsWith("/openPositions")) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ positions: [{ instrument: "EUR_USD", long: { units: "1000" }, short: { units: "0" } }] }),
        };
      }
      return {
        ok: true,
        status: 201,
        text: async () => JSON.stringify({ orderFillTransaction: { id: "oa-1" } }),
      };
    },
  });

  const ord = await broker.submitOrder({
    symbol: "OANDA:EURUSD",
    qty: 1000,
    side: "buy",
    trailingStopDistance: 0.0025,
  });
  assert.equal(ord.orderFillTransaction.id, "oa-1");
  assert.equal(calls[0].url, "https://api-fxpractice.oanda.com/v3/accounts/101-001-1/orders");
  assert.equal(calls[0].headers.Authorization, "Bearer OANDA_TOK");
  assert.deepEqual(calls[0].body.order, {
    type: "MARKET",
    instrument: "EUR_USD",
    units: "1000",
    timeInForce: "FOK",
    trailingStopLossOnFill: { distance: "0.00250" },
  });

  const closed = await broker.closeAllPositions();
  assert.equal(closed.length, 1);
  assert.equal(calls.at(-1).method, "PUT");
  assert.deepEqual(calls.at(-1).body, { longUnits: "ALL" });
});

test("sendAlgoWebhook formats Discord, Slack, and generic payloads", async () => {
  const sent = [];
  const mockFetch = async (url, opts) => {
    sent.push({ url, body: JSON.parse(opts.body) });
    return { ok: true, status: 200 };
  };

  const ev = { type: "FILL", symbol: "US:AMZN", side: "buy", qty: 2, price: 270, mode: "INTERNAL_PAPER", reason: "EMA cross" };
  assert.match(formatAlgoWebhookText(ev), /\[free-chart Algo\] FILL \[INTERNAL_PAPER\]: US:AMZN BUY 2 @ 270/);

  await sendAlgoWebhook("https://discord.com/api/webhooks/123/abc", ev, { fetchFn: mockFetch });
  await sendAlgoWebhook("https://hooks.slack.com/services/T/B/X", ev, { fetchFn: mockFetch });
  await sendAlgoWebhook("https://example.com/hook", ev, { fetchFn: mockFetch });

  assert.equal(typeof sent[0].body.content, "string");
  assert.equal(typeof sent[1].body.text, "string");
  assert.equal(sent[2].body.event.type, "FILL");
});
