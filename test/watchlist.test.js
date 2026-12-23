import { test } from "node:test";
import assert from "node:assert/strict";
import { moveSymbol, shownLists } from "../public/js/watchlist.js";

const fresh = () => ({ Main: ["A", "B", "C", "D"], Crypto: ["X", "Y"] });

test("dragging a symbol reorders it within its list", () => {
  const l = fresh();
  assert.equal(moveSymbol(l, "Main", "D", "Main", "A"), true);
  assert.deepEqual(l.Main, ["D", "A", "B", "C"]);
  moveSymbol(l, "Main", "D", "Main", undefined); // dropped at the end
  assert.deepEqual(l.Main, ["A", "B", "C", "D"]);
  moveSymbol(l, "Main", "A", "Main", "C");
  assert.deepEqual(l.Main, ["B", "A", "C", "D"]);
});

test("dragging onto another list moves it there without duplicating", () => {
  const l = fresh();
  moveSymbol(l, "Main", "B", "Crypto", "Y");
  assert.deepEqual(l.Main, ["A", "C", "D"]);
  assert.deepEqual(l.Crypto, ["X", "B", "Y"]);
  const d = { Main: ["A", "B"], Other: ["B", "Z"] };
  moveSymbol(d, "Main", "B", "Other", undefined);
  assert.deepEqual(d, { Main: ["A"], Other: ["Z", "B"] });
});

test("dropping on itself or an unknown list changes nothing", () => {
  const l = fresh();
  assert.equal(moveSymbol(l, "Main", "B", "Main", "B"), false);
  assert.equal(moveSymbol(l, "Main", "B", "Nope", undefined), false);
  assert.deepEqual(l, fresh());
});

test("All lists shows every list in order; otherwise just the active one", () => {
  const l = fresh();
  assert.deepEqual(shownLists(l, "Crypto", true), ["Main", "Crypto"]);
  assert.deepEqual(shownLists(l, "Crypto", false), ["Crypto"]);
  assert.deepEqual(shownLists(l, "Gone", false), ["Main"]);
});

test("sorting shows rows by symbol, change % or price without changing the saved list", async () => {
  // A YouTube comment asked for sorting in the list.
  const { sortSymbols } = await import("../public/js/watchlist.js");
  const list = ["BINANCE:ETHUSDT", "BINANCE:BTCUSDT", "KRAKEN:SHXUSD", "US:AAPL"];
  const q = { "BINANCE:ETHUSDT": { price: 3000, changePct: -2 }, "BINANCE:BTCUSDT": { price: 90000, changePct: 1 }, "US:AAPL": { price: 200, changePct: 5 } };
  const name = (s) => s.split(":")[1];
  assert.deepEqual(sortSymbols(list, "own", q, name), list);
  assert.deepEqual(sortSymbols(list, "az", q, name), ["US:AAPL", "BINANCE:BTCUSDT", "BINANCE:ETHUSDT", "KRAKEN:SHXUSD"]);
  assert.deepEqual(sortSymbols(list, "chgDown", q, name), ["US:AAPL", "BINANCE:BTCUSDT", "BINANCE:ETHUSDT", "KRAKEN:SHXUSD"]);
  assert.deepEqual(sortSymbols(list, "chgUp", q, name), ["BINANCE:ETHUSDT", "BINANCE:BTCUSDT", "US:AAPL", "KRAKEN:SHXUSD"]);
  assert.deepEqual(sortSymbols(list, "priceDown", q, name), ["BINANCE:BTCUSDT", "BINANCE:ETHUSDT", "US:AAPL", "KRAKEN:SHXUSD"]);
  assert.equal(list[0], "BINANCE:ETHUSDT", "the saved order is untouched");
});

test("sortSectionedSymbols preserves section headers, respects collapsed sections, and sorts within each section", async () => {
  const { sortSectionedSymbols } = await import("../public/js/watchlist.js");
  const list = [
    "US:SPY",
    "###Stocks",
    "US:TSLA",
    "US:AAPL",
    "US:AMZN",
    "###Crypto",
    "BINANCE:ETHUSDT",
    "BINANCE:BTCUSDT",
  ];
  const q = {
    "US:SPY": { price: 500, changePct: 0.5 },
    "US:TSLA": { price: 390, changePct: -1.2 },
    "US:AAPL": { price: 340, changePct: 2.5 },
    "US:AMZN": { price: 272, changePct: 1.1 },
    "BINANCE:ETHUSDT": { price: 3000, changePct: -3.0 },
    "BINANCE:BTCUSDT": { price: 90000, changePct: 4.0 },
  };
  const name = (s) => s.split(":")[1];

  // Sorted by changePct descending: sections stay in place, items sort inside each section
  assert.deepEqual(
    sortSectionedSymbols(list, "chgDown", q, name, {}, "Main"),
    [
      "US:SPY",
      "###Stocks",
      "US:AAPL",
      "US:AMZN",
      "US:TSLA",
      "###Crypto",
      "BINANCE:BTCUSDT",
      "BINANCE:ETHUSDT",
    ],
  );

  // Collapsed section hides its symbols even when sorting
  assert.deepEqual(
    sortSectionedSymbols(list, "az", q, name, { "Main:###Stocks": true }, "Main"),
    [
      "US:SPY",
      "###Stocks",
      "###Crypto",
      "BINANCE:BTCUSDT",
      "BINANCE:ETHUSDT",
    ],
  );

  // Original list is never mutated
  assert.equal(list[2], "US:TSLA");
});

test("PRE columns stay on the watchlist only while the US session is pre-market", async () => {
  const { watchlistShowsPreColumns } = await import("../public/js/watchlist.js");
  assert.equal(watchlistShowsPreColumns({}), false, "unknown session does not keep stale PRE columns");
  assert.equal(watchlistShowsPreColumns({ "US:AAPL": { price: 1 } }), false);
  assert.equal(
    watchlistShowsPreColumns({ "US:AAPL": { marketSession: "pre" }, "BINANCE:BTCUSDT": { price: 1 } }),
    true,
  );
  assert.equal(watchlistShowsPreColumns({ "US:AAPL": { marketSession: "regular" } }), false);
  assert.equal(watchlistShowsPreColumns({ "US:AAPL": { marketSession: "post" } }), false);
  assert.equal(watchlistShowsPreColumns({ "US:AAPL": { marketSession: "closed" } }), false);
  assert.equal(
    watchlistShowsPreColumns({
      "US:AAPL": { marketSession: "pre" },
      "US:NVDA": { marketSession: "regular" },
    }),
    false,
    "regular session wins if quotes disagree",
  );
});
