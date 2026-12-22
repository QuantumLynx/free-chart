// Multi-provider quote router with strict concurrency caps:
//   Slots 1–50:  Finnhub WebSocket (when configured)
//   Slots 51–80: Alpaca WebSocket (when configured)
//   Slots 81+:   Yahoo Finance / Nasdaq REST fallback

import { FinnhubRestClient, FinnhubStream } from "./finnhub.js";
import { finnhubApiKey, hasAlpaca, hasFinnhub } from "../feeds.js";

export const FINNHUB_CAP = 50;
export const ALPACA_CAP = 30;

export class FeedRouter {
  constructor({
    finnhubEnabled = () => hasFinnhub(),
    alpacaEnabled = () => hasAlpaca(),
    getFinnhubKey = () => finnhubApiKey(),
    finnhubStream = null,
    finnhubRest = null,
  } = {}) {
    this.finnhubEnabled = finnhubEnabled;
    this.alpacaEnabled = alpacaEnabled;
    this.getFinnhubKey = getFinnhubKey;
    this.finnhubStream = finnhubStream || new FinnhubStream({ apiKey: "" });
    this.finnhubRest = finnhubRest || new FinnhubRestClient({ apiKey: "" });
    this.lastRouting = new Map();
    this.finnhubSlots = [];
    this.alpacaSlots = [];
    this.overflowSlots = [];
    this.prioritySymbols = [];
  }

  setPrioritySymbols(symbols = []) {
    const seen = new Set();
    const list = [];
    for (const s of symbols) {
      const t = String(s || "").replace(/^US:/i, "").trim().toUpperCase();
      if (t && !seen.has(t)) {
        seen.add(t);
        list.push(t);
      }
    }
    this.prioritySymbols = list;
    return list;
  }

  _syncKeys() {
    const key = this.finnhubEnabled() ? this.getFinnhubKey() : "";
    this.finnhubStream.setApiKey(key);
    this.finnhubRest.setApiKey(key);
  }

  /**
   * Assign US stock/ETF tickers across Finnhub (1-50), Alpaca (51-80), and Yahoo/Nasdaq (81+).
   */
  routeSymbols(symbols = []) {
    this._syncKeys();
    const seen = new Set();
    const tickers = [];
    // Active algo-bot symbols claim priority WS slots ahead of passive watchlist symbols.
    for (const s of [...this.prioritySymbols, ...symbols]) {
      const t = String(s || "").replace(/^US:/i, "").trim().toUpperCase();
      if (t && !seen.has(t)) {
        seen.add(t);
        tickers.push(t);
      }
    }

    const fhOn = Boolean(this.finnhubEnabled());
    const alpOn = Boolean(this.alpacaEnabled());
    const fhCap = fhOn ? FINNHUB_CAP : 0;
    const alpCap = alpOn ? ALPACA_CAP : 0;

    const map = {};
    this.finnhubSlots = [];
    this.alpacaSlots = [];
    this.overflowSlots = [];

    tickers.forEach((t, idx) => {
      const slot = idx + 1;
      let info;
      if (idx < fhCap) {
        info = { slot, source: "Finnhub", mode: "WS" };
        this.finnhubSlots.push(t);
      } else if (idx < fhCap + alpCap) {
        info = { slot, source: "Alpaca", mode: "WS" };
        this.alpacaSlots.push(t);
      } else {
        info = { slot, source: "Yahoo", mode: "REST" };
        this.overflowSlots.push(t);
      }
      map[t] = info;
      this.lastRouting.set(t, info);
    });

    this.finnhubStream.sync(this.finnhubSlots);
    return map;
  }

  getRoute(symbol) {
    const t = String(symbol || "").replace(/^US:/i, "").trim().toUpperCase();
    return this.lastRouting.get(t) || { slot: null, source: "Yahoo", mode: "REST" };
  }

  getStatus() {
    return {
      finnhub: {
        configured: Boolean(this.finnhubEnabled()),
        connected: Boolean(this.finnhubStream.connected),
        slotsUsed: this.finnhubSlots.length,
        cap: FINNHUB_CAP,
      },
      alpaca: {
        configured: Boolean(this.alpacaEnabled()),
        slotsUsed: this.alpacaSlots.length,
        cap: ALPACA_CAP,
      },
      overflowCount: this.overflowSlots.length,
    };
  }
}

export const feedRouter = new FeedRouter();
