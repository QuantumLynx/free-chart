// Market data from free, keyless public sources, each with fallbacks. Keys you add yourself
// (data/feeds.json, see lib/feeds.js) go in front of them.
//
//   Crypto  BINANCE:BTCUSDT   Binance -> Binance market-data mirror -> Binance.US -> Coinbase -> Kraken
//   Perps   BINANCE:BTCUSDT.P Binance USD-M futures -> Bybit linear perpetuals
//           BYBIT:BTCUSDT.P   Bybit linear perpetuals only
//           BLOFIN:BTCUSDT.P  BloFin perpetuals only
//   Stocks  US:AAPL           Your Alpaca / Polygon key -> Yahoo (when it isn't rate limiting you) -> Nasdaq
//   Forex   FX:EURUSD         Your OANDA key -> Yahoo -> Kraken
//   OANDA   OANDA:XAU_USD     Your OANDA key only (any instrument your account lists)
//   Futures CME:NQ1!          Your Polygon key (data/feeds.json) -> Yahoo, about 10 minutes delayed
//   Global  YAHOO:^FTSE       Yahoo only (indices, futures, non-US stocks)
//   Deriv   DERIV:R_75        Deriv's public feed (synthetic indices, its forex, metals and OTC indices)
//   Moscow  MOEX:SBER         Moscow Exchange's public ISS feed (shares and its indices), 15 minutes delayed
//
// Symbols are "EXCHANGE:TICKER" strings, like TradingView's. resolve() turns what a person types
// ("btc", "aapl", "eurusd", "VOD.L") into one.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import {
  parseTf,
  resample,
  nativeBase,
  isIntraday,
  MAX_BARS,
} from "../public/lib/series.js";
import * as feeds from "./feeds.js";
import { feedRouter } from "./feeds/router.js";
import * as imports from "./imports.js";
import { read as readStore } from "./store.js";

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
// Yahoo answers 429 to any full browser User-Agent (seen 15 Oct 2026) but 200 to a bare one.
const YAHOO = { "User-Agent": "Mozilla/5.0" };
const TIMEOUT_MS = Number(process.env.QT_TIMEOUT_MS) || 10000;
const FIAT = ["USD", "EUR", "GBP", "JPY", "CHF", "CAD", "AUD", "NZD",
  // Charted from Yahoo (USDRUB=X); Kraken doesn't list them.
  "RUB", "CNY", "TRY", "INR", "MXN", "ZAR", "SEK", "NOK", "PLN", "SGD", "HKD"];
// TradingView names Yahoo charts under another symbol.
const YAHOO_ALIASES = { DXY: "DX-Y.NYB", "TVC:DXY": "DX-Y.NYB" };
const OFFLINE = process.env.QT_OFFLINE === "1";
// Spot metals, quoted like forex (XAUUSD). Yahoo's futures first; gold falls back to PAXG, a token
// backed one-to-one by gold, so the chart still loads when Yahoo is rate limiting.
const METALS = {
  XAUUSD: { name: "Gold / USD", word: "GOLD", yahoo: "GC=F", token: "PAXG" },
  XAGUSD: { name: "Silver / USD", word: "SILVER", yahoo: "SI=F" },
};
// CME equity index futures as continuous front-month charts, TradingView-style (NQ1!). The public
// chart is Yahoo's, about 10 minutes behind; your own Polygon key (data/feeds.json) charts the live contract.
export const FUTURES = {
  NQ: { name: "E-mini Nasdaq-100 futures", yahoo: "NQ=F" },
  MNQ: { name: "Micro E-mini Nasdaq-100 futures", yahoo: "MNQ=F" },
  ES: { name: "E-mini S&P 500 futures", yahoo: "ES=F" },
  MES: { name: "Micro E-mini S&P 500 futures", yahoo: "MES=F" },
};
const here = path.dirname(fileURLToPath(import.meta.url));

// ---------- plumbing ----------
export const health = {};
function mark(name, ok, err) {
  health[name] = {
    ok,
    at: new Date().toISOString(),
    ...(err ? { error: String(err.message || err).slice(0, 200) } : {}),
  };
}

// A host that timed out or couldn't be reached is skipped for a minute, so a firewall that
// silently drops one provider costs one timeout, not one per chart, before the fallback runs.
const hostDownUntil = new Map();
const upstreamError = (message, status) =>
  Object.assign(new Error(message), { status, upstream: true });

async function getJson(url, headers = {}) {
  const host = new URL(url).host;
  if ((hostDownUntil.get(host) || 0) > Date.now())
    throw upstreamError(
      `${host} isn't reachable from here (trying again in a minute)`,
    );
  let res;
  try {
    res = await fetchJson(url, headers);
  } catch (e) {
    hostDownUntil.set(host, Date.now() + 60e3);
    const why =
      e.name === "TimeoutError" ? "timed out" : e.cause?.code || e.message;
    throw upstreamError(`${host} couldn't be reached (${why})`);
  }
  hostDownUntil.delete(host);
  if (!res.ok) {
    const e = upstreamError(`${host} returned HTTP ${res.status}`, res.status);
    throw e;
  }
  return res.json();
}

function fetchJson(url, headers) {
  return fetch(url, {
    headers: {
      "User-Agent": UA,
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "en-US,en;q=0.9",
      ...headers,
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

const cache = new Map();
const CACHE_MAX = 400;
// Cache with in-flight de-duplication, so ten charts asking for the same thing make one request.
// Bounded: the oldest entries go first, so a long session can't grow memory without limit.
function cached(key, ttlMs, fn) {
  const hit = cache.get(key);
  const now = Date.now();
  if (hit && (hit.pending || now - hit.at < ttlMs)) return hit.promise;
  if (cache.size >= CACHE_MAX)
    for (const [k, v] of cache) {
      if (cache.size < CACHE_MAX * 0.9) break;
      if (!v.pending) cache.delete(k);
    }
  const promise = fn().then(
    (v) => {
      cache.set(key, { at: Date.now(), promise: Promise.resolve(v) });
      return v;
    },
    (e) => {
      cache.delete(key);
      throw e;
    },
  );
  cache.set(key, { at: now, pending: true, promise });
  return promise;
}

export const ttlFor = (tf) => {
  const s = parseTf(tf).seconds;
  return s < 60 ? 1500 : s < 3600 ? 4000 : 15000;
};

const MAJOR_CRYPTO = [
  "BTC",
  "ETH",
  "SOL",
  "XRP",
  "BNB",
  "DOGE",
  "ADA",
  "AVAX",
  "LINK",
  "DOT",
  "LTC",
  "BCH",
  "TRX",
  "XLM",
  "ATOM",
  "UNI",
  "NEAR",
  "APT",
  "ARB",
  "OP",
  "SUI",
  "PEPE",
  "SHIB",
  "AAVE",
  "ETC",
  "FIL",
  "HBAR",
  "ICP",
  "INJ",
  "TON",
  "XMR",
  "ZEC",
  "HYPE",
];
const badInput = (message) =>
  Object.assign(new Error(message), { status: 400 });

// ---------- symbol resolution ----------
let binanceSymbols = null; // Map ticker -> { base, quote }
export async function binanceSymbolMap() {
  if (OFFLINE)
    return new Map([
      ["BTCUSDT", { base: "BTC", quote: "USDT" }],
      ["ETHUSDT", { base: "ETH", quote: "USDT" }],
    ]);
  return cached("binance:symbols", 6 * 3600e3, async () => {
    const info = await binanceGet("/api/v3/exchangeInfo");
    binanceSymbols = new Map(
      info.symbols
        .filter((s) => s.status === "TRADING")
        .map((s) => [s.symbol, { base: s.baseAsset, quote: s.quoteAsset }]),
    );
    return binanceSymbols;
  }).catch(() => binanceSymbols || new Map());
}

let usTickers = null;
async function usTickerSet() {
  if (usTickers) return usTickers;
  try {
    const rows = await nasdaqScreener("stocks");
    usTickers = new Set(rows.map((r) => r.ticker));
  } catch {
    usTickers = new Set();
  }
  return usTickers;
}

// Spreads and ratios, like TradingView's BTCUSDT/ETHUSDT or AAPL - MSFT: one operator between two
// symbols (or a symbol and a number). Canonical id: "SPREAD:<id> <op> <id>", spaces around op.
const OP_SPLIT = [/^(.+?)\s*([/*])\s*(.+)$/, /^(.+?)\s+([+-])\s+(.+)$/];
const isNumStr = (x) => /^-?\d+(\.\d+)?$/.test(String(x).trim());
export function parseSpread(raw) {
  const s = String(raw || "")
    .trim()
    .toUpperCase();
  if (s.startsWith("SPREAD:")) {
    const m = /^SPREAD:(.+?) ([/*+-]) (.+)$/.exec(s);
    return m ? { a: m[1], op: m[2], b: m[3] } : null;
  }
  const fx = /^([A-Z]{3})\/([A-Z]{3})$/.exec(s);
  if (fx && FIAT.includes(fx[1]) && FIAT.includes(fx[2])) return null; // EUR/USD is a pair, not a ratio
  // SOL/USDT, BTC/USD: a quote currency on the right means a trading pair, not a ratio.
  if (/^[A-Z0-9]{2,12}\/(USDT|USDC|FDUSD|BUSD|USD)$/.test(s)) return null;
  for (const re of OP_SPLIT) {
    const m = re.exec(s);
    if (m && m[1].trim() && m[3].trim())
      return { a: m[1].trim(), op: m[2], b: m[3].trim() };
  }
  return null;
}

export async function resolve(raw) {
  let sp = parseSpread(raw);
  // ETH/BTC is Binance's ETHBTC pair when Binance lists it; otherwise it's a ratio.
  if (
    sp &&
    sp.op === "/" &&
    /^[A-Z0-9]{2,12}$/.test(sp.a) &&
    /^[A-Z0-9]{2,6}$/.test(sp.b) &&
    (await binanceSymbolMap()).has(sp.a + sp.b)
  )
    sp = null;
  if (sp) {
    if ([sp.a, sp.b].some((x) => parseSpread(x)))
      throw badInput("Use one operator per spread, like BTCUSDT/ETHUSDT");
    if (isNumStr(sp.a) && isNumStr(sp.b))
      throw badInput("A spread needs at least one symbol");
    const side = async (x) =>
      isNumStr(x) ? String(Number(x)) : (await resolve(x)).id;
    const [a, b] = await Promise.all([side(sp.a), side(sp.b)]);
    const id = `SPREAD:${a} ${sp.op} ${b}`;
    return { id, exchange: "SPREAD", ticker: `${a} ${sp.op} ${b}` };
  }
  const input = String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/\s+/g, "");
  if (!input) throw badInput("Empty symbol");
  // NQ1!, CME_MINI:NQ1!, MNQ: futures. A bare root that is also a US stock ticker (ES) stays the stock.
  const fut = /^(CME(?:_MINI)?:)?([A-Z]{2,3})(1!)?$/.exec(input);
  if (fut && FUTURES[fut[2]] && (fut[1] || fut[3] || !(await usTickerSet()).has(fut[2])))
    return { id: `CME:${fut[2]}1!`, exchange: "CME", ticker: `${fut[2]}1!` };
  // BTCUSDT.P, BTC.P, BTCPERP, BINANCE:ETHUSDT.P: crypto perpetual futures, TradingView's ".P".
  // BYBIT: and BLOFIN: pick that exchange's own perpetual.
  const perp = /^(?:(BINANCE|BYBIT|BLOFIN):)?([A-Z0-9]{2,15}?)(USDT|USDC)?[-/]?(?:\.P|PERP)$/.exec(input);
  if (perp) {
    const exchange = perp[1] || "BINANCE";
    const t = `${perp[2]}${perp[3] || "USDT"}.P`;
    return { id: `${exchange}:${t}`, exchange, ticker: t };
  }
  // Tickers go into upstream URLs, so only the characters real tickers use are allowed. "&" is
  // allowed only on Indian listings (M&M.NS), which go to Yahoo, and Yahoo URL-encodes the ticker.
  const indian = /\.(NS|BO)$/.test(input);
  if (input.includes("..") || (input.includes(":") && input.includes("/")))
    throw badInput(`"${String(raw).slice(0, 40)}" isn't a symbol`);
  if (
    !/^([A-Z0-9_]{1,20}:)?[A-Z0-9][A-Z0-9.\-_^=/]{0,29}$/.test(
      input.replace(/(^|:)\^/, "$1A").replace(/&/g, indian ? "A" : "&"),
    )
  )
    throw badInput(`"${String(raw).slice(0, 40)}" isn't a symbol`);
  if (YAHOO_ALIASES[input]) {
    const ticker = YAHOO_ALIASES[input];
    return { id: `YAHOO:${ticker}`, exchange: "YAHOO", ticker };
  }
  if (DERIV_BARE.test(input))
    return { id: `DERIV:${input}`, exchange: "DERIV", ticker: input };
  // SBER.ME, Yahoo's old Moscow suffix: Yahoo dropped those listings, so they go to MOEX.
  const me = /^([A-Z0-9]{1,12})\.ME$/.exec(input);
  if (me) return { id: `MOEX:${me[1]}`, exchange: "MOEX", ticker: me[1] };
  if (input.includes(":")) {
    const [exchange, ticker] = input.split(":");
    return { id: `${exchange}:${ticker}`, exchange, ticker };
  }
  const fx = input.replace("/", "");
  if (
    /^[A-Z]{6}$/.test(fx) &&
    FIAT.includes(fx.slice(0, 3)) &&
    FIAT.includes(fx.slice(3))
  )
    return { id: `FX:${fx}`, exchange: "FX", ticker: fx };
  if (METALS[fx]) return { id: `FX:${fx}`, exchange: "FX", ticker: fx };
  if (/[=^.]/.test(input))
    return { id: `YAHOO:${input}`, exchange: "YAHOO", ticker: input };
  const bin = await binanceSymbolMap();
  if (!bin.size) {
    // Binance unreachable (blocked country, firewall): recognise crypto without its symbol list,
    // so the Coinbase and Kraken fallbacks still get the request.
    const pair = /^([A-Z0-9]{2,12})[-/]?(USDT|USDC|FDUSD)$/.exec(input);
    if (pair)
      return {
        id: `BINANCE:${pair[1]}${pair[2]}`,
        exchange: "BINANCE",
        ticker: `${pair[1]}${pair[2]}`,
      };
    const base = input.replace(/[-/]?USD$/, "");
    if (MAJOR_CRYPTO.includes(base))
      return {
        id: `BINANCE:${base}USDT`,
        exchange: "BINANCE",
        ticker: `${base}USDT`,
      };
  }
  const slashPair = /^([A-Z0-9]{2,12})\/([A-Z0-9]{2,6})$/.exec(input);
  if (slashPair && bin.has(slashPair[1] + slashPair[2]))
    return {
      id: `BINANCE:${slashPair[1]}${slashPair[2]}`,
      exchange: "BINANCE",
      ticker: `${slashPair[1]}${slashPair[2]}`,
    };
  if (bin.has(input))
    return { id: `BINANCE:${input}`, exchange: "BINANCE", ticker: input };
  const crypto = input.replace(/[-/]/g, "");
  if (bin.has(`${crypto}USDT`) && !(await usTickerSet()).has(input))
    return {
      id: `BINANCE:${crypto}USDT`,
      exchange: "BINANCE",
      ticker: `${crypto}USDT`,
    };
  if (/^[A-Z]{2,10}-USD$/.test(input))
    return { id: `COINBASE:${input}`, exchange: "COINBASE", ticker: input };
  // Coins Binance doesn't list (SHX, VERONA): Kraken's or Coinbase's USD pair, unless it's a US stock.
  const coinBase = crypto.replace(/USD$/, "");
  if (/^[A-Z0-9]{2,12}$/.test(coinBase) && !(await usTickerSet()).has(input)) {
    const kr = await krakenPairs();
    if (kr.has(`${coinBase}USD`)) {
      const t = kr.get(`${coinBase}USD`);
      return { id: `KRAKEN:${t}`, exchange: "KRAKEN", ticker: t };
    }
    if ((await coinbaseProducts()).has(`${coinBase}-USD`))
      return { id: `COINBASE:${coinBase}-USD`, exchange: "COINBASE", ticker: `${coinBase}-USD` };
  }
  return { id: `US:${input}`, exchange: "US", ticker: input };
}

export const CRYPTO_EXCHANGES = ["BINANCE", "COINBASE", "KRAKEN", "BYBIT", "BLOFIN"];

export function kindOf(id) {
  const ex = id.split(":")[0];
  return CRYPTO_EXCHANGES.includes(ex)
    ? "crypto"
    : ex === "FX"
      ? "fx"
      : ex === "US"
        ? "stock"
        : "global";
}

// ---------- Binance ----------
const BINANCE_HOSTS = [
  "https://api.binance.com",
  "https://data-api.binance.vision",
  "https://api.binance.us",
];
let binanceHostIdx = 0;
let binanceKnownGood = false;
async function binanceGet(p) {
  const order = BINANCE_HOSTS.map(
    (_, k) => (binanceHostIdx + k) % BINANCE_HOSTS.length,
  );
  // Until a host has answered, ask all of them at once but still prefer them in order
  // (binance.us is a separate exchange with its own prices, so it is the last resort).
  // A firewall that silently drops Binance then costs one timeout, not three.
  const early = binanceKnownGood
    ? null
    : order.map((idx) => getJson(BINANCE_HOSTS[idx] + p));
  early?.forEach((pr) => pr.catch(() => {}));
  let lastErr;
  for (let k = 0; k < order.length; k++) {
    const idx = order[k];
    try {
      const out = await (early ? early[k] : getJson(BINANCE_HOSTS[idx] + p));
      binanceHostIdx = idx;
      binanceKnownGood = true;
      mark("binance", true);
      return out;
    } catch (e) {
      lastErr = e;
      // 451/403 = blocked in your country; 400 = bad symbol (don't hop hosts for that).
      if (e.status === 400) throw e;
    }
  }
  binanceKnownGood = false;
  mark("binance", false, lastErr);
  throw lastErr;
}

const BINANCE_NATIVE = [
  "1s",
  "1m",
  "3m",
  "5m",
  "15m",
  "30m",
  "1h",
  "2h",
  "4h",
  "6h",
  "8h",
  "12h",
  "1D",
  "3D",
  "1W",
  "1M",
];
const binanceInterval = (tf) =>
  ({ "1D": "1d", "3D": "3d", "1W": "1w" })[tf] || tf;

async function binanceCandles(ticker, tf, limit, futures = false) {
  const base = nativeBase(tf, futures ? BINANCE_NATIVE.slice(1) : BINANCE_NATIVE);
  if (!base) throw new Error(`Binance can't build a ${tf} chart`);
  const ratio = Math.max(
    1,
    Math.round(parseTf(tf).seconds / parseTf(base).seconds),
  );
  const want = Math.min(limit * ratio + ratio, MAX_BARS);
  let out = [],
    endTime = null;
  while (out.length < want) {
    const n = Math.min(1000, want - out.length);
    const q = `/klines?symbol=${encodeURIComponent(ticker)}&interval=${binanceInterval(base)}&limit=${n}${endTime ? `&endTime=${endTime}` : ""}`;
    const rows = await (futures ? binanceFuturesGet(`/fapi/v1${q}`) : binanceGet(`/api/v3${q}`));
    if (!rows.length) break;
    out = rows
      .map((k) => ({
        time: k[0] / 1000,
        open: +k[1],
        high: +k[2],
        low: +k[3],
        close: +k[4],
        volume: +k[5],
      }))
      .concat(out);
    endTime = rows[0][0] - 1;
    if (rows.length < n) break;
  }
  return base === tf ? out.slice(-limit) : resample(out, tf).slice(-limit);
}

// ---------- Crypto perpetual futures ----------
// Binance USD-M futures, then Bybit's linear perpetuals (Binance futures is blocked in some countries).
async function binanceFuturesGet(p) {
  try {
    const out = await getJson(`https://fapi.binance.com${p}`);
    mark("binance-futures", true);
    return out;
  } catch (e) {
    mark("binance-futures", false, e);
    throw e;
  }
}
export async function perpSymbols() {
  if (OFFLINE) return new Set(["BTCUSDT", "ETHUSDT"]);
  return cached("binance:perps", 6 * 3600e3, async () => {
    const info = await binanceFuturesGet("/fapi/v1/exchangeInfo");
    return new Set(
      info.symbols
        .filter((s) => s.contractType === "PERPETUAL" && s.status === "TRADING")
        .map((s) => s.symbol),
    );
  }).catch(() => new Set());
}
const BYBIT_NATIVE = { "1m": "1", "3m": "3", "5m": "5", "15m": "15", "30m": "30", "1h": "60", "2h": "120", "4h": "240", "6h": "360", "12h": "720", "1D": "D", "1W": "W" };
async function bybitCandles(ticker, tf, limit) {
  const base = nativeBase(tf, Object.keys(BYBIT_NATIVE));
  if (!base) throw new Error(`Bybit can't build a ${tf} chart`);
  const ratio = Math.max(1, Math.round(parseTf(tf).seconds / parseTf(base).seconds));
  const want = Math.min(limit * ratio + ratio, MAX_BARS);
  let out = [],
    end = null;
  while (out.length < want) {
    const n = Math.min(1000, want - out.length);
    const j = await getJson(
      `https://api.bybit.com/v5/market/kline?category=linear&symbol=${encodeURIComponent(ticker)}&interval=${BYBIT_NATIVE[base]}&limit=${n}${end ? `&end=${end}` : ""}`,
    );
    if (j.retCode) throw new Error(`Bybit: ${j.retMsg}`);
    const rows = j.result?.list || [];
    if (!rows.length) break;
    out = rows
      .map((k) => ({ time: +k[0] / 1000, open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[5] }))
      .reverse()
      .concat(out);
    end = +rows.at(-1)[0] - 1;
    if (rows.length < n) break;
  }
  out = dedupe(out);
  return base === tf ? out.slice(-limit) : resample(out, tf).slice(-limit);
}

// BloFin's public market data. Pairs are written BTC-USDT; volume is taken in coins, not contracts.
const BLOFIN_NATIVE = { "1m": "1m", "3m": "3m", "5m": "5m", "15m": "15m", "30m": "30m", "1h": "1H", "2h": "2H", "4h": "4H", "6h": "6H", "8h": "8H", "12h": "12H", "1D": "1D", "3D": "3D", "1W": "1W", "1M": "1M" };
const blofinInst = (pair) => pair.replace(/(USDT|USDC)$/, "-$1");
async function blofinCandles(pair, tf, limit) {
  const base = nativeBase(tf, Object.keys(BLOFIN_NATIVE));
  if (!base) throw new Error(`BloFin can't build a ${tf} chart`);
  const ratio = Math.max(1, Math.round(parseTf(tf).seconds / parseTf(base).seconds));
  const want = Math.min(limit * ratio + ratio, MAX_BARS);
  let out = [],
    after = null;
  while (out.length < want) {
    const n = Math.min(1440, want - out.length);
    const j = await getJson(
      `https://openapi.blofin.com/api/v1/market/candles?instId=${encodeURIComponent(blofinInst(pair))}&bar=${BLOFIN_NATIVE[base]}&limit=${n}${after ? `&after=${after}` : ""}`,
    );
    if (j.code !== "0") throw new Error(`BloFin: ${j.msg}`);
    const rows = j.data || [];
    if (!rows.length) break;
    out = rows
      .map((k) => ({ time: +k[0] / 1000, open: +k[1], high: +k[2], low: +k[3], close: +k[4], volume: +k[6] }))
      .reverse()
      .concat(out);
    // BloFin sometimes sends one bar short of a full page, so only an empty page means the end.
    after = rows.at(-1)[0];
  }
  out = dedupe(out);
  return base === tf ? out.slice(-limit) : resample(out, tf).slice(-limit);
}

// ---------- Coinbase ----------
const COINBASE_NATIVE = {
  "1m": 60,
  "5m": 300,
  "15m": 900,
  "1h": 3600,
  "6h": 21600,
  "1D": 86400,
};
async function coinbaseCandles(product, tf, limit) {
  const base = nativeBase(tf, Object.keys(COINBASE_NATIVE));
  if (!base) throw new Error(`Coinbase can't build a ${tf} chart`);
  const g = COINBASE_NATIVE[base];
  const ratio = Math.max(1, Math.round(parseTf(tf).seconds / g));
  const want = Math.min(limit * ratio, 1500);
  let end = Math.floor(Date.now() / 1000),
    out = [];
  try {
    while (out.length < want) {
      const start = end - 300 * g;
      const rows = await getJson(
        `https://api.exchange.coinbase.com/products/${encodeURIComponent(product)}/candles?granularity=${g}&start=${new Date(start * 1000).toISOString()}&end=${new Date(end * 1000).toISOString()}`,
      );
      if (!rows.length) break;
      out = rows
        .map((r) => ({
          time: r[0],
          low: r[1],
          high: r[2],
          open: r[3],
          close: r[4],
          volume: r[5],
        }))
        .reverse()
        .concat(out);
      end = start;
    }
    mark("coinbase", true);
  } catch (e) {
    mark("coinbase", false, e);
    throw e;
  }
  out = dedupe(out);
  return base === tf ? out.slice(-limit) : resample(out, tf).slice(-limit);
}

// ---------- Kraken ----------
const KRAKEN_NATIVE = {
  "1m": 1,
  "5m": 5,
  "15m": 15,
  "30m": 30,
  "1h": 60,
  "4h": 240,
  "1D": 1440,
};
const krakenAsset = (a) => (a === "BTC" ? "XBT" : a);

// Product lists for search. An exchange that doesn't answer just drops out of the results.
const coinbaseProducts = () =>
  cached(
    "coinbase:products",
    6 * 3600e3,
    async () =>
      new Set(
        (await getJson("https://api.exchange.coinbase.com/products"))
          .filter((p) => p.status === "online")
          .map((p) => p.id),
      ),
  ).catch(() => new Set());
// "BTCUSD" -> "XBTUSD": Kraken's own name for the pair, keyed by the names everyone else uses.
export const krakenPairMap = (result) =>
  new Map(
    Object.values(result)
      .filter((p) => p.wsname && p.status !== "delisted")
      .map((p) => {
        const [b, q] = p.wsname.split("/");
        return [`${{ XBT: "BTC", XDG: "DOGE" }[b] || b}${q}`, p.altname];
      }),
  );
const krakenPairs = () =>
  cached("kraken:pairs", 6 * 3600e3, async () => {
    const j = await getJson("https://api.kraken.com/0/public/AssetPairs");
    if (j.error?.length) throw new Error(j.error.join(", "));
    return krakenPairMap(j.result);
  }).catch(() => new Map());
async function krakenCandles(pair, tf, limit) {
  const base = nativeBase(tf, Object.keys(KRAKEN_NATIVE));
  if (!base) throw new Error(`Kraken can't build a ${tf} chart`);
  try {
    const j = await getJson(
      `https://api.kraken.com/0/public/OHLC?pair=${encodeURIComponent(pair)}&interval=${KRAKEN_NATIVE[base]}`,
    );
    if (j.error?.length) throw new Error(`Kraken: ${j.error.join(", ")}`);
    const key = Object.keys(j.result).find((k) => k !== "last");
    const out = j.result[key].map((r) => ({
      time: r[0],
      open: +r[1],
      high: +r[2],
      low: +r[3],
      close: +r[4],
      volume: +r[6],
    }));
    mark("kraken", true);
    return base === tf ? out.slice(-limit) : resample(out, tf).slice(-limit);
  } catch (e) {
    mark("kraken", false, e);
    throw e;
  }
}

// ---------- Deriv (synthetic indices like Volatility 75, Boom, Crash, Jump, Step) ----------
// Deriv's public market-data socket. No key or account; it needs Node 22+ for the built-in WebSocket.
const DERIV_WS = "wss://api.derivws.com/trading/v1/options/ws/public";
const DERIV_NATIVE = {
  "1m": 60, "2m": 120, "3m": 180, "5m": 300, "10m": 600, "15m": 900, "30m": 1800,
  "1h": 3600, "2h": 7200, "4h": 14400, "8h": 28800, "1D": 86400,
};
// Bare Deriv tickers people type (R_75, 1HZ100V, BOOM1000, CRASH500N, JD25, STPRNG, WLDEUR).
export const DERIV_BARE = /^(R_\d+|1HZ\d+V|BOOM\d+N?|CRASH\d+N?|JD\d+|STPRNG\d?|RDBEAR|RDBULL|RB\d+|WLD[A-Z]{3})$/;

// One socket for a run of requests (a long chart is several 2,000-bar pages). ask() resolves with
// the reply to each message in turn; close() ends it.
function derivSocket() {
  const WS = globalThis.WebSocket;
  if (!WS) throw new Error("Deriv charts need Node 22 or newer (run node -v, then install the LTS from nodejs.org)");
  const ws = new WS(DERIV_WS);
  const opened = new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = () => rej(new Error("Deriv couldn't be reached"));
  });
  opened.catch(() => {});
  const ask = async (msg) => {
    await opened;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Deriv timed out")), TIMEOUT_MS);
      ws.onerror = () => { clearTimeout(timer); reject(new Error("Deriv dropped the connection")); };
      ws.onmessage = (m) => {
        clearTimeout(timer);
        let j;
        try { j = JSON.parse(m.data); } catch { return reject(new Error("Deriv sent something unreadable")); }
        if (j.error) return reject(new Error(`Deriv: ${j.error.message}`));
        resolve(j);
      };
      ws.send(JSON.stringify(msg));
    });
  };
  return { ask, close: () => { try { ws.close(); } catch {} } };
}
async function derivRequest(msg) {
  const sock = derivSocket();
  try { return await sock.ask(msg); } finally { sock.close(); }
}

// "R_75" -> { symbol: "R_75", name: "Volatility 75 Index", market }; keys are upper case because
// symbols are upper-cased on the way in and Deriv's own are mixed (frxEURUSD, stpRNG).
const derivSymbols = () =>
  cached("deriv:symbols", 6 * 3600e3, async () => {
    const j = await derivRequest({ active_symbols: "brief" });
    return new Map(
      (j.active_symbols || []).map((s) => {
        const symbol = s.underlying_symbol || s.symbol;
        return [symbol.toUpperCase(), { symbol, name: s.underlying_symbol_name || s.display_name, market: s.market }];
      }),
    );
  }).catch(() => new Map());

export const parseDeriv = (j) =>
  (j.candles || []).map((c) => ({ time: c.epoch, open: +c.open, high: +c.high, low: +c.low, close: +c.close, volume: 0 }));

async function derivCandles(ticker, tf, limit) {
  const base = nativeBase(tf, Object.keys(DERIV_NATIVE));
  if (!base) throw new Error(`Deriv can't build a ${tf} chart`);
  try {
    const symbol = (await derivSymbols()).get(ticker)?.symbol || ticker;
    const per = base === tf ? 1 : Math.ceil(parseTf(tf).seconds / DERIV_NATIVE[base]);
    const want = Math.min(limit * per, MAX_BARS);
    const DERIV_PAGE = 2000; // Deriv's most candles per request
    let out = [];
    let end = "latest";
    const sock = derivSocket();
    try {
      while (out.length < want) {
        const page = parseDeriv(await sock.ask({
          ticks_history: symbol, style: "candles", granularity: DERIV_NATIVE[base],
          count: Math.min(DERIV_PAGE, want - out.length), end,
        }));
        out = page.concat(out);
        if (page.length < Math.min(DERIV_PAGE, want - (out.length - page.length))) break;
        end = page[0].time - 1;
      }
    } finally {
      sock.close();
    }
    out = dedupe(out);
    mark("deriv", true);
    return base === tf ? out.slice(-limit) : resample(out, tf).slice(-limit);
  } catch (e) {
    mark("deriv", false, e);
    throw e;
  }
}

// ---------- Moscow Exchange (Russian shares and indices) ----------
// MOEX's ISS feed: no key, 15 minutes delayed. Plain http, because its https certificate is
// signed by Russia's own root, which Node and most computers don't trust.
const MOEX_ISS = "http://iss.moex.com/iss/engines/stock/markets";
const MOEX_NATIVE = { "1m": 1, "10m": 10, "1h": 60, "1D": 24 };
const MOEX_INDICES = new Set(["IMOEX", "IMOEX2", "RTSI", "MOEXBC", "MOEX10", "RGBI", "MCFTR"]);
const MOEX_PAGE = 500; // ISS's most candles per request
// Moscow is UTC+3 all year. Daily bars keep their date at midnight UTC, like the other feeds.
export const parseMoex = (j, daily) =>
  (j.candles?.data || []).map(([begin, open, high, low, close, volume]) => ({
    time: Date.parse(`${begin.replace(" ", "T")}${daily ? "Z" : "+03:00"}`) / 1000,
    open, high, low, close, volume,
  }));

async function moexCandles(ticker, tf, limit) {
  const base = nativeBase(tf, Object.keys(MOEX_NATIVE));
  if (!base) throw new Error(`MOEX can't build a ${tf} chart`);
  try {
    const per = base === tf ? 1 : Math.ceil(parseTf(tf).seconds / parseTf(base).seconds);
    const want = Math.min(limit * per, MAX_BARS);
    // Bars per calendar day, generously low, so the start date reaches back far enough.
    const perDay = { "1m": 700, "10m": 70, "1h": 12, "1D": 0.6 }[base];
    const from = new Date(Date.now() - Math.ceil(want / perDay + 5) * 86400e3).toISOString().slice(0, 10);
    const market = MOEX_INDICES.has(ticker) ? "index" : "shares";
    const url = `${MOEX_ISS}/${market}/securities/${encodeURIComponent(ticker)}/candles.json` +
      `?interval=${MOEX_NATIVE[base]}&from=${from}&iss.meta=off&candles.columns=begin,open,high,low,close,volume`;
    let out = [];
    for (let start = 0; start < MAX_BARS * 2; start += MOEX_PAGE) {
      const page = parseMoex(await getJson(`${url}&start=${start}`), base === "1D");
      out = out.concat(page);
      if (page.length < MOEX_PAGE) break;
    }
    if (!out.length) throw badInput(`MOEX has no ${ticker} bars. Check the ticker on moex.com (SBER, GAZP, LKOH, IMOEX).`);
    out = dedupe(out).slice(-want);
    mark("moex", true);
    return base === tf ? out.slice(-limit) : resample(out, tf).slice(-limit);
  } catch (e) {
    mark("moex", false, e);
    throw e;
  }
}

// ---------- Yahoo ----------
let yahooDownUntil = 0;
const YAHOO_NATIVE = {
  "1m": ["1m", "7d"],
  "2m": ["2m", "60d"],
  "5m": ["5m", "60d"],
  "15m": ["15m", "60d"],
  "30m": ["30m", "60d"],
  "1h": ["60m", "730d"],
  "1D": ["1d", "20y"],
  "1W": ["1wk", "20y"],
  "1M": ["1mo", "max"],
};
export const yahooAvailable = () => Date.now() > yahooDownUntil;

async function yahooCandles(symbol, tf, limit, { fresh = false, adjusted = false } = {}) {
  if (!yahooAvailable())
    throw new Error(
      "Yahoo is rate limiting this connection (retrying in a few minutes)",
    );
  const base = nativeBase(tf, Object.keys(YAHOO_NATIVE));
  if (!base) throw new Error(`Yahoo can't build a ${tf} chart`);
  const [interval, range] = YAHOO_NATIVE[base];
  let j;
  try {
    j = await getJson(
      `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?interval=${interval}&range=${range}&includePrePost=false`,
      YAHOO,
    );
  } catch (e) {
    if (e.status === 429) yahooDownUntil = Date.now() + 10 * 60e3;
    mark("yahoo", false, e);
    throw e;
  }
  const out = parseYahoo(j, base, { adjusted: adjusted && !isIntraday(base) });
  mark("yahoo", true);
  // On US Thanksgiving 2026 Yahoo's GC=F bars stopped at 04:58 UTC while its last trade kept
  // moving, so gold sat 9 hours behind. A closed market has its last trade inside its last bar.
  const traded = j.chart.result[0].meta?.regularMarketTime;
  const lastBar = j.chart.result[0].timestamp?.at(-1);
  if (fresh && isIntraday(tf) && traded && lastBar && traded - lastBar > 3600)
    throw new Error("Yahoo's chart stopped updating while the price kept moving");
  return base === tf ? out.slice(-limit) : resample(out, tf).slice(-limit);
}

export function parseYahoo(j, tf, { adjusted = false } = {}) {
  const r = j?.chart?.result?.[0];
  if (!r)
    throw new Error(
      j?.chart?.error?.description || "Yahoo returned no data for that symbol",
    );
  const q = r.indicators?.quote?.[0] || {};
  const adj = adjusted ? r.indicators?.adjclose?.[0]?.adjclose : null;
  const off = r.meta?.gmtoffset || 0;
  const daily = !isIntraday(tf);
  // Yahoo stamps the forming intraday bar with the latest trade time; snap it to its bar's open,
  // on the grid of the session start (US hourly bars open at :30).
  const secs = parseTf(tf).seconds;
  const anchor = r.meta?.currentTradingPeriod?.regular?.start ?? 0;
  const out = [];
  (r.timestamp || []).forEach((t, i) => {
    if (q.close?.[i] == null || q.open?.[i] == null) return;
    const time = daily
      ? Math.floor((t + off) / 86400) * 86400
      : t - ((((t - anchor) % secs) + secs) % secs);
    const factor =
      adjusted && adj?.[i] != null && q.close[i]
        ? adj[i] / q.close[i]
        : 1;
    out.push({
      time,
      open: q.open[i] * factor,
      high: q.high[i] * factor,
      low: q.low[i] * factor,
      close: q.close[i] * factor,
      volume: q.volume?.[i] || 0,
    });
  });
  const clean = dedupe(out);
  // Yahoo's 1wk/1mo feeds often append the latest daily bar as a duplicate bar inside the
  // already-aggregated current week/month. Merge OHLC into the period bar without double-counting volume.
  if ((tf === "1W" || tf === "1M") && clean.length >= 2) {
    const prev = clean[clean.length - 2];
    const last = clean[clean.length - 1];
    const samePeriod = tf === "1W"
      ? Math.floor((prev.time - 4 * 86400) / (7 * 86400)) === Math.floor((last.time - 4 * 86400) / (7 * 86400))
      : new Date(prev.time * 1000).toISOString().slice(0, 7) === new Date(last.time * 1000).toISOString().slice(0, 7);
    if (samePeriod) {
      prev.high = Math.max(prev.high, last.high);
      prev.low = Math.min(prev.low, last.low);
      prev.close = last.close;
      clean.pop();
    }
  }
  return clean;
}

// ---------- India: NSE large caps (Nifty 100) through Yahoo ----------
// Yahoo's spark endpoint answers without a login cookie and takes 20 symbols per request.
// The list is the Nifty 50 and Nifty Next 50 (both Tata Motors halves after the demerger), checked
// against Yahoo on 25 Nov 2026.
const NSE_SECTORS = {
  "Energy": "RELIANCE ONGC COALINDIA IOC BPCL GAIL",
  "Technology": "TCS INFY HCLTECH WIPRO TECHM LTM NAUKRI",
  "Financials": "HDFCBANK ICICIBANK SBIN BAJFINANCE KOTAKBANK AXISBANK BAJAJFINSV INDUSINDBK SBILIFE HDFCLIFE SHRIRAMFIN JIOFIN LICI PFC RECLTD BANKBARODA PNB CANBK CHOLAFIN BAJAJHLDNG ICICIGI ICICIPRULI IRFC",
  "Telecom": "BHARTIARTL",
  "Consumer": "ITC HINDUNILVR TITAN NESTLEIND BRITANNIA TATACONSUM TRENT ETERNAL DMART GODREJCP DABUR MARICO COLPAL UNITDSPR VBL INDHOTEL",
  "Industrials": "LT ADANIENT ADANIPORTS BEL HAL SIEMENS ABB INDIGO IRCTC HAVELLS CGPOWER",
  "Autos": "MARUTI M&M TMPV TMCV EICHERMOT BAJAJ-AUTO HEROMOTOCO TVSMOTOR BOSCHLTD MOTHERSON HYUNDAI",
  "Healthcare": "SUNPHARMA CIPLA DRREDDY APOLLOHOSP DIVISLAB TORNTPHARM ZYDUSLIFE LUPIN",
  "Materials": "ULTRACEMCO ASIANPAINT JSWSTEEL TATASTEEL GRASIM HINDALCO VEDL PIDILITIND AMBUJACEM SHREECEM JINDALSTEL",
  "Utilities": "NTPC POWERGRID ADANIPOWER ADANIGREEN TATAPOWER",
  "Real estate": "DLF LODHA",
};
export const NSE_TICKERS = Object.entries(NSE_SECTORS).flatMap(([sector, t]) =>
  t.split(" ").map((ticker) => ({ ticker, sector })),
);

export function parseSpark(j) {
  return (j?.spark?.result || []).flatMap((r) => {
    const m = r.response?.[0]?.meta;
    if (!m?.regularMarketPrice) return [];
    return [{
      yahoo: r.symbol,
      name: m.longName || m.shortName || "",
      price: m.regularMarketPrice,
      changePct: m.regularMarketChangePercent ?? 0,
      volume: m.regularMarketVolume || 0,
    }];
  });
}

export async function indiaScreener() {
  if (!yahooAvailable())
    throw new Error("Yahoo is rate limiting this connection, so Indian stocks are back in a few minutes");
  return cached("screener:india", 60e3, async () => {
    const sector = new Map(NSE_TICKERS.map((r) => [`${r.ticker}.NS`, r.sector]));
    const syms = [...sector.keys()];
    const chunks = [];
    for (let i = 0; i < syms.length; i += 20) chunks.push(syms.slice(i, i + 20));
    let parts;
    try {
      parts = await Promise.all(
        chunks.map((c) =>
          getJson(
            `https://query1.finance.yahoo.com/v7/finance/spark?symbols=${c.map(encodeURIComponent).join(",")}&range=1d&interval=1d`,
            YAHOO,
          ),
        ),
      );
    } catch (e) {
      if (e.status === 429) yahooDownUntil = Date.now() + 10 * 60e3;
      mark("yahoo", false, e);
      throw e;
    }
    mark("yahoo", true);
    return parts.flatMap(parseSpark).map((r) => ({
      ticker: r.yahoo.replace(/\.NS$/, ""),
      symbol: `YAHOO:${r.yahoo}`,
      name: r.name,
      price: r.price,
      changePct: r.changePct,
      volume: r.volume,
      sector: sector.get(r.yahoo) || "",
      live: true,
    }));
  });
}

// ---------- Nasdaq (US stocks, ETFs, NDX/COMP) ----------
const NQ = {
  Origin: "https://www.nasdaq.com",
  Referer: "https://www.nasdaq.com/",
};
const nqClass = new Map();
const num = (s) => {
  if (s == null) return 0;
  const v = parseFloat(String(s).replace(/[$,%\s]/g, ""));
  return Number.isFinite(v) ? v : 0;
};

async function nasdaqQuery(ticker, pathFn) {
  const classes = [nqClass.get(ticker), "stocks", "etf", "index"].filter(
    (c, i, a) => c && a.indexOf(c) === i,
  );
  let lastErr;
  for (const cls of classes) {
    try {
      const j = await getJson(pathFn(cls), NQ);
      if (j?.data) {
        nqClass.set(ticker, cls);
        mark("nasdaq", true);
        return { j, cls };
      }
      lastErr = new Error(
        j?.status?.bCodeMessage?.[0]?.errorMessage ||
          `Nasdaq has no data for ${ticker}`,
      );
    } catch (e) {
      lastErr = e;
    }
  }
  mark(
    "nasdaq",
    lastErr?.status ? false : true,
    lastErr?.status ? lastErr : null,
  );
  throw lastErr;
}

// US cash session from Yahoo's currentTradingPeriod, the same window getQuotes already uses
// when it looks up pre-market bars. Missing period data returns null so callers can leave
// the session unknown instead of guessing.
export function usMarketSession(period, nowSec = Date.now() / 1000) {
  if (!period) return null;
  const inRange = (p) => p && nowSec >= p.start && nowSec < p.end;
  if (inRange(period.pre)) return "pre";
  if (inRange(period.regular)) return "regular";
  if (inRange(period.post)) return "post";
  return "closed";
}

// Nasdaq stamps intraday points with New York wall-clock time written as if it were UTC.
export function nyWallToUtc(ms) {
  const wallHour = new Date(ms).getUTCHours();
  for (const h of [4, 5]) {
    const utc = ms + h * 3600e3;
    const nyHour = Number(
      new Intl.DateTimeFormat("en-US", {
        timeZone: "America/New_York",
        hour: "numeric",
        hourCycle: "h23",
      }).format(new Date(utc)),
    );
    if (nyHour === wallHour) return utc;
  }
  return ms + 5 * 3600e3;
}

async function nasdaqToday(ticker) {
  const { j } = await nasdaqQuery(
    ticker,
    (cls) =>
      `https://api.nasdaq.com/api/quote/${encodeURIComponent(ticker)}/chart?assetclass=${cls}`,
  );
  const pts = (j.data.chart || []).filter((p) => {
    const d = new Date(p.x);
    const mins = d.getUTCHours() * 60 + d.getUTCMinutes();
    return mins >= 570 && mins < 960; // 09:30-16:00 New York
  });
  return { pts, volume: num(j.data.volume) };
}

async function nasdaqCandles(ticker, tf, limit) {
  if (isIntraday(tf)) {
    const { pts } = await nasdaqToday(ticker);
    const minute = pts.map((p) => {
      const t = Math.floor(nyWallToUtc(p.x) / 1000 / 60) * 60;
      return { time: t, open: p.y, high: p.y, low: p.y, close: p.y, volume: 0 };
    });
    return resample(dedupe(minute), tf).slice(-limit);
  }
  const to = new Date();
  const from = new Date(Date.now() - 3653 * 86400e3); // Nasdaq serves up to ~10 years
  const fmt = (d) => d.toISOString().slice(0, 10);
  const { j } = await nasdaqQuery(
    ticker,
    (cls) =>
      `https://api.nasdaq.com/api/quote/${encodeURIComponent(ticker)}/historical?assetclass=${cls}&fromdate=${fmt(from)}&limit=9999&todate=${fmt(to)}`,
  );
  const rows = j.data.tradesTable?.rows || [];
  let daily = rows
    .map((r) => {
      const [m, d, y] = r.date.split("/").map(Number);
      return {
        time: Date.UTC(y, m - 1, d) / 1000,
        open: num(r.open),
        high: num(r.high),
        low: num(r.low),
        close: num(r.close),
        volume: num(r.volume),
      };
    })
    .filter((b) => b.close > 0)
    .reverse();
  daily = daily.map((b) =>
    b.open
      ? b
      : { ...b, open: b.close, high: b.high || b.close, low: b.low || b.close },
  );
  // Today's session isn't in the history table until the close, so build it from the intraday feed.
  try {
    const { pts, volume } = await nasdaqToday(ticker);
    if (pts.length) {
      const day = Math.floor(pts[0].x / 86400e3) * 86400;
      if (!daily.length || daily.at(-1).time < day) {
        const ys = pts.map((p) => p.y);
        daily.push({
          time: day,
          open: ys[0],
          high: Math.max(...ys),
          low: Math.min(...ys),
          close: ys.at(-1),
          volume,
        });
      }
    }
  } catch {
    /* history alone is fine */
  }
  return tf === "1D" ? daily.slice(-limit) : resample(daily, tf).slice(-limit);
}

const YF_SECTORS = {
  AAPL: "Technology", MSFT: "Technology", NVDA: "Technology", AVGO: "Technology", ORCL: "Technology",
  CRM: "Technology", AMD: "Technology", ADBE: "Technology", CSCO: "Technology", IBM: "Technology",
  INTC: "Technology", QCOM: "Technology", TXN: "Technology", MU: "Technology", DELL: "Technology",
  AMAT: "Technology", LRCX: "Technology", KLAC: "Technology", NOW: "Technology", PLTR: "Technology",
  GOOG: "Communication Services", GOOGL: "Communication Services", META: "Communication Services",
  NFLX: "Communication Services", DIS: "Communication Services", TMUS: "Communication Services",
  AMZN: "Consumer Discretionary", TSLA: "Consumer Discretionary", HD: "Consumer Discretionary",
  MCD: "Consumer Discretionary", NKE: "Consumer Discretionary", LOW: "Consumer Discretionary",
  SBUX: "Consumer Discretionary", BKNG: "Consumer Discretionary",
  WMT: "Consumer Staples", COST: "Consumer Staples", PG: "Consumer Staples", KO: "Consumer Staples",
  PEP: "Consumer Staples", PM: "Consumer Staples",
  JPM: "Financials", V: "Financials", MA: "Financials", BAC: "Financials", WFC: "Financials",
  GS: "Financials", MS: "Financials", BLK: "Financials", AXP: "Financials", IBKR: "Financials",
  LLY: "Healthcare", UNH: "Healthcare", JNJ: "Healthcare", ABBV: "Healthcare", MRK: "Healthcare",
  TMO: "Healthcare", ABT: "Healthcare", PFE: "Healthcare", AMGN: "Healthcare",
  XOM: "Energy", CVX: "Energy", COP: "Energy", SLB: "Energy",
  CAT: "Industrials", GE: "Industrials", RTX: "Industrials", HON: "Industrials", UNP: "Industrials",
  BA: "Industrials", LMT: "Industrials", BE: "Industrials",
};
const YF_ETFS = [
  "SPY", "QQQ", "IWM", "DIA", "VOO", "VTI", "VEA", "VWO", "EFA", "AGG",
  "TLT", "HYG", "GLD", "SLV", "USO", "XLK", "XLF", "XLE", "XLV", "XLI",
  "XLY", "XLP", "XLU", "SOXX", "SMH", "ARKK", "TQQQ", "SQQQ",
];

let yfAuth = { at: 0, cookie: "", crumb: "" };
async function getYfAuth() {
  if (yfAuth.crumb && Date.now() - yfAuth.at < 30 * 60e3) return yfAuth;
  const r1 = await fetch("https://fc.yahoo.com", { headers: { "User-Agent": "Mozilla/5.0" }, signal: AbortSignal.timeout(8000) });
  const cookie = (r1.headers.get("set-cookie") || "").split(";")[0];
  if (!cookie) throw new Error("No Yahoo cookie");
  const r2 = await fetch("https://query1.finance.yahoo.com/v1/test/getcrumb", { headers: { "User-Agent": "Mozilla/5.0", Cookie: cookie }, signal: AbortSignal.timeout(8000) });
  const crumb = r2.ok ? (await r2.text()).trim() : "";
  if (!crumb) throw new Error("No Yahoo crumb");
  yfAuth = { at: Date.now(), cookie, crumb };
  return yfAuth;
}

async function yahooScreener(kind = "stocks") {
  const { cookie, crumb } = await getYfAuth();
  const wlTickers = Object.values(readStore("state", {})?.watchlists || {})
    .flat()
    .filter((s) => String(s).startsWith("US:"))
    .map((s) => s.slice(3));
  const syms = kind === "etf" ? YF_ETFS : [...new Set([...Object.keys(YF_SECTORS), ...wlTickers])];
  const url = `https://query1.finance.yahoo.com/v7/finance/quote?symbols=${encodeURIComponent(syms.join(","))}&crumb=${encodeURIComponent(crumb)}`;
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0", Cookie: cookie }, signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`Yahoo screener HTTP ${res.status}`);
  const j = await res.json();
  const quotes = j?.quoteResponse?.result || [];
  return quotes
    .map((q) => ({
      ticker: q.symbol,
      symbol: `US:${q.symbol}`,
      name: q.longName || q.shortName || q.symbol,
      price: q.regularMarketPrice ?? 0,
      changePct: q.regularMarketChangePercent ?? 0,
      volume: q.regularMarketVolume ?? 0,
      marketCap: q.marketCap || q.netAssets || 0,
      pe: q.trailingPE ?? null,
      fwdPe: q.forwardPE ?? null,
      pb: q.priceToBook ?? null,
      divYield: q.dividendYield ?? null,
      relVol: q.averageDailyVolume3Month > 0 && q.regularMarketVolume > 0 ? q.regularMarketVolume / q.averageDailyVolume3Month : null,
      sma50: q.fiftyDayAverageChangePercent != null ? q.fiftyDayAverageChangePercent * 100 : null,
      sma200: q.twoHundredDayAverageChangePercent != null ? q.twoHundredDayAverageChangePercent * 100 : null,
      sector: kind === "etf" ? "ETF" : YF_SECTORS[q.symbol] || "Other",
      industry: "",
      country: "United States",
      live: true,
    }))
    .filter((r) => r.ticker && r.price > 0);
}

function parseFvCap(s) {
  const m = String(s || "").trim().match(/^([\d.]+)\s*([TBMK])?$/i);
  if (!m) return 0;
  const mult = { T: 1e12, B: 1e9, M: 1e6, K: 1e3 }[(m[2] || "").toUpperCase()] || 1e6;
  return parseFloat(m[1]) * mult;
}

export async function nasdaqScreener(kind = "stocks") {
  if (OFFLINE) return fixture("screener-us.json");
  return cached(`nq:screener:${kind}:${feeds.hasFinviz() ? "fv" : "pub"}`, 60e3, async () => {
    if (feeds.hasFinviz()) {
      try {
        const fvRows = await feeds.finvizScreener(kind);
        if (fvRows?.length) {
          return fvRows
            .map((r) => ({
              ticker: r.Ticker,
              symbol: `US:${r.Ticker}`,
              name: r.Company || r.Ticker,
              price: num(r.Price),
              changePct: num(r.Change),
              volume: num(r.Volume),
              marketCap: parseFvCap(r["Market Cap"]) || 0,
              sector: r.Sector || (kind === "etf" ? "ETF" : ""),
              industry: r.Industry || "",
              country: r.Country || "USA",
              pe: num(r["P/E"]) || null,
              fwdPe: num(r["Forward P/E"]) || null,
              peg: num(r["PEG"]) || null,
              ps: num(r["P/S"]) || null,
              pb: num(r["P/B"]) || null,
              divYield: num(r["Dividend Yield"]) ?? null,
              epsQQ: num(r["EPS Growth Quarter Over Quarter"]) ?? null,
              salesQQ: num(r["Sales Growth Quarter Over Quarter"]) ?? null,
              roe: num(r["Return on Equity"]) ?? null,
              debtEq: num(r["Total Debt/Equity"]) ?? null,
              perfW: num(r["Performance (Week)"]) ?? null,
              perfM: num(r["Performance (Month)"]) ?? null,
              perfQ: num(r["Performance (Quarter)"]) ?? null,
              perfH: num(r["Performance (Half Year)"]) ?? null,
              perfY: num(r["Performance (Year)"]) ?? null,
              sma20: num(r["20-Day Simple Moving Average"]) ?? null,
              sma50: num(r["50-Day Simple Moving Average"]) ?? null,
              sma200: num(r["200-Day Simple Moving Average"]) ?? null,
              shortFloat: num(r["Short Float"]) ?? null,
              rsi: num(r["Relative Strength Index (14)"]) || null,
              analystRecom: num(r["Analyst Recom"]) || null,
              relVol: num(r["Relative Volume"]) || null,
              live: true,
            }))
            .filter((r) => r.ticker && r.price > 0);
        }
      } catch { /* fall back to Nasdaq / Yahoo */ }
    }
    try {
      // The full list (with sectors) is last-close data, so overlay live quotes on the 200 biggest.
      const full = await cached(`nq:screener-full:${kind}`, 6 * 3600e3, () =>
        getJson(
          `https://api.nasdaq.com/api/screener/${kind}?tableonly=true&limit=25&offset=0&download=true`,
          NQ,
        ),
      );
      const raw = full?.data?.rows || full?.data?.data?.rows || [];
      mark("nasdaq", true);
      const rows = raw
        .map((r) => ({
          ticker: r.symbol?.trim(),
          symbol: `US:${r.symbol?.trim()}`,
          name: r.name || r.companyName || "",
          price: num(r.lastsale ?? r.lastSalePrice),
          changePct: num(r.pctchange ?? r.percentageChange),
          volume: num(r.volume),
          marketCap: num(r.marketCap),
          sector: r.sector || (kind === "etf" ? "ETF" : ""),
          industry: r.industry || "",
          country: r.country || "",
          live: false,
        }))
        .filter((r) => r.ticker && !/[\^/]/.test(r.ticker));
      const top = [...rows]
        .sort((x, y) => y.marketCap - x.marketCap)
        .slice(0, 200);
      try {
        const live = await nasdaqLiveQuotes(
          top.map((r) => r.ticker),
          kind === "etf" ? "etf" : "stocks",
        );
        for (const r of top) {
          const l = live[r.ticker];
          if (l?.price)
            Object.assign(r, {
              price: l.price,
              changePct: l.changePct,
              volume: l.volume || r.volume,
              live: true,
            });
        }
      } catch {
        /* last-close data is still useful */
      }
      return rows;
    } catch {
      return await yahooScreener(kind);
    }
  });
}

// Live quotes for US symbols, 20 per request.
async function nasdaqLiveQuotes(tickers, defaultClass) {
  const etfs = defaultClass
    ? new Set()
    : new Set(
        (await nasdaqScreener("etf").catch(() => [])).map((r) => r.ticker),
      );
  const out = {};
  const chunks = [];
  for (let i = 0; i < tickers.length; i += 20)
    chunks.push(tickers.slice(i, i + 20));
  await Promise.all(
    chunks.map(async (chunk) => {
      const qs = chunk
        .map((t) => {
          const cls =
            nqClass.get(t) ||
            defaultClass ||
            (etfs.has(t)
              ? "etf"
              : ["NDX", "COMP", "RUT", "DJI"].includes(t)
                ? "index"
                : "stocks");
          return `symbol=${encodeURIComponent(`${t.toLowerCase()}|${cls}`)}`;
        })
        .join("&");
      const j = await cached(`nq:wl:${qs}`, 5000, () =>
        getJson(`https://api.nasdaq.com/api/quote/watchlist?${qs}`, NQ),
      );
      for (const r of j?.data || [])
        out[r.symbol] = {
          price: num(r.lastSalePrice),
          changePct: num(r.percentageChange),
          volume: num(r.volume),
          status: r.marketStatus,
        };
    }),
  );
  return out;
}

// ---------- public API ----------
const dedupe = (bars) => {
  const out = [];
  for (const b of bars) {
    if (out.length && b.time <= out.at(-1).time) {
      if (b.time === out.at(-1).time) out[out.length - 1] = b;
      continue;
    }
    out.push(b);
  }
  return out;
};

function fixture(name) {
  return JSON.parse(
    readFileSync(path.join(here, "..", "test", "fixtures", name), "utf8"),
  );
}

async function tryChain(chain) {
  const errors = [];
  for (const [provider, fn] of chain) {
    try {
      const candles = await fn();
      if (candles.length) return { candles, provider, fallbacks: errors };
      errors.push(`${provider}: no data`);
    } catch (e) {
      errors.push(`${provider}: ${e.message}`);
    }
  }
  const err = new Error(
    `No source could load this chart. ${errors.join(" | ")}`,
  );
  err.status = 502;
  throw err;
}

function cryptoParts(ticker) {
  const m = /^(.+?)(USDT|USDC|FDUSD|USD|BTC|ETH|EUR|BNB)$/.exec(ticker);
  return m ? { base: m[1], quote: m[2] } : { base: ticker, quote: "USDT" };
}

async function spreadCandles(sym, tf, limit) {
  const { a, op, b } = parseSpread(sym.id);
  const side = async (x) =>
    isNumStr(x) ? { constant: Number(x) } : getCandles(x, tf, limit);
  const [ra, rb] = await Promise.all([side(a), side(b)]);
  const f = (x, y) =>
    op === "/" ? x / y : op === "*" ? x * y : op === "+" ? x + y : x - y;
  const combine = (ba, bb) => {
    const o = f(ba.open, bb.open),
      c = f(ba.close, bb.close);
    const pts = [o, c, f(ba.high, bb.high), f(ba.low, bb.low)].filter(
      Number.isFinite,
    );
    return {
      time: ba.time ?? bb.time,
      open: o,
      high: Math.max(...pts),
      low: Math.min(...pts),
      close: c,
      volume: 0,
    };
  };
  const k = (v) => ({ time: undefined, open: v, high: v, low: v, close: v });
  let candles;
  if (ra.constant !== undefined)
    candles = rb.candles.map((x) => combine(k(ra.constant), x));
  else if (rb.constant !== undefined)
    candles = ra.candles.map((x) => combine(x, k(rb.constant)));
  else {
    const byTime = new Map(rb.candles.map((x) => [x.time, x]));
    candles = ra.candles
      .filter((x) => byTime.has(x.time))
      .map((x) => combine(x, byTime.get(x.time)));
  }
  candles = candles.filter(
    (x) => Number.isFinite(x.open) && Number.isFinite(x.close),
  );
  if (!candles.length)
    throw Object.assign(
      new Error("The two symbols have no bars at the same times"),
      { status: 422 },
    );
  const from =
    [ra.provider, rb.provider].filter(Boolean).join(" + ") || "constant";
  return {
    symbol: sym.id,
    tf,
    provider: from,
    candles: candles.slice(-limit),
    notes: ["Spread built from both symbols' bars at matching times."],
  };
}

export async function getCandles(rawSymbol, tf = "1D", limit = 1500, { adjusted = false } = {}) {
  try {
    parseTf(tf);
  } catch (e) {
    throw badInput(e.message);
  }
  limit = Math.max(10, Math.min(Number(limit) || 1500, MAX_BARS));
  const sym = await resolve(rawSymbol);
  if (sym.exchange === "SPREAD") return spreadCandles(sym, tf, limit);
  // Your own imported bars (data/imports/<NAME>.csv).
  if (sym.exchange === "CSV") return imports.csvCandles(sym.ticker, tf, limit);
  if (OFFLINE) {
    const bars = fixture("btc-1d.json");
    return {
      symbol: sym.id,
      tf,
      provider: "fixture",
      candles:
        tf === "1D" ? bars.slice(-limit) : resample(bars, tf).slice(-limit),
      notes: [],
    };
  }
  const stockFeed = sym.exchange === "US" ? (readStore("state", {}).settings?.stockFeed || "auto") : "";
  return cached(`candles:${sym.id}:${tf}:${limit}:${stockFeed}:${adjusted ? "adj" : "raw"}`, ttlFor(tf), async () => {
    const t = sym.ticker;
    const notes = [];
    let chain;
    if (sym.exchange === "BINANCE" && t.endsWith(".P")) {
      const pair = t.slice(0, -2);
      chain = [
        ["Binance futures", () => binanceCandles(pair, tf, limit, true)],
        ["Bybit", () => bybitCandles(pair, tf, limit)],
      ];
    } else if (sym.exchange === "BYBIT" && t.endsWith(".P")) {
      chain = [["Bybit", () => bybitCandles(t.slice(0, -2), tf, limit)]];
    } else if (sym.exchange === "BLOFIN" && t.endsWith(".P")) {
      chain = [["BloFin", () => blofinCandles(t.slice(0, -2), tf, limit)]];
    } else if (sym.exchange === "BINANCE") {
      const { base, quote } = cryptoParts(t);
      const usdQuote = ["USDT", "USDC", "FDUSD", "USD"].includes(quote);
      chain = [["Binance", () => binanceCandles(t, tf, limit)]];
      if (usdQuote) {
        chain.push([
          "Coinbase",
          () => coinbaseCandles(`${base}-USD`, tf, limit),
        ]);
        chain.push([
          "Kraken",
          () => krakenCandles(`${krakenAsset(base)}USD`, tf, limit),
        ]);
      }
    } else if (sym.exchange === "COINBASE") {
      chain = [["Coinbase", () => coinbaseCandles(t, tf, limit)]];
    } else if (sym.exchange === "KRAKEN") {
      chain = [["Kraken", () => krakenCandles(t, tf, limit)]];
    } else if (sym.exchange === "DERIV") {
      chain = [["Deriv", () => derivCandles(t, tf, limit)]];
    } else if (sym.exchange === "MOEX") {
      chain = [["MOEX", () => moexCandles(t, tf, limit)]];
    } else if (sym.exchange === "FX" && METALS[t]) {
      const m = METALS[t];
      chain = feeds.fxChain(t, tf, limit).concat([["Yahoo", () => yahooCandles(m.yahoo, tf, limit, { fresh: true })]]);
      if (m.token)
        chain.push(
          ["Binance", () => binanceCandles(`${m.token}USDT`, tf, limit)],
          ["Coinbase", () => coinbaseCandles(`${m.token}-USD`, tf, limit)],
        );
    } else if (sym.exchange === "FX") {
      chain = feeds.fxChain(t, tf, limit).concat([
        ["Yahoo", () => yahooCandles(`${t}=X`, tf, limit)],
        ["Kraken", () => krakenCandles(t, tf, limit)],
      ]);
    } else if (sym.exchange === "OANDA") {
      if (!feeds.hasOanda())
        throw badInput("OANDA symbols need your own OANDA token in data/feeds.json. See the README's own data feed section.");
      chain = [["OANDA", () => feeds.oandaCandles(t, tf, limit)]];
    } else if (sym.exchange === "CME" && FUTURES[t.replace(/1!$/, "")]) {
      const root = t.replace(/1!$/, "");
      chain = feeds.futuresChain(root, tf, limit).concat([
        ["Yahoo (delayed)", () => yahooCandles(FUTURES[root].yahoo, tf, limit)],
      ]);
    } else if (sym.exchange === "US" && adjusted && !isIntraday(tf)) {
      chain = [["Yahoo", () => yahooCandles(t, tf, limit, { adjusted: true })]];
    } else if (sym.exchange === "US") {
      if (stockFeed === "yahoo") {
        chain = [
          ["Yahoo", () => yahooCandles(t, tf, limit)],
          ...(isIntraday(tf) ? [] : [["Nasdaq", () => nasdaqCandles(t, tf, limit)]]),
          ...feeds.stockChain(t, tf, limit),
        ];
      } else {
        // Your own keys (data/feeds.json) go first; the public sources stay behind them.
        chain = feeds.stockChain(t, tf, limit).concat(isIntraday(tf)
          ? [
              ["Yahoo", () => yahooCandles(t, tf, limit)],
              ["Nasdaq", () => nasdaqCandles(t, tf, limit)],
            ]
          : [
              ["Nasdaq", () => nasdaqCandles(t, tf, limit)],
              ["Yahoo", () => yahooCandles(t, tf, limit)],
            ]);
      }
    } else {
      chain = [["Yahoo", () => yahooCandles(t, tf, limit)]];
    }
    const res = await tryChain(chain);
    // Plain words on the chart; the technical reason stays in the server log and /api/health.
    const keyFails = res.fallbacks.filter((f) => feeds.isKeyProvider(f));
    for (const f of keyFails) {
      const why = String(f).replace(/^[^:]*:\s*/, "");
      notes.push(`${why[0].toUpperCase()}${why.slice(1)}, so this chart uses ${res.provider}.`);
    }
    const publicFails = res.fallbacks.filter((f) => !feeds.isKeyProvider(f));
    if (publicFails.length) {
      const busy = [
        ...new Set(publicFails.map((f) => String(f).split(":")[0].trim())),
      ].join(" and ");
      notes.push(
        `${busy} isn't answering right now, so this chart uses ${res.provider}.`,
      );
    }
    if (res.provider === "Alpaca (IEX)")
      notes.push("Alpaca's free IEX feed (IEX exchange trades only).");
    if (res.provider === "Yahoo (delayed)")
      notes.push(
        "Delayed about 10 minutes, because CME charges for live futures data. Your own Polygon futures key in data/feeds.json makes it live.",
      );
    if (sym.exchange === "CME" && res.provider.startsWith("Polygon "))
      notes.push(
        `Front contract ${res.provider.slice(8)} from your Polygon key, not joined to older contracts. Whether it's live depends on your Polygon futures plan.`,
      );
    if (res.provider === "OANDA")
      notes.push(
        "OANDA's own prices from your token, not exchange data: volume counts price changes, not contracts or shares.",
      );
    if (METALS[t] && res.provider !== "Yahoo" && res.provider !== "OANDA")
      notes.push(
        `This chart follows ${METALS[t].token}, a token backed by real gold, until Yahoo's gold feed is back.`,
      );
    if (sym.exchange === "US" && res.provider === "Nasdaq" && isIntraday(tf))
      notes.push(
        "Free intraday stock data covers today only and has no volume per bar. Older bars and volume appear when Yahoo is back.",
      );
    if (res.provider === "MOEX")
      notes.push("Moscow Exchange's free feed, 15 minutes delayed.");
    if (res.provider === "Kraken")
      notes.push("Kraken's free feed shows the last 720 bars.");
    return {
      symbol: sym.id,
      tf,
      provider: res.provider,
      candles: res.candles,
      notes,
    };
  });
}

// Latest price and day change for a list of symbols (watchlists, paper trading, heatmaps).
export async function getQuotes(symbols) {
  const out = {};
  const resolved = await Promise.all(
    symbols.map((s) => resolve(s).catch(() => null)),
  );
  const binance = resolved
    .filter((r) => r?.exchange === "BINANCE" && !r.ticker.endsWith(".P"))
    .map((r) => r.ticker);
  if (binance.length && !OFFLINE) {
    try {
      const rows = await cached(
        `binance:24h:${binance.sort().join(",")}`,
        3000,
        () =>
          binanceGet(
            `/api/v3/ticker/24hr?symbols=${encodeURIComponent(JSON.stringify(binance))}`,
          ),
      );
      for (const r of rows)
        out[`BINANCE:${r.symbol}`] = {
          price: +r.lastPrice,
          changePct: +r.priceChangePercent,
          volume: +r.quoteVolume,
          source: "Binance",
          mode: "REST",
        };
    } catch {
      /* fall through to candles */
    }
  }
  const us = resolved.filter((r) => r?.exchange === "US");
  const usRoutes = us.length && !OFFLINE ? feedRouter.routeSymbols(us.map((r) => r.ticker)) : {};
  if (us.length && !OFFLINE) {
    try {
      const live = await nasdaqLiveQuotes(us.map((r) => r.ticker));
      for (const r of us) {
        if (live[r.ticker]) {
          out[r.id] = {
            ...live[r.ticker],
            source: "Nasdaq",
            mode: "REST",
          };
        }
      }
    } catch {
      /* fall through to candles */
    }
    // Enrich Finnhub-routed slots (1-50) with live Finnhub WS tick or rate-limited REST quote.
    await Promise.all(
      us.map(async (r) => {
        const route = usRoutes[r.ticker];
        if (!route || route.source !== "Finnhub") return;
        const tick = feedRouter.finnhubStream.getLatest(r.ticker);
        if (tick) {
          let base = out[r.id];
          if (!base || base.changePct == null) {
            try {
              base = { ...(base || {}), ...(await feedRouter.finnhubRest.getQuote(r.ticker)) };
            } catch {
              /* use whatever base we have */
            }
          }
          const chgPct = base?.prevClose > 0
            ? ((tick.price - base.prevClose) / base.prevClose) * 100
            : base?.changePct;
          out[r.id] = {
            ...(base || {}),
            price: tick.price,
            changePct: chgPct,
            time: tick.time,
            source: "Finnhub",
            mode: "WS",
          };
          return;
        }
        if (!out[r.id]) {
          try {
            const fq = await feedRouter.finnhubRest.getQuote(r.ticker);
            out[r.id] = fq;
          } catch {
            /* fall through to candles */
          }
        }
      }),
    );
    // Backfill daily volume (and any missing changePct) from Yahoo chart meta when Nasdaq didn't answer.
    await Promise.all(
      us.slice(0, 40).map(async (r) => {
        const cur = out[r.id];
        if (!cur || (cur.volume != null && cur.changePct != null)) return;
        try {
          const ym = await cached(`yf:meta:${r.ticker}`, 15000, async () => {
            const j = await getJson(
              `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(r.ticker)}?range=1d&interval=1d`,
              YAHOO,
            );
            const m = j?.chart?.result?.[0]?.meta;
            if (!m) return null;
            return {
              volume: m.regularMarketVolume ?? null,
              prevClose: m.chartPreviousClose ?? m.previousClose ?? null,
              price: m.regularMarketPrice ?? null,
            };
          });
          if (ym) {
            if (cur.volume == null && ym.volume != null) cur.volume = ym.volume;
            if (cur.changePct == null && ym.prevClose > 0 && (cur.price ?? ym.price) != null) {
              const px = cur.price ?? ym.price;
              cur.changePct = ((px - ym.prevClose) / ym.prevClose) * 100;
            }
          }
        } catch {
          /* ignore */
        }
      }),
    );
  }
  await Promise.all(
    resolved.map(async (r) => {
      if (!r || out[r.id]) return;
      try {
        const { candles, provider } = await getCandles(r.id, "1D", 3);
        const last = candles.at(-1),
          prev = candles.at(-2);
        out[r.id] = {
          price: last.close,
          changePct: prev ? ((last.close - prev.close) / prev.close) * 100 : 0,
          volume: last.volume,
          source: provider?.startsWith("Alpaca") ? "Alpaca" : provider === "Nasdaq" ? "Nasdaq" : "Yahoo",
          mode: "REST",
        };
      } catch (e) {
        out[r.id] = { error: e.message };
      }
    }),
  );
  if (us.length && !OFFLINE) {
    await Promise.all(
      us.slice(0, 40).map(async (r) => {
        if (!out[r.id] || out[r.id].error) return;
        try {
          const ext = await cached(`yf:pre:${r.ticker}`, 15000, async () => {
            const j = await getJson(
              `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(r.ticker)}?range=1d&interval=1m&includePrePost=true`,
              YAHOO,
            );
            const res = j?.chart?.result?.[0];
            const meta = res?.meta;
            const pre = meta?.currentTradingPeriod?.pre;
            const ts = res?.timestamp || [];
            const cls = res?.indicators?.quote?.[0]?.close || [];
            const reg = meta?.regularMarketPrice;
            const nowSec = Date.now() / 1000;
            const marketSession = usMarketSession(meta?.currentTradingPeriod, nowSec);
            if (!reg) return marketSession ? { marketSession } : null;
            let prePrice = null, preTs = 0, preSession = null;
            // 1. Prefer today's pre-market session when bars exist in [pre.start, pre.end)
            if (pre) {
              for (let i = ts.length - 1; i >= 0; i--) {
                if (cls[i] != null && ts[i] >= pre.start && ts[i] < pre.end) {
                  prePrice = cls[i];
                  preTs = ts[i];
                  preSession = "pre";
                  break;
                }
              }
            }
            // 2. Outside regular hours (overnight / post-market), fall back to the latest extended-hours bar after regularMarketTime
            if (prePrice == null && marketSession !== "regular") {
              const regCloseTs = meta?.regularMarketTime || 0;
              for (let i = ts.length - 1; i >= 0; i--) {
                if (cls[i] != null && ts[i] > regCloseTs) {
                  prePrice = cls[i];
                  preTs = ts[i];
                  preSession = "post";
                  break;
                }
              }
            }
            if (prePrice == null) return marketSession ? { marketSession } : null;
            return {
              prePrice,
              preChangePct: ((prePrice - reg) / reg) * 100,
              preTs,
              preSession,
              ...(marketSession ? { marketSession } : {}),
            };
          });
          if (ext) Object.assign(out[r.id], ext);
        } catch {
          /* ignore pre-market lookup errors */
        }
      }),
    );
  }
  return out;
}

// Live bid and ask for the tester's spread setting. Only the crypto exchanges publish one for free.
export async function getSpread(rawSymbol) {
  const sym = await resolve(rawSymbol);
  let bid, ask, source;
  if (sym.exchange === "BINANCE" && sym.ticker.endsWith(".P")) {
    const r = await binanceFuturesGet(`/fapi/v1/ticker/bookTicker?symbol=${encodeURIComponent(sym.ticker.slice(0, -2))}`);
    [bid, ask, source] = [+r.bidPrice, +r.askPrice, "Binance futures"];
  } else if (sym.exchange === "BYBIT") {
    const j = await getJson(`https://api.bybit.com/v5/market/tickers?category=linear&symbol=${encodeURIComponent(sym.ticker.slice(0, -2))}`);
    if (j.retCode) throw new Error(`Bybit: ${j.retMsg}`);
    const r = j.result.list[0];
    [bid, ask, source] = [+r.bid1Price, +r.ask1Price, "Bybit"];
  } else if (sym.exchange === "BLOFIN") {
    const j = await getJson(`https://openapi.blofin.com/api/v1/market/tickers?instId=${encodeURIComponent(blofinInst(sym.ticker.slice(0, -2)))}`);
    if (j.code !== "0") throw new Error(`BloFin: ${j.msg}`);
    [bid, ask, source] = [+j.data[0].bidPrice, +j.data[0].askPrice, "BloFin"];
  } else if (sym.exchange === "BINANCE") {
    const r = await binanceGet(`/api/v3/ticker/bookTicker?symbol=${encodeURIComponent(sym.ticker)}`);
    [bid, ask, source] = [+r.bidPrice, +r.askPrice, "Binance"];
  } else if (sym.exchange === "COINBASE") {
    const r = await getJson(`https://api.exchange.coinbase.com/products/${encodeURIComponent(sym.ticker)}/ticker`);
    [bid, ask, source] = [+r.bid, +r.ask, "Coinbase"];
  } else if (sym.exchange === "KRAKEN") {
    const j = await getJson(`https://api.kraken.com/0/public/Ticker?pair=${encodeURIComponent(sym.ticker)}`);
    if (j.error?.length) throw new Error(`Kraken: ${j.error.join(", ")}`);
    const r = Object.values(j.result)[0];
    [bid, ask, source] = [+r.b[0], +r.a[0], "Kraken"];
  } else throw badInput("A live spread is only published for crypto (Binance, Bybit, BloFin, Coinbase and Kraken). Enter one by hand for this market.");
  if (!(bid > 0 && ask >= bid)) throw new Error(`${source} sent no usable bid and ask`);
  return { symbol: sym.id, bid, ask, spreadPct: (200 * (ask - bid)) / (ask + bid), source };
}

export async function search(q) {
  const query = String(q || "")
    .trim()
    .toUpperCase();
  if (!query) return [];
  const results = [];
  for (const f of imports.listImports())
    if (!f.error && (f.name.includes(query.replace(/^CSV:/, "")) || query === "CSV"))
      results.push({
        symbol: f.symbol,
        name: `Your file, ${f.bars.toLocaleString()} ${f.tf} bars`,
        type: "your data",
        exchange: "CSV",
      });
  if (query.startsWith("OANDA:") && query.length > 6)
    results.push({
      symbol: query,
      name: "From your OANDA token",
      type: "your feed",
      exchange: "OANDA",
    });
  const root = query.replace(/^CME(_MINI)?:/, "").replace(/1!?$/, "");
  for (const [t, f] of Object.entries(FUTURES))
    if (
      (root.length >= 2 && t.startsWith(root)) ||
      (query.length >= 4 && f.name.toUpperCase().includes(query))
    )
      results.push({
        symbol: `CME:${t}1!`,
        name: f.name,
        type: "futures",
        exchange: "CME",
      });
  for (const [t, m] of Object.entries(METALS))
    if (
      query.length >= 2 &&
      (t.startsWith(query.replace("/", "")) || m.word.startsWith(query))
    )
      results.push({
        symbol: `FX:${t}`,
        name: m.name,
        type: "commodity",
        exchange: "FX",
      });
  // Deriv: its synthetic indices by ticker or name ("vol 75", "boom", "R_75"); everything Deriv lists with DERIV:.
  const dq = query.replace(/^DERIV:?/, "");
  const wantDeriv = query.startsWith("DERIV") || DERIV_BARE.test(dq) || /^(VOL|BOOM|CRASH|JUMP|STEP|RANGE|R_|1HZ)/.test(dq);
  if (wantDeriv) {
    const words = dq.replace("VOLATILITY", "VOL");
    const hits = [...(await derivSymbols())]
      .filter(([t, d]) => (query.startsWith("DERIV") || d.market === "synthetic_index") &&
        (!dq || t.startsWith(dq) || d.name.toUpperCase().replace("VOLATILITY", "VOL").includes(words)))
      .slice(0, 12);
    for (const [t, d] of hits)
      results.push({ symbol: `DERIV:${t}`, name: d.name, type: d.market === "synthetic_index" ? "synthetic index" : d.market, exchange: "Deriv" });
  }
  // Moscow Exchange: "MOEX:SBER", "moex gazp" or "SBER.ME" lists MOEX shares and indices.
  const mq = query.replace(/^MOEX:?/, "").replace(/\.ME$/, "").trim();
  if ((query.startsWith("MOEX") || query.endsWith(".ME")) && mq.length >= 2 && /^[A-Z0-9]+$/.test(mq)) {
    try {
      const j = await cached(`moex:search:${mq}`, 3600e3, () => getJson(
        `http://iss.moex.com/iss/securities.json?q=${mq}&limit=20&iss.meta=off&securities.columns=secid,shortname,group`));
      for (const [secid, name, group] of j.securities?.data || [])
        if (group === "stock_shares" || (group === "stock_index" && MOEX_INDICES.has(secid)))
          results.push({ symbol: `MOEX:${secid}`, name, type: group === "stock_index" ? "index" : "stock", exchange: "MOEX" });
    } catch { /* MOEX unreachable: the other results still show */ }
  }
  const bin = await binanceSymbolMap();
  const coin = query.replace(/^BINANCE:/, "").replace(/[-/]?(\.P|PERP)$/, "");
  const cryptoHits = [...bin.entries()]
    .filter(([t, s]) => t.startsWith(coin) || s.base === coin)
    .sort(
      (a, b) =>
        (a[1].quote === "USDT" ? -1 : 0) - (b[1].quote === "USDT" ? -1 : 0) ||
        a[0].length - b[0].length,
    )
    .slice(0, 8)
    .map(([t, s]) => ({
      symbol: `BINANCE:${t}`,
      name: `${s.base} / ${s.quote}`,
      type: "crypto",
      exchange: "Binance",
    }));
  // The same coin on Coinbase's and Kraken's own feeds, the way TradingView lists one row per exchange,
  // straight after the main Binance pair.
  const feeds = [];
  // A coin Binance doesn't list still gets its Kraken and Coinbase rows.
  const bases = [
    ...new Set(cryptoHits.length ? cryptoHits.map((h) => h.name.split(" / ")[0]) : /^[A-Z0-9]{2,12}$/.test(coin) ? [coin.replace(/(.)USD$/, "$1")] : []),
  ].slice(0, 3);
  if (bases.length && !OFFLINE) {
    const [cb, kr] = await Promise.all([coinbaseProducts(), krakenPairs()]);
    for (const b of bases) {
      if (cb.has(`${b}-USD`))
        feeds.push({
          symbol: `COINBASE:${b}-USD`,
          name: `${b} / USD`,
          type: "crypto",
          exchange: "Coinbase",
        });
      if (kr.has(`${b}USD`))
        feeds.push({
          symbol: `KRAKEN:${kr.get(`${b}USD`)}`,
          name: `${b} / USD`,
          type: "crypto",
          exchange: "Kraken",
        });
    }
  }
  // The perpetual future for the same coin, as TradingView lists BTCUSDT.P under BTCUSDT.
  const perps = bases.length ? await perpSymbols() : new Set();
  for (const b of bases)
    if (perps.has(`${b}USDT`))
      feeds.push({
        symbol: `BINANCE:${b}USDT.P`,
        name: `${b} / USDT perpetual`,
        type: "futures",
        exchange: "Binance",
      });
  const perpFirst = coin !== query.replace(/^BINANCE:/, "");
  const isPerp = (f) => f.symbol.endsWith(".P");
  results.push(
    ...(perpFirst ? feeds.filter(isPerp) : []),
    ...cryptoHits.slice(0, 1),
    ...feeds.filter((f) => !perpFirst || !isPerp(f)),
    ...cryptoHits.slice(1),
  );
  for (const a of FIAT)
    for (const b of FIAT) {
      if (a !== b && `${a}${b}`.startsWith(query.replace("/", "")))
        results.push({
          symbol: `FX:${a}${b}`,
          name: `${a} / ${b}`,
          type: "forex",
          exchange: "FX",
        });
    }
  if (!OFFLINE) {
    const tasks = [
      getJson(
        `https://api.nasdaq.com/api/autocomplete/slookup/10?search=${encodeURIComponent(q)}`,
        NQ,
      )
        .then((j) =>
          (j?.data || []).map((r) => ({
            symbol: `US:${r.symbol}`,
            name: r.name,
            type: (r.asset || r.subCategory || "stock").toLowerCase(),
            exchange: r.exchange || "US",
          })),
        )
        .catch(() => []),
      yahooAvailable()
        ? getJson(
            `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=8&newsCount=0`,
            YAHOO,
          )
            .then((j) =>
              (j?.quotes || [])
                .filter(
                  (r) =>
                    r.symbol &&
                    r.quoteType !== "CRYPTOCURRENCY",
                )
                .map((r) => {
                  const isUS =
                    /^[A-Z]{1,5}$/.test(r.symbol) &&
                    (r.quoteType === "EQUITY" || r.quoteType === "ETF");
                  return {
                    symbol: isUS ? `US:${r.symbol}` : `YAHOO:${r.symbol}`,
                    name: r.shortname || r.longname || r.symbol,
                    type: (r.quoteType || "").toLowerCase(),
                    exchange: r.exchDisp || (isUS ? "US" : "Yahoo"),
                  };
                }),
            )
            .catch((e) => {
              if (e.status === 429) yahooDownUntil = Date.now() + 10 * 60e3;
              return [];
            })
        : Promise.resolve([]),
    ];
    for (const list of await Promise.all(tasks)) results.push(...list);
  }
  const seen = new Set();
  return results
    .filter((r) => !seen.has(r.symbol) && seen.add(r.symbol))
    .slice(0, 30);
}

export async function cryptoScreener() {
  if (OFFLINE) return fixture("screener-crypto.json");
  return cached("screener:crypto", 20e3, async () => {
    try {
      const bin = await binanceSymbolMap();
      const rows = await binanceGet("/api/v3/ticker/24hr");
      return rows
        .filter(
          (r) =>
            bin.get(r.symbol)?.quote === "USDT" &&
            !/(UP|DOWN|BULL|BEAR)USDT$/.test(r.symbol) &&
            +r.quoteVolume > 0,
        )
        .map((r) => ({
          ticker: r.symbol,
          symbol: `BINANCE:${r.symbol}`,
          name: bin.get(r.symbol).base,
          price: +r.lastPrice,
          changePct: +r.priceChangePercent,
          volume: +r.quoteVolume,
          high: +r.highPrice,
          low: +r.lowPrice,
          sector: "Crypto",
        }));
    } catch {
      // Binance blocked: Kraken's ticker (change measured from today's UTC open)
      const j = await getJson("https://api.kraken.com/0/public/Ticker");
      return Object.entries(j.result || {})
        .filter(
          ([k]) => /USD$/.test(k) && !/USDT?USD$|^Z|EURUSD|GBPUSD/.test(k),
        )
        .map(([k, v]) => ({
          ticker: k,
          symbol: `KRAKEN:${k}`,
          name: k.replace(/USD$/, "").replace(/^X(?=[A-Z]{3}$)/, ""),
          price: +v.c[0],
          changePct: ((+v.c[0] - +v.o) / +v.o) * 100,
          volume: +v.v[1] * +v.p[1],
          sector: "Crypto",
        }));
    }
  });
}

export async function economicCalendar() {
  if (OFFLINE) return [];
  return cached("calendar", 30 * 60e3, async () => {
    const rows = await getJson(
      "https://nfs.faireconomy.media/ff_calendar_thisweek.json",
    );
    mark("calendar", true);
    return rows.map((r) => ({
      title: r.title,
      country: r.country,
      date: r.date,
      impact: r.impact,
      forecast: r.forecast,
      previous: r.previous,
    }));
  });
}

export async function probeAll() {
  const checks = {
    "Binance (crypto)": () => binanceGet("/api/v3/ping"),
    "Coinbase (crypto fallback)": () =>
      getJson("https://api.exchange.coinbase.com/products/BTC-USD/ticker"),
    "Kraken (crypto + forex)": () =>
      getJson("https://api.kraken.com/0/public/Time"),
    "Nasdaq (US stocks)": () =>
      getJson(
        "https://api.nasdaq.com/api/quote/AAPL/info?assetclass=stocks",
        NQ,
      ),
    "Yahoo (global, intraday stocks)": () =>
      getJson(
        "https://query1.finance.yahoo.com/v8/finance/chart/SPY?interval=1d&range=5d",
        YAHOO,
      ),
    "Economic calendar": () =>
      getJson("https://nfs.faireconomy.media/ff_calendar_thisweek.json"),
    ...feeds.probes(),
  };
  const out = {};
  await Promise.all(
    Object.entries(checks).map(async ([name, fn]) => {
      const t = Date.now();
      try {
        await fn();
        out[name] = { ok: true, ms: Date.now() - t };
      } catch (e) {
        out[name] = { ok: false, error: e.message };
      }
    }),
  );
  return out;
}

export { getJson, cached, NQ };
