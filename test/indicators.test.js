import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as I from '../public/lib/indicators.js';

const bars = JSON.parse(readFileSync(new URL('./fixtures/btc-1d.json', import.meta.url), 'utf8'));
const close = bars.map((b) => b.close);
const near = (a, b, tol = 1e-6) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));

// Independent, deliberately naive versions of the textbook formulas.
function naiveEma(src, n) {
  const out = []; let prev;
  for (let i = 0; i < src.length; i++) {
    if (i < n - 1) { out.push(NaN); continue; }
    if (i === n - 1) { prev = src.slice(0, n).reduce((a, b) => a + b) / n; out.push(prev); continue; }
    prev = (src[i] - prev) * (2 / (n + 1)) + prev; out.push(prev);
  }
  return out;
}
function naiveRsi(src, n) {
  // Wilder's original method: seed with simple averages, then smooth.
  const out = new Array(src.length).fill(NaN);
  let g = 0, l = 0;
  for (let i = 1; i <= n; i++) { const d = src[i] - src[i - 1]; g += Math.max(d, 0); l += Math.max(-d, 0); }
  g /= n; l /= n; out[n] = 100 - 100 / (1 + g / l);
  for (let i = n + 1; i < src.length; i++) {
    const d = src[i] - src[i - 1];
    g = (g * (n - 1) + Math.max(d, 0)) / n; l = (l * (n - 1) + Math.max(-d, 0)) / n;
    out[i] = 100 - 100 / (1 + g / l);
  }
  return out;
}
function naiveAtr(b, n) {
  const trs = b.map((x, i) => (i ? Math.max(x.high - x.low, Math.abs(x.high - b[i - 1].close), Math.abs(x.low - b[i - 1].close)) : x.high - x.low));
  const out = new Array(b.length).fill(NaN);
  let a = trs.slice(0, n).reduce((s, v) => s + v) / n; out[n - 1] = a;
  for (let i = n; i < b.length; i++) { a = (a * (n - 1) + trs[i]) / n; out[i] = a; }
  return out;
}

test('SMA matches a plain average', () => {
  const s = I.sma(close, 20);
  for (const i of [19, 100, 999]) assert.ok(near(s[i], close.slice(i - 19, i + 1).reduce((a, b) => a + b) / 20));
  assert.ok(Number.isNaN(s[18]));
});

test('EMA is seeded with the SMA and matches the textbook recursion', () => {
  const a = I.ema(close, 21), b = naiveEma(close, 21);
  for (const i of [20, 21, 500, 999]) assert.ok(near(a[i], b[i]), `i=${i}`);
});

test("RSI matches Wilder's method", () => {
  const a = I.compute('rsi', bars, { length: 14 }).value, b = naiveRsi(close, 14);
  assert.ok(Number.isNaN(a[13]));
  for (const i of [14, 15, 200, 999]) assert.ok(near(a[i], b[i]), `i=${i} ${a[i]} vs ${b[i]}`);
  assert.ok(a.slice(14).every((v) => v >= 0 && v <= 100));
});

test('ATR uses Wilder smoothing', () => {
  const a = I.atr(bars, 14), b = naiveAtr(bars, 14);
  for (const i of [13, 14, 500, 999]) assert.ok(near(a[i], b[i]), `i=${i}`);
});

test('MACD line is fast EMA minus slow EMA, histogram is MACD minus signal', () => {
  const m = I.compute('macd', bars);
  const f = naiveEma(close, 12), s = naiveEma(close, 26);
  assert.ok(near(m.macd[999], f[999] - s[999]));
  assert.ok(near(m.hist[999], m.macd[999] - m.signal[999]));
});

test('Bollinger bands use population standard deviation', () => {
  const r = I.compute('bb', bars, { length: 20, mult: 2 });
  const w = close.slice(980, 1000), mean = w.reduce((a, b) => a + b) / 20;
  const sd = Math.sqrt(w.reduce((a, v) => a + (v - mean) ** 2, 0) / 20);
  assert.ok(near(r.basis[999], mean));
  assert.ok(near(r.upper[999], mean + 2 * sd, 1e-5));
});

test('every built-in indicator runs on real data and returns full-length series', () => {
  for (const def of I.INDICATORS) {
    const out = I.compute(def.id, bars);
    for (const o of def.outputs) {
      assert.ok(Array.isArray(out[o.key]), `${def.id}.${o.key} missing`);
      assert.ok(out[o.key].length >= bars.length, `${def.id}.${o.key} too short`);
      const last = out[o.key].slice(0, bars.length).filter((v) => Number.isFinite(v));
      assert.ok(last.length > 0, `${def.id}.${o.key} has no values`);
    }
  }
  assert.ok(I.INDICATORS.length >= 50, `only ${I.INDICATORS.length} indicators`);
});

test('supertrend flips direction and stays on the right side of price', () => {
  const r = I.compute('supertrend', bars);
  const flips = r.direction.filter((d, i) => i && d !== r.direction[i - 1] && Number.isFinite(r.direction[i - 1])).length;
  assert.ok(flips > 3);
  bars.forEach((b, i) => { if (Number.isFinite(r.up[i])) assert.ok(r.up[i] <= b.high * 1.0001); });
});

test('custom indicators can be registered and computed', () => {
  I.registerIndicator({ id: 'custom:test', name: 'Test', calc: (b, p, ta) => ({ value: ta.sma(ta.source(b), 3) }) });
  const v = I.compute('custom:test', bars).value;
  assert.ok(near(v[2], (close[0] + close[1] + close[2]) / 3));
});

// ---------- custom indicator format (docs/custom-indicators.md) ----------
test('the template and the bundled example follow the custom indicator format', async () => {
  const tpl = (await import('../docs/indicator-template.js')).default;
  assert.deepEqual(I.indicatorProblems(tpl), []);
  const ex = (await import('../custom/ema-ribbon-squeeze.js')).default;
  assert.deepEqual(I.indicatorProblems(ex), []);
});

test('the trend signals example: B/S on EMA crosses, white when the bar is an impulse, L at fair value gaps', async () => {
  const ex = (await import('../custom/trend-signals.js')).default;
  assert.deepEqual(I.indicatorProblems(ex), []);
  const ta = { ...I.ta };
  const mk = (closes, gapAt) => closes.map((c, i) => ({ time: 1e9 + i * 60, open: c, high: c + 1, low: c - 1, close: c, volume: 1 }));
  // flat, then a sharp rise: one buy cross, on a wide bar
  const closes = [...Array(30).fill(100), 100, 130, 131, 132, 133];
  const b = mk(closes);
  b[31] = { ...b[31], open: 100, low: 99, high: 131 };
  const out = ex.calc(b, { fast: 3, slow: 8, impulse: 1.5, gap: 0 }, ta);
  const buys = out.markers.filter((m) => m.text === 'B');
  assert.equal(buys.length, 1);
  assert.equal(buys[0].color, '#ffffff', 'a cross on a bar 1.5x ATR wide is white');
  assert.equal(out.markers.filter((m) => m.text === 'S').length, 0);
  // bar 31 low 99 vs bar 29 high 101: no gap; bar 32 low 130 > bar 30 high 101: a gap up, purple L below
  const ls = out.markers.filter((m) => m.text === 'L');
  assert.ok(ls.some((m) => m.time === b[32].time && m.position === 'belowBar' && m.color === '#ab47bc'));
  for (let i = 1; i < out.markers.length; i++) assert.ok(out.markers[i].time >= out.markers[i - 1].time, 'markers sorted by time');
});

test('the alert example indicator follows the format and an alert on its output fires on its signal bars', async () => {
  const { conditionFn } = await import('../public/lib/backtest.js');
  const ex = (await import('../docs/alert-example.js')).default;
  assert.deepEqual(I.indicatorProblems(ex), []);
  I.registerIndicator({ ...ex, id: 'custom:alert-example' });
  const out = I.compute('custom:alert-example', bars);
  const fired = conditionFn(bars, { sig: { id: 'custom:alert-example', params: {} } })({ left: 'sig.buy', op: '>', right: 0 });
  const signalBars = out.buy.flatMap((v, i) => (v === 1 ? [i] : []));
  assert.ok(signalBars.length > 0, 'the fixture has at least one buy signal');
  assert.deepEqual(bars.flatMap((_, i) => (fired(i) ? [i] : [])), signalBars);
});

test('a malformed custom indicator is refused, with each problem named', () => {
  const good = {
    name: 'Ok',
    inputs: [{ key: 'length', type: 'int', default: 14 }],
    outputs: [{ key: 'value', kind: 'line', color: '#2962ff' }],
    calc: (bars, p, ta) => ({ value: ta.sma(ta.source(bars), p.length) }),
  };
  assert.deepEqual(I.indicatorProblems(good), []);
  const cases = [
    [{ ...good, calc: undefined }, /needs a `calc\(bars, p, ta\)` function/],
    [{ ...good, name: '' }, /needs a `name`/],
    [{ ...good, inputs: [{ key: 'length', type: 'int', default: 2.5 }] }, /input "length": an int input needs a whole-number default/],
    [{ ...good, inputs: [{ key: 'ma', type: 'select', options: ['SMA'], default: 'EMA' }] }, /input "ma": its default must be one of its options/],
    [{ ...good, inputs: [{ key: 'src', type: 'source', default: 'close' }] }, /a source input's key must be "source"/],
    [{ ...good, inputs: [{ key: 'on', type: 'bool', default: true }] }, /`type` must be one of int, float, select, source, time/],
    [{ ...good, outputs: [{ key: 'value', kind: 'area' }] }, /`kind` must be "line" or "histogram"/],
    [{ ...good, outputs: [{ key: 'a' }, { key: 'a' }], calc: (b) => ({ a: b.map(() => 1) }) }, /output "a": the key is used twice/],
    [{ ...good, calc: (bars) => ({ value: bars.slice(1).map((b) => b.close) }) }, /output "value": calc\(\) returned 299 values, but there are 300 bars/],
    [{ ...good, calc: () => ({}) }, /output "value": calc\(\) returned no list for it/],
    [{ ...good, calc: () => { throw new Error('boom'); } }, /calc\(\) stopped with an error on test bars: boom/],
    [{ ...good, calc: (bars) => ({ value: bars.map((b) => b.close), markers: [{ time: bars[0].time, position: 'top', shape: 'arrowUp' }] }) }, /markers: each needs/],
    [{ ...good, levels: ['70'] }, /`levels` must be a list of numbers/],
    [{ ...good, calc: (bars) => ({ value: bars.map((b) => b.close), barColors: bars.slice(1).map(() => '#fff') }) }, /barColors: return one colour per bar/],
  ];
  for (const [def, re] of cases) assert.match(I.indicatorProblems(def).join('\n'), re);
  assert.throws(
    () => I.registerIndicator({ ...good, id: 'custom:test-broken', calc: () => ({}) }),
    /doesn't follow the format \(docs\/custom-indicators\.md\):\n- output "value"/,
  );
  assert.equal(I.BY_ID['custom:test-broken'], undefined, 'a refused indicator is not registered');
  assert.equal(I.registerIndicator({ ...good, id: 'custom:test-ok' }).id, 'custom:test-ok');
});

test('RSI Candle Colours: each candle takes the colour of the RSI zone it closed in', () => {
  const { barColors } = I.compute('rsibars', bars);
  const rsi = I.compute('rsi', bars, { maLength: 0 }).value;
  const zones = ['#1565c0', '#26c6da', '#ef9a9a', '#a5d6a7', '#ff9800', '#d500f9'];
  assert.equal(barColors.length, bars.length);
  assert.equal(barColors[0], null);
  rsi.forEach((v, i) => {
    if (!Number.isFinite(v)) return assert.equal(barColors[i], null);
    const z = v < 20 ? 0 : v < 30 ? 1 : v < 50 ? 2 : v < 70 ? 3 : v < 80 ? 4 : 5;
    assert.equal(barColors[i], zones[z], `bar ${i} rsi ${v}`);
  });
  assert.ok(new Set(barColors.filter(Boolean)).size >= 4, 'fixture should cross several zones');
  // custom indicators can colour candles the same way
  const ok = { name: 'Up red', outputs: [{ key: 'value' }], calc: (b) => ({ value: b.map((x) => x.close), barColors: b.map((x) => (x.close > x.open ? '#f00' : null)) }) };
  assert.deepEqual(I.indicatorProblems(ok), []);
});

test('Bollinger Bands and Ichimoku shade between their lines, cloud green or red by which span is on top', async () => {
  const { fillPolygons } = await import('../public/lib/band-fill.js');
  for (const id of ['bb', 'ichimoku']) {
    const def = I.BY_ID[id];
    assert.ok(def.fill, `${id} has a fill`);
    const keys = def.outputs.map((o) => o.key);
    assert.ok(keys.includes(def.fill.a) && keys.includes(def.fill.b), `${id} fill names its own lines`);
  }
  const N = NaN;
  // a gap splits the shape; a crossing splits it again at the crossing point with the other colour
  const shapes = fillPolygons([N, 3, 3, 1, 1, N, 5, 5], [N, 1, 1, 3, 3, N, 4, 4], 'up', 'down');
  assert.deepEqual(shapes.map((s) => s.color), ['up', 'down', 'up']);
  assert.deepEqual(shapes[0].top.at(-1), [2.5, 2]);
  assert.deepEqual(shapes[1].top[0], [2.5, 2]);
  assert.equal(shapes[2].top.length, 2);
  // real data: the Ichimoku cloud on BTC produces shapes of both colours
  const res = I.BY_ID.ichimoku.calc(bars, { conversion: 9, base: 26, spanB: 52, displacement: 26 });
  const cloud = fillPolygons(res.spanA, res.spanB, 'g', 'r');
  assert.ok(cloud.some((s) => s.color === 'g') && cloud.some((s) => s.color === 'r'));
});
