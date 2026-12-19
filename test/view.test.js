import { test } from "node:test";
import assert from "node:assert/strict";
import { viewRange } from "../public/lib/view.js";

test("default view: latest bar near the right edge", () => {
  assert.deepEqual(viewRange(1000, { reset: true }), { from: 840, to: 1008 });
  assert.deepEqual(viewRange(1000, { width: 100 }), { from: 908, to: 1008 });
});

test("centred view: the last 35 candles sit in the middle of the screen", () => {
  const r = viewRange(1000, { reset: true, centre: 35 });
  assert.deepEqual(r, { from: 930, to: 1035 });
  const mid = (r.from + r.to) / 2;
  assert.equal(mid, (965 + 1000) / 2); // middle of the screen = middle of bars 965..999
});

test("centred view stays centred when a new bar arrives or the user has zoomed", () => {
  for (const width of [105, 200, 60]) {
    const r = viewRange(1001, { width, centre: 35 });
    assert.equal(r.to - r.from, width);
    assert.equal((r.from + r.to) / 2, (966 + 1001) / 2);
  }
  // zoomed in tighter than 35 candles: still centred on them
  const r = viewRange(1001, { width: 20, centre: 35 });
  assert.equal((r.from + r.to) / 2, (966 + 1001) / 2);
});
