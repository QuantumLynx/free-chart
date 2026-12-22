// Zero-dependency Alpaca Trading API adapter (ALPACA_PAPER / ALPACA_LIVE) using native fetch().

import { feedConfig } from "../../feeds.js";

export const ALPACA_HOSTS = {
  ALPACA_PAPER: "https://paper-api.alpaca.markets",
  ALPACA_LIVE: "https://api.alpaca.markets",
};

const normSym = (s) => String(s || "").replace(/^US:/i, "").trim().toUpperCase();

export class AlpacaBroker {
  constructor({
    mode = "ALPACA_PAPER",
    keyId = null,
    secretKey = null,
    fetchFn = globalThis.fetch,
    sleepFn = (ms) => new Promise((r) => setTimeout(r, ms)),
    maxRetries = 2,
    baseBackoffMs = 500,
  } = {}) {
    this.mode = mode === "ALPACA_LIVE" ? "ALPACA_LIVE" : "ALPACA_PAPER";
    this._keyId = keyId;
    this._secretKey = secretKey;
    this.fetchFn = fetchFn;
    this.sleepFn = sleepFn;
    this.maxRetries = maxRetries;
    this.baseBackoffMs = baseBackoffMs;
  }

  _creds() {
    if (this._keyId && this._secretKey) {
      return { keyId: this._keyId, secretKey: this._secretKey };
    }
    const a = feedConfig()?.alpaca;
    if (!a?.keyId || !a?.secretKey) {
      throw new Error("Missing alpaca.keyId / alpaca.secretKey in data/feeds.json");
    }
    return { keyId: a.keyId, secretKey: a.secretKey };
  }

  _baseUrl() {
    return ALPACA_HOSTS[this.mode] || ALPACA_HOSTS.ALPACA_PAPER;
  }

  async _request(method, endpoint, body = null) {
    const { keyId, secretKey } = this._creds();
    const url = `${this._baseUrl()}${endpoint}`;
    const headers = {
      "APCA-API-KEY-ID": keyId,
      "APCA-API-SECRET-KEY": secretKey,
      Accept: "application/json",
      ...(body != null ? { "Content-Type": "application/json" } : {}),
    };

    let attempt = 0;
    while (true) {
      const res = await this.fetchFn(url, {
        method,
        headers,
        body: body != null ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(10_000),
      });

      if (res.status === 429 && attempt < this.maxRetries) {
        const retryAfter = Number(res.headers?.get?.("retry-after"));
        const delay = Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : this.baseBackoffMs * 2 ** attempt;
        attempt += 1;
        await this.sleepFn(delay);
        continue;
      }

      const text = await res.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch { data = text; }

      if (!res.ok) {
        const msg = data?.message || data?.error || `Alpaca HTTP ${res.status}`;
        const err = new Error(msg);
        err.status = res.status;
        err.body = data;
        throw err;
      }
      return data;
    }
  }

  getAccount() {
    return this._request("GET", "/v2/account");
  }

  getPositions() {
    return this._request("GET", "/v2/positions");
  }

  submitOrder({
    symbol,
    qty,
    side,
    type = "market",
    timeInForce = "day",
    limitPrice = null,
    stopLoss = null,
    takeProfit = null,
  }) {
    const payload = {
      symbol: normSym(symbol),
      qty: String(qty),
      side: String(side || "buy").toLowerCase(),
      type: String(type || "market").toLowerCase(),
      time_in_force: timeInForce,
    };
    if (limitPrice != null && payload.type === "limit") {
      payload.limit_price = String(limitPrice);
    }
    if (stopLoss != null || takeProfit != null) {
      payload.order_class = "bracket";
      if (stopLoss != null) payload.stop_loss = { stop_price: String(stopLoss) };
      if (takeProfit != null) payload.take_profit = { limit_price: String(takeProfit) };
    }
    return this._request("POST", "/v2/orders", payload);
  }

  closeAllPositions() {
    return this._request("DELETE", "/v2/positions?cancel_orders=true");
  }
}
