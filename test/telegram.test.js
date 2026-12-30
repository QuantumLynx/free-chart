import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

process.env.QT_OFFLINE = '1';
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qt-telegram-'));
process.env.QT_DATA_DIR = dir;

const TOKEN = '123456789:TEST_token_abcdefghijklmnopqrstuvwxyz';
const TOKEN2 = '987654321:TEST_replacement_abcdefghijklmnop';
const realFetch = globalThis.fetch;
let server, base, alerts;
let sent = [], hooks = [], mode = 'ok', release = null;
const responses = [];
const consoleOutput = [];
const originalConsole = {};

const json = (status, body) => new Response(JSON.stringify(body), {
  status,
  headers: { 'Content-Type': 'application/json' },
});

globalThis.fetch = async (input, init = {}) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url.startsWith('https://api.telegram.org/')) {
    sent.push({ url, init, body: JSON.parse(init.body) });
    if (mode === 'hold') await new Promise((r) => { release = r; });
    if (mode === 'unauthorized') return json(401, { ok: false, error_code: 401, description: `Unauthorized ${TOKEN}` });
    if (mode === 'forbidden') return json(403, { ok: false, error_code: 403, description: 'Forbidden' });
    if (mode === 'network') throw new Error(`fetch failed ${url}`);
    if (mode === 'invalid') return new Response('not json', { status: 200 });
    if (mode === 'false') return json(200, { ok: false, error_code: 400 });
    if (mode === 'limit') {
      mode = 'ok';
      return json(429, { ok: false, error_code: 429, parameters: { retry_after: 0.01 } });
    }
    if (mode === 'limit-long') return json(429, { ok: false, error_code: 429, parameters: { retry_after: 120 } });
    return json(200, { ok: true, result: { message_id: sent.length } });
  }
  if (url === 'https://8.8.8.8/hook') {
    hooks.push(JSON.parse(init.body));
    return json(200, { ok: true });
  }
  if (url.startsWith('http://127.0.0.1:')) return realFetch(input, init);
  throw new Error('Unexpected network request in offline test');
};

before(async () => {
  const s = await import('../server.js');
  alerts = await import('../lib/alerts.js');
  const started = await s.start(43000 + Math.floor(Math.random() * 1000));
  server = started.server;
  base = `http://127.0.0.1:${started.port}`;
  for (const k of ['log', 'info', 'warn', 'error', 'debug']) {
    originalConsole[k] = console[k];
    console[k] = (...args) => {
      consoleOutput.push(args.map(String).join(' '));
      originalConsole[k](...args);
    };
  }
});

after(async () => {
  for (const [k, fn] of Object.entries(originalConsole)) console[k] = fn;
  globalThis.fetch = realFetch;
  if (server) {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

async function call(method, p, body, headers = { 'x-qt': '1', 'Content-Type': 'application/json' }) {
  const r = await realFetch(`${base}${p}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  responses.push(text);
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data };
}

const settle = async () => {
  for (let i = 0; i < 200; i++) {
    if (!alerts.history().some((e) => e.telegram === 'pending')) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.fail('Telegram delivery did not finish');
};

beforeEach(async () => {
  if (release) { release(); release = null; }
  await settle();
  for (const a of alerts.list()) alerts.remove(a.id);
  alerts.clearHistory();
  await call('DELETE', '/api/telegram');
  sent = []; hooks = []; mode = 'ok';
});

const configure = (extra = {}) => call('PUT', '/api/telegram', {
  enabled: true, channel: '@free_chart_alerts', botToken: TOKEN, ...extra,
});

async function trigger(extra = {}) {
  const a = await call('POST', '/api/alerts', {
    symbol: 'BINANCE:BTCUSDT', tf: '1D', left: 'close', op: '>', right: 1,
    message: 'BTC <breakout> & more', ...extra,
  });
  assert.equal(a.status, 200);
  await call('POST', '/api/alerts/check', {});
  return a.data;
}

test('Telegram is off by default and existing alerts still fire', async () => {
  assert.deepEqual((await call('GET', '/api/telegram')).data, { enabled: false, channel: '', hasToken: false });
  const a = await trigger();
  const e = alerts.history().find((x) => x.alertId === a.id);
  assert.equal(e.status, 'triggered');
  assert.equal(e.telegram, undefined);
  assert.equal(sent.length, 0);
});

test('settings keep the token on the server and preserve it when left blank', async () => {
  const r = await configure({ channel: 'https://t.me/free_chart_alerts' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data, { enabled: true, channel: '@free_chart_alerts', hasToken: true });
  const file = path.join(dir, 'telegram.json');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).botToken, TOKEN);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);

  const updated = await call('PUT', '/api/telegram', { enabled: true, channel: '-1001234567890', botToken: '' });
  assert.deepEqual(updated.data, { enabled: true, channel: '-1001234567890', hasToken: true });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).botToken, TOKEN);

  await configure({ botToken: TOKEN2 });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).botToken, TOKEN2);

  for (const p of ['/api/telegram', '/api/state', '/api/health', '/api/alerts', '/api/alerts/log']) {
    await call('GET', p);
  }
  assert.equal((await call('GET', '/data/telegram.json')).status, 404);
  assert.equal((await call('GET', '/telegram.json')).status, 404);

  assert.deepEqual((await call('DELETE', '/api/telegram')).data, { enabled: false, channel: '', hasToken: false });
  assert.equal(fs.existsSync(file), false);
});

test('invalid settings and cross-site writes are rejected', async () => {
  const cases = [
    { enabled: true, channel: '@free_chart_alerts' },
    { enabled: true, channel: '', botToken: TOKEN },
    { enabled: 'yes', channel: '@free_chart_alerts', botToken: TOKEN },
    { enabled: true, channel: '@free_chart_alerts', botToken: `${TOKEN}/../x` },
    { enabled: true, channel: '@free_chart_alerts', botToken: 42 },
    { enabled: true, channel: TOKEN, botToken: TOKEN },
    { enabled: true, channel: 'https://example.com/channel', botToken: TOKEN },
  ];
  for (const c of cases) assert.equal((await call('PUT', '/api/telegram', c)).status, 400);
  assert.equal((await call('PUT', '/api/telegram', { enabled: false }, { 'Content-Type': 'application/json' })).status, 403);
  assert.equal((await call('POST', '/api/telegram/test', {}, { 'x-qt': '1', Origin: 'https://example.com' })).status, 403);
  assert.equal((await call('POST', '/api/telegram/test', {})).status, 400);
  assert.equal(sent.length, 0);
});

test('test messages work before enabling and do not save unsaved settings', async () => {
  const r = await call('POST', '/api/telegram/test', { channel: '-1001234567890', botToken: TOKEN });
  assert.equal(r.status, 200);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].url, `https://api.telegram.org/bot${TOKEN}/sendMessage`);
  assert.equal(sent[0].init.method, 'POST');
  assert.equal(sent[0].init.redirect, 'error');
  assert.equal(sent[0].body.chat_id, '-1001234567890');
  assert.match(sent[0].body.text, /test message/i);
  assert.equal((await call('GET', '/api/telegram')).data.hasToken, false);

  await configure({ enabled: false });
  assert.equal((await call('POST', '/api/telegram/test', {})).status, 200);
  assert.equal(sent.length, 2);
  await trigger();
  assert.equal(sent.length, 2, 'disabled Telegram sends no alert');
});

test('triggered alerts go to Telegram once, alongside existing webhooks', async () => {
  await configure();
  const fired = [];
  const off = alerts.onFire((e) => fired.push(e.id));
  try {
    const a = await trigger({ webhook: 'https://8.8.8.8/hook' });
    await call('POST', '/api/alerts/check', {});
    await settle();
    assert.equal(sent.length, 1);
    assert.equal(hooks.length, 1);
    assert.equal(hooks[0].event.telegram, undefined);
    assert.equal(fired.length, 1);
    assert.equal(sent[0].body.chat_id, '@free_chart_alerts');
    assert.match(sent[0].body.text, /BINANCE:BTCUSDT/);
    assert.match(sent[0].body.text, /BTC <breakout> & more/);
    assert.equal(sent[0].body.parse_mode, undefined);
    const e = alerts.history().find((x) => x.alertId === a.id);
    assert.equal(e.telegram, 'sent');
    assert.equal(e.webhook, 'sent');
    assert.equal(alerts.list().find((x) => x.id === a.id).active, false);
  } finally {
    off();
  }
});

test('watchlist alerts send one message per symbol; unmet and expired alerts send none', async () => {
  await configure({ channel: '-1001234567890' });
  await call('PUT', '/api/state', { watchlists: { Crypto: ['BINANCE:BTCUSDT', 'BINANCE:ETHUSDT'] } });
  await trigger({ right: 1e12 });
  await trigger({ expiresAt: '2000-01-01T00:00:00Z' });
  await settle();
  assert.equal(sent.length, 0);

  await trigger({ watchlist: 'Crypto', message: '' });
  await settle();
  assert.equal(sent.length, 2);
  assert.ok(sent.every((s) => s.body.chat_id === '-1001234567890'));
  assert.deepEqual(sent.map((s) => s.body.text.includes('BINANCE:ETHUSDT') ? 'ETH' : 'BTC').sort(), ['BTC', 'ETH']);
});

test('Telegram failures are reported safely and do not stop alerts', async () => {
  await configure();
  for (const [m, pattern] of [
    ['unauthorized', /rejected the bot token/],
    ['forbidden', /denied access/],
    ['network', /Could not connect/],
    ['invalid', /unexpected response/],
    ['false', /rejected the message/],
    ['limit-long', /rate limit/],
  ]) {
    mode = m;
    const t = await call('POST', '/api/telegram/test', {});
    assert.equal(t.status, 502);
    assert.match(t.data.error, pattern);
    const a = await trigger();
    await settle();
    const e = alerts.history().find((x) => x.alertId === a.id);
    assert.equal(e.status, 'triggered');
    assert.match(e.telegram, /^failed: /);
    assert.match(e.telegram, pattern);
  }
  await call('GET', '/api/alerts/log');
});

test('a slow Telegram request does not delay the alert, and rate limits are retried', async () => {
  await configure();
  mode = 'hold';
  const fired = [];
  const off = alerts.onFire((e) => fired.push(e));
  const a = await trigger();
  off();
  assert.equal(fired.length, 1);
  assert.equal(alerts.history().find((e) => e.alertId === a.id).telegram, 'pending');
  mode = 'ok';
  while (!release) await new Promise((r) => setTimeout(r, 5));
  release(); release = null;
  await settle();

  sent = [];
  mode = 'limit';
  const b = await trigger();
  await settle();
  assert.equal(sent.length, 2);
  assert.equal(alerts.history().find((e) => e.alertId === b.id).telegram, 'sent');
});

test('long alert messages are shortened to the Telegram limit', async () => {
  await configure();
  await trigger({ message: 'x'.repeat(5000) });
  await settle();
  assert.equal(sent[0].body.text.length, 4096);
});

test('queued notifications are cancelled when Telegram is disabled', async () => {
  await configure();
  mode = 'hold';
  await trigger();
  const b = await trigger();
  await call('PUT', '/api/telegram', { enabled: false, channel: '@free_chart_alerts' });
  mode = 'ok';
  while (!release) await new Promise((r) => setTimeout(r, 5));
  release(); release = null;
  await settle();
  assert.equal(sent.length, 1);
  assert.equal(alerts.history().find((e) => e.alertId === b.id).telegram, 'cancelled');
});

test('tokens never appear in API responses, alert history, or console output', () => {
  const all = [
    ...responses,
    ...consoleOutput,
    fs.readFileSync(path.join(dir, 'alert-log.json'), 'utf8'),
  ].join('\n');
  assert.equal(all.includes(TOKEN), false);
  assert.equal(all.includes(TOKEN2), false);
  const ignore = fs.readFileSync(new URL('../.gitignore', import.meta.url), 'utf8');
  assert.match(ignore, /^data\/$/m);
});
