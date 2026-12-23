// Zero-dependency OANDA v20 REST API adapter & ATR-based dynamic position sizing.

import { feedConfig } from "../../feeds.js";

export const OANDA_HOSTS = {
  OANDA_PRACTICE: "https://api-fxpractice.oanda.com",
  OANDA_LIVE: "https://api-fxtrade.oanda.com",
};

export function toOandaInstrument(symbol) {
  const s = String(symbol || "")
    .replace(/^(OANDA|FX):/i, "")
    .replace("/", "")
    .trim()
    .toUpperCase();
  if (s.includes("_")) return s;
  if (s.length === 6) return `${s.slice(0, 3)}_${s.slice(3)}`;
  return s;
}

/**
 * Compute ATR-based position size and trailing stop distance.
 */
export function computeAtrPositionSize({
  equity = 100_000,
  riskPct = 1,
  atr = 0,
  atrMult = 2,
  minQty = 1,
} = {}) {
  if (!(atr > 0) || !(equity > 0) || !(riskPct > 0)) {
    return { qty: minQty, stopDistance: 0 };
  }
  const riskAmount = equity * (riskPct / 100);
  const stopDistance = atr * atrMult;
  const qty = Math.max(minQty, Math.floor(riskAmount / stopDistance));
  return { qty, stopDistance };
}

export class OandaBroker {
  constructor({
    mode = "OANDA_PRACTICE",
    token = null,
    accountId = null,
    fetchFn = globalThis.fetch,
  } = {}) {
    this.mode = mode === "OANDA_LIVE" ? "OANDA_LIVE" : "OANDA_PRACTICE";
    this._token = token;
    this._accountId = accountId;
    this.fetchFn = fetchFn;
  }

  _creds() {
    if (this._token) {
      return { token: this._token, accountId: this._accountId };
    }
    const o = feedConfig()?.oanda;
    if (!o?.token) {
      throw new Error("Missing oanda.token in data/feeds.json");
    }
    if (this.mode === "OANDA_LIVE" && o.account !== "live") {
      throw new Error('OANDA_LIVE requires oanda.account === "live" in data/feeds.json');
    }
    return { token: o.token, accountId: this._accountId || o.accountId || null };
  }

  _baseUrl() {
    return OANDA_HOSTS[this.mode] || OANDA_HOSTS.OANDA_PRACTICE;
  }

  async _request(method, endpoint, body = null) {
    const { token } = this._creds();
    const url = `${this._baseUrl()}${endpoint}`;
    const res = await this.fetchFn(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...(body != null ? { "Content-Type": "application/json" } : {}),
      },
      body: body != null ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });

    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = text; }

    if (!res.ok) {
      const msg = data?.errorMessage || data?.message || `OANDA HTTP ${res.status}`;
      const err = new Error(msg);
      err.status = res.status;
      err.body = data;
      throw err;
    }
    return data;
  }

  async resolveAccountId() {
    const { accountId } = this._creds();
    if (accountId) return accountId;
    const j = await this._request("GET", "/v3/accounts");
    const first = j?.accounts?.[0]?.id;
    if (!first) throw new Error("No OANDA account found for token");
    this._accountId = first;
    return first;
  }

  async getAccount() {
    const id = await this.resolveAccountId();
    return this._request("GET", `/v3/accounts/${encodeURIComponent(id)}/summary`);
  }

  async getPositions() {
    const id = await this.resolveAccountId();
    const j = await this._request("GET", `/v3/accounts/${encodeURIComponent(id)}/openPositions`);
    return j?.positions || [];
  }

  async submitOrder({
    symbol,
    qty,
    side = "buy",
    type = "MARKET",
    trailingStopDistance = null,
    stopLoss = null,
    takeProfit = null,
  }) {
    const id = await this.resolveAccountId();
    const signedUnits = String(side).toLowerCase() === "sell" ? -Math.abs(qty) : Math.abs(qty);
    const order = {
      type: String(type || "MARKET").toUpperCase(),
      instrument: toOandaInstrument(symbol),
      units: String(signedUnits),
      timeInForce: "FOK",
    };
    if (trailingStopDistance != null && trailingStopDistance > 0) {
      order.trailingStopLossOnFill = { distance: String(Number(trailingStopDistance).toFixed(5)) };
    } else if (stopLoss != null) {
      order.stopLossOnFill = { price: String(stopLoss) };
    }
    if (takeProfit != null) {
      order.takeProfitOnFill = { price: String(takeProfit) };
    }
    return this._request("POST", `/v3/accounts/${encodeURIComponent(id)}/orders`, { order });
  }

  async closeAllPositions() {
    const id = await this.resolveAccountId();
    const positions = await this.getPositions();
    const closed = [];
    for (const p of positions) {
      const body = {};
      if (Number(p.long?.units) > 0) body.longUnits = "ALL";
      if (Number(p.short?.units) < 0) body.shortUnits = "ALL";
      if (Object.keys(body).length) {
        closed.push(
          await this._request(
            "PUT",
            `/v3/accounts/${encodeURIComponent(id)}/positions/${encodeURIComponent(p.instrument)}/close`,
            body,
          ),
        );
      }
    }
    return closed;
  }
}
