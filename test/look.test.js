import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chartLook } from '../public/lib/look.js';
import { readdirSync, readFileSync } from 'node:fs';

const theme = { up: '#089981', down: '#f23645', bg: '#131722' };

test('no settings follows the theme', () => {
  assert.deepEqual(chartLook(undefined, theme), {
    up: '#089981', down: '#f23645', bg: '#131722',
    vertGrid: true, horzGrid: true, borders: false, wicks: true, priceLine: true, countdown: true,
  });
});

test('custom colours, grid and toggles apply', () => {
  const l = chartLook({ up: '#2962ff', down: '#ff9800', bg: '#000000', grid: 'horz', borders: true, wicks: false, priceLine: false }, theme);
  assert.equal(l.up, '#2962ff');
  assert.equal(l.down, '#ff9800');
  assert.equal(l.bg, '#000000');
  assert.equal(l.vertGrid, false);
  assert.equal(l.horzGrid, true);
  assert.equal(l.borders, true);
  assert.equal(l.wicks, false);
  assert.equal(l.priceLine, false);
  assert.equal(chartLook({ countdown: false }, theme).countdown, false);
});

test('bad values fall back instead of breaking the chart', () => {
  const l = chartLook({ up: 'red;', bg: 'javascript:', grid: 'diagonal' }, theme);
  assert.equal(l.up, '#089981');
  assert.equal(l.bg, '#131722');
  assert.equal(l.vertGrid && l.horzGrid, true);
  assert.equal(chartLook({ grid: 'none' }, theme).vertGrid, false);
});

test("every chart keeps TradingView's attribution logo (Apache 2.0 NOTICE)", () => {
  const dir = new URL("../public/js/", import.meta.url);
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".js"))) {
    const src = readFileSync(new URL(f, dir), "utf8");
    assert.doesNotMatch(src, /attributionLogo\s*:\s*false/, `${f} hides the attribution logo`);
  }
});

test("on a phone the top bar wraps so Indicators, Replay and every timeframe stay on screen", () => {
  const css = readFileSync(new URL("../public/css/app.css", import.meta.url), "utf8");
  const phone = css.match(/@media \(max-width: 600px\) \{([\s\S]*?)\n\}/);
  assert.ok(phone, "no phone layout in app.css");
  assert.match(phone[1], /\.topbar \{[^}]*flex-wrap: wrap/, "top bar must wrap on a phone");
  assert.match(phone[1], /\.main[^{]*\{[^}]*flex: 1/, "chart area must fill what the top bar leaves");
});
