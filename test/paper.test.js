import { test } from "node:test";
import assert from "node:assert/strict";
import { syncBrackets } from "../public/js/paper.js";

const account = (qty, orders) => ({ positions: { BTC: { qty, avg: 100 } }, orders });
const stop = (qty, extra = {}) => ({ id: "s", symbol: "BTC", side: "sell", type: "stop", price: 95, qty, oco: "x", bracket: true, ...extra });
const target = (qty) => ({ id: "t", symbol: "BTC", side: "sell", type: "limit", price: 110, qty, oco: "x", bracket: true });

test("scaling out shrinks the stop and target to the size still held", () => {
  const a = account(4, [stop(10), target(10)]);
  syncBrackets(a, "BTC");
  assert.deepEqual(a.orders.map((o) => o.qty), [4, 4]);
});

test("closing the position cancels its stop and target", () => {
  const a = { positions: {}, orders: [stop(10), target(10)] };
  syncBrackets(a, "BTC");
  assert.equal(a.orders.length, 0);
});

test("two brackets on one position shrink together and never exceed it", () => {
  const a = account(6, [stop(5), { ...stop(5), id: "s2" }]);
  syncBrackets(a, "BTC");
  assert.deepEqual(a.orders.map((o) => o.qty), [3, 3]);
});

test("a bracket waiting on its limit entry is left alone", () => {
  const entry = { id: "e", symbol: "BTC", side: "buy", type: "limit", price: 98, qty: 10 };
  const a = { positions: {}, orders: [entry, stop(10, { parent: "e" })] };
  syncBrackets(a, "BTC");
  assert.equal(a.orders.length, 2);
  assert.equal(a.orders[1].qty, 10);
});

test("other orders and other symbols are untouched", () => {
  const limit = { id: "l", symbol: "BTC", side: "buy", type: "limit", price: 90, qty: 50 };
  const eth = { ...stop(10), id: "e", symbol: "ETH" };
  const a = account(4, [limit, eth]);
  syncBrackets(a, "BTC");
  assert.deepEqual(a.orders, [limit, eth]);
});
