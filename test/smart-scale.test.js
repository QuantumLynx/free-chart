import { test } from "node:test";
import assert from "node:assert/strict";
import { shouldRestoreSmartScale } from "../public/lib/smart-scale.js";

const view = (from, to) => ({ from, to });

test("zooming the time axis restores smart scale", () => {
  assert.equal(shouldRestoreSmartScale(view(100, 260), view(140, 220)), true);
  assert.equal(shouldRestoreSmartScale(view(140, 220), view(80, 300)), true);
});

test("panning the time axis restores smart scale", () => {
  assert.equal(shouldRestoreSmartScale(view(100, 260), view(70, 230)), true);
});

test("an unchanged view leaves a manual price scale alone", () => {
  assert.equal(shouldRestoreSmartScale(view(100, 260), view(100, 260)), false);
});

test("dragging the price axis does not restore smart scale", () => {
  assert.equal(
    shouldRestoreSmartScale(view(100, 260), view(140, 220), { draggingPriceAxis: true }),
    false,
  );
});

test("a new bar that shifts the view does not restore smart scale", () => {
  assert.equal(
    shouldRestoreSmartScale(view(100, 260), view(101, 261), { barsChanged: true }),
    false,
  );
});

test("a missing range does not restore smart scale", () => {
  assert.equal(shouldRestoreSmartScale(null, view(100, 260)), false);
  assert.equal(shouldRestoreSmartScale(view(100, 260), null), false);
});
