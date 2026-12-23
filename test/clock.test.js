import { test } from "node:test";
import assert from "node:assert/strict";
import { tzOffsetSec, zonedToUtc, formatClock, zoneLabel } from "../public/lib/clock.js";

test("UTC offset is zero and a named zone follows its daylight saving rules", () => {
  const winter = Date.UTC(2026, 0, 15) / 1000;
  const summer = Date.UTC(2026, 6, 15) / 1000;
  assert.equal(tzOffsetSec("UTC", winter), 0);
  assert.equal(tzOffsetSec("America/New_York", winter), -5 * 3600);
  assert.equal(tzOffsetSec("America/New_York", summer), -4 * 3600);
  assert.equal(tzOffsetSec("Europe/Berlin", summer), 2 * 3600);
});

test("a wall-clock time in a zone converts to the right UTC instant", () => {
  // 09:30 New York in January is 14:30 UTC
  assert.equal(zonedToUtc("2026-01-15", "09:30", "America/New_York"), Date.UTC(2026, 0, 15, 14, 30) / 1000);
  // 09:30 New York in July (EDT) is 13:30 UTC
  assert.equal(zonedToUtc("2026-07-15", "09:30", "America/New_York"), Date.UTC(2026, 6, 15, 13, 30) / 1000);
  // Date only means midnight in that zone
  assert.equal(zonedToUtc("2026-01-15", "", "UTC"), Date.UTC(2026, 0, 15) / 1000);
});

test("garbage input gives null instead of a bad timestamp", () => {
  assert.equal(zonedToUtc("not-a-date", "10:00", "UTC"), null);
});

test("the clock shows the time in the chosen zone", () => {
  const t = Date.UTC(2026, 0, 15, 14, 5, 9) / 1000;
  assert.equal(formatClock(t, "UTC"), "14:05:09");
  assert.equal(formatClock(t, "America/New_York"), "09:05:09");
});

test("zone labels are short and readable", () => {
  assert.equal(zoneLabel("local"), "Local");
  assert.equal(zoneLabel("UTC"), "UTC");
  assert.equal(zoneLabel("America/New_York"), "New York");
});
