// Finnhub live WebSocket streaming and rate-limited REST quote provider.
// Uses only Node.js built-ins (fetch, WebSocket, EventEmitter).

import { EventEmitter } from "node:events";

const FINNHUB_REST = "https://finnhub.io/api/v1";
const FINNHUB_WS = "wss://ws.finnhub.io";

export const MAX_CALLS_PER_MIN = 55;
const WINDOW_MS = 60_000;
const DEFAULT_CACHE_MS = 3_000;
const COOLDOWN_MS = 60_000;
const TIMEOUT_MS = 8_000;

/**
 * Normalize a Finnhub WS trade item (`{ s, p, t, v }`) into a standard tick.
 */
export function normalizeFinnhubTrade(item) {
  if (!item || !item.s || typeof item.p !== "number") return null;
  const ticker = String(item.s).trim().toUpperCase();
  return {
    symbol: ticker.includes(":") ? ticker : `US:${ticker}`,
    ticker,
    price: item.p,
    volume: typeof item.v === "number" ? item.v : 0,
    time: typeof item.t === "number" ? Math.floor(item.t / 1000) : Math.floor(Date.now() / 1000),
    source: "Finnhub",
    mode: "WS",
  };
}

/**
 * Sliding-window rate-limited Finnhub REST client with short response cache and 429 cooldown.
 */
export class FinnhubRestClient {
  constructor({
    apiKey,
    fetchFn = globalThis.fetch,
    nowFn = () => Date.now(),
    maxPerMin = MAX_CALLS_PER_MIN,
    cacheMs = DEFAULT_CACHE_MS,
    cooldownMs = COOLDOWN_MS,
  } = {}) {
    this.apiKey = apiKey || "";
    this.fetchFn = fetchFn;
    this.nowFn = nowFn;
    this.maxPerMin = maxPerMin;
    this.cacheMs = cacheMs;
    this.cooldownMs = cooldownMs;
    this.callTimes = [];
    this.cache = new Map();
    this.cooldownUntil = 0;
  }

  setApiKey(apiKey) {
    this.apiKey = apiKey || "";
  }

  isCoolingDown() {
    return this.nowFn() < this.cooldownUntil;
  }

  _pruneWindow(now) {
    while (this.callTimes.length && now - this.callTimes[0] >= WINDOW_MS) {
      this.callTimes.shift();
    }
  }

  remainingCalls() {
    const now = this.nowFn();
    this._pruneWindow(now);
    return Math.max(0, this.maxPerMin - this.callTimes.length);
  }

  async getQuote(symbol) {
    if (!this.apiKey) throw new Error("No Finnhub API key configured");
    const ticker = String(symbol || "").replace(/^US:/i, "").trim().toUpperCase();
    if (!ticker) throw new Error("Symbol required");

    const now = this.nowFn();
    const cached = this.cache.get(ticker);
    if (cached && now - cached.at < this.cacheMs) {
      return cached.data;
    }

    if (this.isCoolingDown()) {
      const err = new Error("Finnhub is in 429 cooldown");
      err.status = 429;
      err.rateLimited = true;
      throw err;
    }

    this._pruneWindow(now);
    if (this.callTimes.length >= this.maxPerMin) {
      const err = new Error(`Finnhub REST rate limit (${this.maxPerMin}/min) reached`);
      err.status = 429;
      err.rateLimited = true;
      throw err;
    }

    this.callTimes.push(now);
    const url = `${FINNHUB_REST}/quote?symbol=${encodeURIComponent(ticker)}&token=${encodeURIComponent(this.apiKey)}`;
    const res = await this.fetchFn(url, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    if (res.status === 429) {
      this.cooldownUntil = this.nowFn() + this.cooldownMs;
      const err = new Error("Finnhub returned HTTP 429 (cooldown activated)");
      err.status = 429;
      err.rateLimited = true;
      throw err;
    }
    if (!res.ok) {
      const err = new Error(`Finnhub REST HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }

    const j = await res.json();
    if (!j || typeof j.c !== "number" || j.c <= 0) {
      throw new Error(`Finnhub returned no quote for ${ticker}`);
    }

    const out = {
      price: j.c,
      changePct: typeof j.dp === "number" ? j.dp : j.pc ? ((j.c - j.pc) / j.pc) * 100 : 0,
      high: j.h,
      low: j.l,
      open: j.o,
      prevClose: j.pc,
      time: j.t || Math.floor(now / 1000),
      source: "Finnhub",
      mode: "REST",
    };
    this.cache.set(ticker, { at: now, data: out });
    return out;
  }
}

/**
 * Finnhub WebSocket trade stream with dynamic subscribe/unsubscribe and exponential backoff reconnect.
 */
export class FinnhubStream extends EventEmitter {
  constructor({
    apiKey = "",
    WebSocketCtor = globalThis.WebSocket,
    baseUrl = FINNHUB_WS,
    minBackoffMs = 1000,
    maxBackoffMs = 30_000,
  } = {}) {
    super();
    this.apiKey = apiKey;
    this.WebSocketCtor = WebSocketCtor;
    this.baseUrl = baseUrl;
    this.minBackoffMs = minBackoffMs;
    this.maxBackoffMs = maxBackoffMs;
    this.ws = null;
    this.connected = false;
    this.closed = false;
    this.desired = new Set();
    this.subscribed = new Set();
    this.latest = new Map();
    this.reconnectAttempts = 0;
    this.reconnectTimer = null;
  }

  setApiKey(apiKey) {
    if (this.apiKey === apiKey) return;
    this.apiKey = apiKey || "";
    if (!this.apiKey) this.disconnect();
    else if (this.desired.size && !this.ws) this.connect();
  }

  connect() {
    if (this.closed || !this.apiKey || !this.WebSocketCtor) return;
    if (this.ws && (this.ws.readyState === 0 || this.ws.readyState === 1)) return;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;

    const url = `${this.baseUrl}?token=${encodeURIComponent(this.apiKey)}`;
    const ws = new this.WebSocketCtor(url);
    this.ws = ws;

    const onOpen = () => {
      this.connected = true;
      this.reconnectAttempts = 0;
      this.subscribed.clear();
      for (const sym of this.desired) {
        this._send({ type: "subscribe", symbol: sym });
        this.subscribed.add(sym);
      }
      this.emit("connected");
    };

    const onMessage = (ev) => {
      try {
        const raw = typeof ev === "string" ? ev : ev?.data;
        const msg = JSON.parse(raw);
        if (msg?.type === "trade" && Array.isArray(msg.data)) {
          for (const item of msg.data) {
            const tick = normalizeFinnhubTrade(item);
            if (tick) {
              this.latest.set(tick.ticker, tick);
              this.emit("tick", tick);
            }
          }
        }
      } catch {
        /* ignore malformed WS frames */
      }
    };

    const onClose = () => {
      this.connected = false;
      this.ws = null;
      this.subscribed.clear();
      this.emit("disconnected");
      if (!this.closed && this.desired.size && this.apiKey) {
        this._scheduleReconnect();
      }
    };

    const onError = (err) => {
      this.emit("error", err);
    };

    if (typeof ws.addEventListener === "function") {
      ws.addEventListener("open", onOpen);
      ws.addEventListener("message", onMessage);
      ws.addEventListener("close", onClose);
      ws.addEventListener("error", onError);
    } else {
      ws.onopen = onOpen;
      ws.onmessage = onMessage;
      ws.onclose = onClose;
      ws.onerror = onError;
    }
  }

  _scheduleReconnect() {
    if (this.reconnectTimer || this.closed) return;
    const delay = Math.min(this.maxBackoffMs, this.minBackoffMs * 2 ** this.reconnectAttempts);
    this.reconnectAttempts += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, delay);
    if (typeof this.reconnectTimer.unref === "function") this.reconnectTimer.unref();
  }

  _send(obj) {
    if (this.ws && this.ws.readyState === 1) {
      this.ws.send(JSON.stringify(obj));
    }
  }

  subscribe(symbol) {
    const sym = String(symbol || "").replace(/^US:/i, "").trim().toUpperCase();
    if (!sym) return;
    this.desired.add(sym);
    if (this.connected && !this.subscribed.has(sym)) {
      this._send({ type: "subscribe", symbol: sym });
      this.subscribed.add(sym);
    } else if (!this.ws && this.apiKey && !this.closed) {
      this.connect();
    }
  }

  unsubscribe(symbol) {
    const sym = String(symbol || "").replace(/^US:/i, "").trim().toUpperCase();
    if (!sym) return;
    this.desired.delete(sym);
    if (this.connected && this.subscribed.has(sym)) {
      this._send({ type: "unsubscribe", symbol: sym });
      this.subscribed.delete(sym);
    }
  }

  sync(symbols) {
    const next = new Set(symbols.map((s) => String(s || "").replace(/^US:/i, "").trim().toUpperCase()).filter(Boolean));
    for (const old of [...this.desired]) {
      if (!next.has(old)) this.unsubscribe(old);
    }
    for (const s of next) {
      if (!this.desired.has(s)) this.subscribe(s);
    }
  }

  getLatest(symbol) {
    const sym = String(symbol || "").replace(/^US:/i, "").trim().toUpperCase();
    return this.latest.get(sym) || null;
  }

  disconnect() {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.connected = false;
    this.subscribed.clear();
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
  }

  close() {
    this.closed = true;
    this.desired.clear();
    this.disconnect();
  }
}
