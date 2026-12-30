// One chart: candles + volume + any number of indicators, drawings, compare symbols, replay and live data.
import { api, fmtPrice, fmtPct, esc, safeColor, ticker, exchange } from "./api.js";
import { BY_ID, compute, periodKey } from "../lib/indicators.js";
import {
  parseTf,
  isIntraday,
  heikinAshi,
  renko,
  lineBreak,
  rangeBars,
  kagi,
  pointFigure,
  barCountdown,
} from "../lib/series.js";
import { DrawingLayer, TOOL_BY_ID, constrain45, snapToOHLC } from "./drawings.js";
import { VolumeProfile, SessionVolumeProfile, RangeVolumeProfile } from "./volume-profile.js";
import { chartLook } from "../lib/look.js";
import { viewRange } from "../lib/view.js";
import { shouldRestoreSmartScale } from "../lib/smart-scale.js";
import { BandFill } from "../lib/band-fill.js";

const LW = window.LightweightCharts;

export const CHART_TYPES = [
  ["candles", "Candles"],
  ["hollow", "Hollow candles"],
  ["bars", "Bars"],
  ["heikin", "Heikin Ashi"],
  ["line", "Line"],
  ["linemarkers", "Line with markers"],
  ["step", "Step line"],
  ["area", "Area"],
  ["baseline", "Baseline"],
  ["columns", "Columns"],
  ["renko", "Renko"],
  ["linebreak", "Line break"],
  ["range", "Range bars"],
  ["kagi", "Kagi"],
  ["pnf", "Point & figure"],
];
// Chart types built from price alone, with no meaningful volume per bar.
const PRICE_ONLY = ["renko", "linebreak", "kagi", "pnf"];
const BINANCE_WS_TF = {
  "1s": "1s",
  "1m": "1m",
  "3m": "3m",
  "5m": "5m",
  "15m": "15m",
  "30m": "30m",
  "1h": "1h",
  "2h": "2h",
  "4h": "4h",
  "6h": "6h",
  "8h": "8h",
  "12h": "12h",
  "1D": "1d",
  "3D": "3d",
  "1W": "1w",
  "1M": "1M",
};
const ICON = {
  gear: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/></svg>',
  eye: '<svg viewBox="0 0 24 24"><path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>',
  x: '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>',
};
const css = (name) =>
  getComputedStyle(document.documentElement).getPropertyValue(name).trim();
let uidSeq = 0;
export const newUid = () =>
  `i${Date.now().toString(36)}${(uidSeq++).toString(36)}`;

// A chart line can't skip a blank point: it joins the neighbours. A segment takes the colour of
// the point it starts from, so hiding a gap means making the point before it transparent and
// parking the gap's points (invisibly) at the next real value.
const CLEAR = "rgba(0,0,0,0)";
function lineData(vals, breaks, timeAt, n) {
  const out = [];
  const next = new Array(vals.length);
  let nv = NaN;
  for (let i = vals.length - 1; i >= 0; i--) { if (Number.isFinite(vals[i])) nv = vals[i]; next[i] = nv; }
  let started = false;
  for (let i = 0; i < vals.length; i++) {
    const v = vals[i], time = timeAt(i);
    if (!Number.isFinite(v)) {
      if (i >= n) continue;
      out.push(started && Number.isFinite(next[i]) ? { time, value: next[i], color: CLEAR } : { time });
      continue;
    }
    started = true;
    const gapAhead = i + 1 < vals.length && (!Number.isFinite(vals[i + 1]) || breaks?.[i + 1]);
    out.push(gapAhead ? { time, value: v, color: CLEAR } : { time, value: v });
  }
  return out;
}
function histData(vals, colors, timeAt, n) {
  const out = [];
  for (let i = 0; i < vals.length; i++) {
    const v = vals[i];
    if (i >= n && !Number.isFinite(v)) continue;
    if (!Number.isFinite(v)) out.push({ time: timeAt(i) });
    else out.push(colors ? { time: timeAt(i), value: v, color: colors[i] } : { time: timeAt(i), value: v });
  }
  return out;
}

// Higher-timeframe values onto chart bars. A chart bar sees a higher-timeframe bar only once that
// bar has finished, except inside the newest one, where it shows the still-forming value (as
// TradingView does in real time).
function mapToChart(res, hb, htf, cb, ctf) {
  const hSec = parseTf(htf).seconds, cSec = parseTf(ctf).seconds;
  const end = (j) => (j + 1 < hb.length ? hb[j + 1].time : hb[j].time + hSec);
  const idx = new Array(cb.length).fill(-1);
  let j = -1;
  for (let i = 0; i < cb.length; i++) {
    const cEnd = cb[i].time + cSec;
    while (j + 1 < hb.length && end(j + 1) <= cEnd) j++;
    idx[i] = j + 1 === hb.length - 1 && cb[i].time >= hb[hb.length - 1].time ? hb.length - 1 : j;
  }
  const out = {};
  for (const [k, v] of Object.entries(res)) {
    if (k === "markers") continue;
    out[k] = Array.isArray(v) && v.length >= hb.length ? idx.map((x) => (x >= 0 ? v[x] : NaN)) : v;
  }
  return out;
}

export class ChartPane {
  constructor(app, el, cfg) {
    this.app = app;
    this.el = el;
    this.cfg = {
      symbol: "BINANCE:BTCUSDT",
      tf: "1D",
      type: "candles",
      indicators: [],
      compare: [],
      log: false,
      ...cfg,
    };
    this.bars = [];
    this.shown = [];
    this.times = [];
    this.indSeries = new Map();
    this.indResults = {};
    this.compareSeries = new Map();
    this.extraMarkers = [];
    this.replay = null;
    this.wmCache = {};
    el.innerHTML =
      '<div class="chart"></div><div class="legend"></div><div class="chart-watermark hidden"></div><div class="pane-msg hidden"></div><div class="bar-countdown hidden"></div><div class="ext-tag hidden"></div><div class="price-guide hidden"></div><button class="price-plus hidden" title="Quick actions at this price">+</button>';
    this.chartEl = el.querySelector(".chart");
    this.legendEl = el.querySelector(".legend");
    this.watermarkEl = el.querySelector(".chart-watermark");
    this.msgEl = el.querySelector(".pane-msg");
    this.countEl = el.querySelector(".bar-countdown");
    this.extEl = el.querySelector(".ext-tag");
    this.guideEl = el.querySelector(".price-guide");
    this.plusEl = el.querySelector(".price-plus");
    this.plusPrice = null;
    this.extQuote = null;
    this.countTimer = setInterval(() => {
      this.tickCountdown();
      this.tickExtended();
    }, 1000);
    this.createChart();
    el.addEventListener("mousedown", () => app.setActive(this), true);
  }

  // ---------- setup ----------
  look() {
    return chartLook(this.app.settings.look, { up: css("--up"), down: css("--down"), bg: css("--bg") });
  }

  themeOptions() {
    const L = this.look();
    return {
      layout: {
        background: { type: "solid", color: L.bg },
        textColor: css("--text"),
        fontSize: 11,
        panes: {
          separatorColor: css("--border"),
          separatorHoverColor: css("--accent-soft"),
          enableResize: true,
        },
      },
      grid: {
        vertLines: { color: css("--grid"), visible: L.vertGrid },
        horzLines: { color: css("--grid"), visible: L.horzGrid },
      },
      rightPriceScale: { borderColor: css("--border") },
      timeScale: { borderColor: css("--border") },
    };
  }

  createChart() {
    this.chart = LW.createChart(this.chartEl, {
      autoSize: true,
      ...this.themeOptions(),
      crosshair: { mode: LW.CrosshairMode.Normal },
      timeScale: {
        borderColor: css("--border"),
        rightOffset: 8,
        timeVisible: true,
        secondsVisible: false,
      },
      localization: { priceFormatter: (p) => fmtPrice(p) },
    });
    this.bindSmartScale();
    this.chart.subscribeCrosshairMove((p) => this.onCrosshair(p));
    this.chart.subscribeClick((p) => {
      if (this.app.tool === "cursor") this.onClick(p);
    });
    // Lightweight Charts drops a second click that lands within 500ms of the first (it waits for a
    // double-click), so drawing tools read native clicks instead.
    this.chartEl.addEventListener("click", (e) => {
      if (this.app.tool === "cursor") return;
      const r = this.chartEl.getBoundingClientRect();
      const x = e.clientX - r.left,
        y = e.clientY - r.top;
      const inPlot =
        x >= 0 &&
        x <= this.chart.timeScale().width() &&
        y >= 0 &&
        y <= this.chart.panes()[0].getHeight();
      this.onClick({
        point: inPlot ? { x, y } : undefined,
        logical: inPlot ? this.chart.timeScale().coordinateToLogical(x) : null,
        paneIndex: 0,
        mods: e,
      });
    });
    this.chartEl.addEventListener("mousemove", (e) => {
      this.mods = e;
      this.updatePricePlus(e);
    }, true);
    this.el.addEventListener("mouseleave", () => {
      this.plusEl?.classList.add("hidden");
      this.guideEl?.classList.add("hidden");
    });
    this.plusEl.onclick = (e) => {
      e.stopPropagation();
      if (Number.isFinite(this.plusPrice))
        this.showQuickMenu(e.clientX, e.clientY, this.plusPrice);
    };
    this.chartEl.addEventListener("mousedown", (e) => this.startDrag(e), true);
    this.chartEl.addEventListener("contextmenu", (e) => this.showContextMenu(e));
    this.chartEl.addEventListener("dblclick", (e) => {
      if (this.app.tool !== "cursor") return;
      if (e.target.closest(".legend, .pane-msg, .replay-bar, .price-plus")) return;
      const rect = this.chartEl.getBoundingClientRect();
      const x = e.clientX - rect.left;
      const y = e.clientY - rect.top;
      const scaleW = this.chart.priceScale("right")?.width?.() || 60;
      if (x >= rect.width - scaleW || y >= rect.height - 28) return;
      this.app.setActive(this);
      // Detect if user double-clicked on a sub-pane (e.g., Volume indicator pane)
      const panes = this.chart.panes?.() || [];
      if (panes.length > 1) {
        let accH = 0;
        let hitPane = 0;
        for (let pi = 0; pi < panes.length; pi++) {
          const ph = panes[pi].getHeight?.() || 0;
          if (y >= accH && y < accH + ph) { hitPane = pi; break; }
          accH += ph;
        }
        if (hitPane > 0 && this.paneOf) {
          const hitUid = Object.keys(this.paneOf).find((uid) => this.paneOf[uid] === hitPane);
          const hitInd = hitUid && this.cfg.indicators.find((i) => i.uid === hitUid);
          if (hitInd) return this.app.openIndicatorSettings(this, hitInd, "style");
        }
      }
      // If built-in volume histogram is shown at the bottom 18% of pane 0, open Volume settings
      const mainH = panes[0]?.getHeight?.() || rect.height;
      if (this.volume && y >= mainH * 0.82 && y < mainH) {
        const volInd = this.cfg.indicators.find((i) => i.id === "volume");
        if (volInd) return this.app.openIndicatorSettings(this, volInd, "style");
      }
      this.app.openSettings("symbol");
    });
    this.drawings = new DrawingLayer(this);
    this.makeMainSeries();
  }

  applyTheme() {
    this.chart.applyOptions(this.themeOptions());
    this.mainType = null;
    this.render(false);
  }

  makeMainSeries() {
    for (const vp of this.vpPrims || []) { try { this.main?.detachPrimitive(vp); } catch { /* gone */ } }
    this.vpPrims = [];
    if (this.main) {
      this.main.detachPrimitive(this.drawings);
      this.chart.removeSeries(this.main);
    }
    if (this.volume) {
      this.chart.removeSeries(this.volume);
      this.volume = null;
    }
    const L = this.look();
    const { up, down } = L,
      accent = css("--accent");
    const t = this.cfg.type;
    const common = { priceLineVisible: L.priceLine, lastValueVisible: true };
    if (t === "bars")
      this.main = this.chart.addSeries(LW.BarSeries, {
        ...common,
        upColor: up,
        downColor: down,
      });
    else if (["line", "linemarkers", "step", "kagi"].includes(t))
      this.main = this.chart.addSeries(LW.LineSeries, {
        ...common,
        color: accent,
        lineWidth: 2,
        lineType: t === "step" || t === "kagi" ? 1 : 0,
        pointMarkersVisible: t === "linemarkers",
      });
    else if (t === "area")
      this.main = this.chart.addSeries(LW.AreaSeries, {
        ...common,
        lineColor: accent,
        topColor: "rgba(41,98,255,0.35)",
        bottomColor: "rgba(41,98,255,0.02)",
        lineWidth: 2,
      });
    else if (t === "baseline")
      this.main = this.chart.addSeries(LW.BaselineSeries, {
        ...common,
        topLineColor: up,
        bottomLineColor: down,
        topFillColor1: "rgba(8,153,129,0.25)",
        topFillColor2: "rgba(8,153,129,0.02)",
        bottomFillColor1: "rgba(242,54,69,0.02)",
        bottomFillColor2: "rgba(242,54,69,0.25)",
      });
    else if (t === "columns")
      this.main = this.chart.addSeries(LW.HistogramSeries, { ...common });
    else if (t === "hollow")
      this.main = this.chart.addSeries(LW.CandlestickSeries, {
        ...common,
        upColor: "rgba(0,0,0,0)",
        downColor: L.body ? down : "rgba(0,0,0,0)",
        borderUpColor: L.borderUp,
        borderDownColor: L.borderDown,
        wickUpColor: L.wickUp,
        wickDownColor: L.wickDown,
        borderVisible: true,
        wickVisible: L.wicks,
      });
    else
      this.main = this.chart.addSeries(LW.CandlestickSeries, {
        ...common,
        upColor: L.body ? up : "rgba(0,0,0,0)",
        downColor: L.body ? down : "rgba(0,0,0,0)",
        borderVisible: L.borders,
        borderUpColor: L.borderUp,
        borderDownColor: L.borderDown,
        wickVisible: L.wicks,
        wickUpColor: L.wickUp,
        wickDownColor: L.wickDown,
      });
    this.main.attachPrimitive(this.drawings);
    this.markers = LW.createSeriesMarkers(this.main, []);
    this.mainType = t;
    if (
      !PRICE_ONLY.includes(t) &&
      this.app.settings.volume !== false
    ) {
      this.volume = this.chart.addSeries(LW.HistogramSeries, {
        priceScaleId: "vol",
        priceFormat: { type: "volume" },
        lastValueVisible: false,
        priceLineVisible: false,
      });
      this.chart
        .priceScale("vol")
        .applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    }
  }

  // ---------- time helpers (drawings, legend, markers all go through these) ----------
  get shift() {
    if (!isIntraday(this.cfg.tf)) return 0;
    const tz = this.look().timezone;
    if (tz === "UTC" || (tz === "local" && this.app.settings.utc)) return 0;
    if (tz === "local") return -new Date().getTimezoneOffset() * 60;
    try {
      const now = new Date();
      const utc = new Date(now.toLocaleString("en-US", { timeZone: "UTC" }));
      const zoned = new Date(now.toLocaleString("en-US", { timeZone: tz }));
      return Math.round((zoned - utc) / 1000);
    } catch {
      return -new Date().getTimezoneOffset() * 60;
    }
  }
  get step() {
    return this.times.length > 1
      ? this.times.at(-1) - this.times.at(-2)
      : parseTf(this.cfg.tf).seconds;
  }
  toChart(t) {
    return t + this.shift;
  }

  logicalOf(utc) {
    const T = this.times,
      t = utc + this.shift,
      n = T.length;
    if (!n) return null;
    if (t <= T[0]) return (t - T[0]) / this.step;
    if (t >= T[n - 1]) return n - 1 + (t - T[n - 1]) / this.step;
    let lo = 0,
      hi = n - 1;
    while (hi - lo > 1) {
      const m = (lo + hi) >> 1;
      if (T[m] <= t) lo = m;
      else hi = m;
    }
    return lo + (t - T[lo]) / (T[hi] - T[lo]);
  }

  timeOfLogical(l) {
    const T = this.times,
      n = T.length;
    if (!n) return null;
    let t;
    if (l <= 0) t = T[0] + l * this.step;
    else if (l >= n - 1) t = T[n - 1] + (l - (n - 1)) * this.step;
    else {
      const i = Math.floor(l);
      t = T[i] + (l - i) * (T[i + 1] - T[i]);
    }
    return t - this.shift;
  }

  timeToX(utc) {
    const l = this.logicalOf(utc);
    return l == null ? null : this.chart.timeScale().logicalToCoordinate(l);
  }

  formatPrice(v) {
    return fmtPrice(v);
  }

  // Zooming or panning the time axis turns smart scale back on, so the price
  // axis refits to the bars on screen. Dragging the price axis keeps that manual range.
  bindSmartScale() {
    this.smartScaleRange = null;
    this.smartScaleBars = 0;
    this.priceAxisDragging = false;
    const overPriceAxis = (e) => {
      const r = this.chartEl.getBoundingClientRect();
      const scaleW = this.chart.priceScale("right")?.width?.() || 60;
      return e.clientX - r.left >= r.width - scaleW;
    };
    this.chartEl.addEventListener("mousedown", (e) => {
      if (e.button === 0 && overPriceAxis(e)) this.priceAxisDragging = true;
    }, true);
    this.onSmartScaleMouseUp = () => { this.priceAxisDragging = false; };
    window.addEventListener("mouseup", this.onSmartScaleMouseUp);
    this.chart.timeScale().subscribeVisibleLogicalRangeChange((range) => {
      const bars = this.bars?.length || 0;
      const restore = shouldRestoreSmartScale(this.smartScaleRange, range, {
        draggingPriceAxis: this.priceAxisDragging,
        barsChanged: this.smartScaleBars > 0 && bars !== this.smartScaleBars,
      });
      this.smartScaleRange = range ? { from: range.from, to: range.to } : null;
      this.smartScaleBars = bars;
      if (!restore) return;
      const scale = this.chart.priceScale("right");
      if (scale.options?.().autoScale === false) scale.applyOptions({ autoScale: true });
    });
  }

  resetChart() {
    this.chart.priceScale("right").applyOptions({ autoScale: true });
    this.render(true);
  }

  async setDateRange(key) {
    if (!this.shown.length) return;
    if (key === "ALL") {
      this.chart.timeScale().fitContent();
      return;
    }
    if (key === "1D" && !isIntraday(this.cfg.tf)) {
      this.cfg.tf = "5m";
      this.app.syncToolbar?.();
      await this.load();
    } else if (key === "5D" && !isIntraday(this.cfg.tf)) {
      this.cfg.tf = "15m";
      this.app.syncToolbar?.();
      await this.load();
    } else if (!["1D", "5D"].includes(key) && isIntraday(this.cfg.tf)) {
      this.cfg.tf = "1D";
      this.app.syncToolbar?.();
      await this.load();
    }
    if (!this.shown.length) return;
    const last = this.shown.at(-1).time;
    const nowD = new Date(last * 1000);
    let from;
    if (key === "1D") from = last - 86400;
    else if (key === "5D") from = last - 5 * 86400;
    else if (key === "1M") from = last - 30 * 86400;
    else if (key === "3M") from = last - 90 * 86400;
    else if (key === "6M") from = last - 182 * 86400;
    else if (key === "YTD") from = Math.floor(Date.UTC(nowD.getUTCFullYear(), 0, 1) / 1000);
    else if (key === "1Y") from = last - 365 * 86400;
    else if (key === "5Y") from = last - 5 * 365 * 86400;
    else return this.chart.timeScale().fitContent();

    this.applyTimeWindow(from, last);
  }

  async setCustomRange(fromSec, toSec) {
    if (isIntraday(this.cfg.tf) && toSec - fromSec > 45 * 86400) {
      this.cfg.tf = "1D";
      this.app.syncToolbar?.();
      await this.load();
    }
    this.applyTimeWindow(fromSec, toSec);
  }

  applyTimeWindow(fromSec, toSec) {
    if (!this.shown.length) return;
    let fromIdx = this.shown.findIndex((b) => b.time >= fromSec);
    if (fromIdx < 0) fromIdx = 0;
    let toIdx = this.shown.length - 1;
    for (let i = this.shown.length - 1; i >= 0; i--) {
      if (this.shown[i].time <= toSec) {
        toIdx = i;
        break;
      }
    }
    if (toIdx <= fromIdx) {
      fromIdx = Math.max(0, toIdx - 10);
    }
    this.chart.timeScale().setVisibleLogicalRange({
      from: Math.max(-2, fromIdx - 1),
      to: toIdx + 2,
    });
  }

  // Centre the view on a UTC time, keeping the current zoom (bars on screen).
  goToTime(utcSec) {
    const l = this.logicalOf(utcSec);
    if (l == null) return;
    const ts = this.chart.timeScale();
    const r = ts.getVisibleLogicalRange();
    const half = r ? Math.max(5, (r.to - r.from) / 2) : 60;
    ts.setVisibleLogicalRange({ from: l - half, to: l + half });
  }

  // Extended-hours price (pre/post market) for this pane's symbol, shown as a tag on the price scale.
  setExtended(quote) {
    const ok = quote && quote.prePrice != null && quote.price != null && quote.prePrice !== quote.price;
    this.extQuote = ok ? { symbol: this.cfg.symbol, price: quote.prePrice, label: quote.preSession === "post" ? "Post" : "Pre" } : null;
    this.tickExtended();
  }

  tickExtended() {
    if (!this.extEl) return;
    const q = this.extQuote;
    if (!q || !this.main || q.symbol !== this.cfg.symbol || this.replay) return this.extEl.classList.add("hidden");
    let y = this.main.priceToCoordinate(q.price);
    const lastClose = this.shown.at(-1)?.close;
    const yLast = lastClose != null ? this.main.priceToCoordinate(lastClose) : null;
    if (y == null || y < 0 || y > this.chart.panes()[0].getHeight() - 10) return this.extEl.classList.add("hidden");
    // Keep the two tags apart: push the extended tag away from the regular last-price tag.
    const H = 16;
    if (yLast != null && Math.abs(y - yLast) < H) y = y < yLast ? yLast - H : yLast + H;
    const L = this.look();
    this.extEl.textContent = `${q.label} ${this.formatPrice(q.price)}`;
    this.extEl.style.top = `${y - H / 2}px`;
    this.extEl.style.width = `${this.chart.priceScale("right").width()}px`;
    this.extEl.style.background = L.ext || "#9c27b0";
    this.extEl.classList.remove("hidden");
  }

  updatePricePlus(e) {
    if (!this.plusEl || !this.bars.length || !this.main) return;
    const rect = this.chartEl.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    const pw = this.chart.priceScale("right")?.width?.() || 66;
    const overPriceBar = x >= rect.width - pw - 36 && x <= rect.width;
    const p = this.main.coordinateToPrice(y);
    if (!overPriceBar || !Number.isFinite(p) || y < 8 || y > rect.height - 28) {
      this.plusEl.classList.add("hidden");
      this.guideEl?.classList.add("hidden");
      return;
    }
    this.plusPrice = p;
    this.plusEl.style.top = `${y}px`;
    this.plusEl.style.right = `${pw + 6}px`;
    this.plusEl.classList.remove("hidden");
    if (this.guideEl) {
      this.guideEl.style.top = `${y}px`;
      this.guideEl.style.right = `${pw}px`;
      this.guideEl.classList.remove("hidden");
    }
  }

  showQuickMenu(x, y, price) {
    document.querySelector(".chart-ctx")?.remove();
    const hasPrice = Number.isFinite(price);
    const symName = ticker(this.cfg.symbol);
    const pStr = hasPrice ? fmtPrice(price) : "";
    const activeInds = (this.cfg.indicators || []).filter(
      (ind) => !ind.hidden && ind.id !== "custom:watermark" && BY_ID[ind.id]?.outputs?.length,
    );
    const indBtns = activeInds
      .slice(0, 3)
      .map((ind) => {
        const def = BY_ID[ind.id];
        const short = /\(([^)]+)\)$/.exec(def.name)?.[1].split(" / ")[0] || def.name;
        return `<button data-act="ind-alert" data-uid="${esc(ind.uid)}">Add alert on ${esc(short)} at ${esc(pStr)}</button>`;
      })
      .join("");
    const menu = document.createElement("div");
    menu.className = "chart-ctx";
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    const selDraw = this.drawings?.selected;
    const curW = Number(selDraw?.width) || 1.5;
    const curS = selDraw?.style || "solid";
    const drawHtml = selDraw
      ? `<div class="ctx-colors"><span class="muted" style="font-size:11px;margin-right:2px">Color</span>${["#2962ff", "#26a69a", "#ef5350", "#ff9800", "#ab47bc", "#ffffff"].map((c) => `<button class="ctx-swatch" data-color="${c}" style="background:${c}" title="${c}"></button>`).join("")}<input type="color" class="obj-color" id="ctxColor" value="${esc(selDraw.color || "#2962ff")}" title="Custom color"></div><div class="ctx-pills"><span class="muted" style="font-size:11px;margin-right:2px">Width</span>${[1, 2, 3, 4].map((w) => `<button data-w="${w}" class="${Math.round(curW) === w || (w === 1 && curW === 1.5) ? "on" : ""}">${w}px</button>`).join("")}</div><div class="ctx-pills"><span class="muted" style="font-size:11px;margin-right:2px">Style</span>${[["solid", "Solid"], ["dashed", "Dashed"], ["dotted", "Dotted"]].map(([k, l]) => `<button data-st="${k}" class="${curS === k ? "on" : ""}">${l}</button>`).join("")}</div><button data-act="del-draw">Delete selected drawing</button><div class="ctx-sep"></div>`
      : "";
    menu.innerHTML = `${drawHtml}${
      hasPrice
        ? `<button data-act="alert">Add alert on ${esc(symName)} at ${esc(pStr)}</button>${indBtns}<div class="ctx-sep"></div><button data-act="hline">Draw horizontal line at ${esc(pStr)}</button><div class="ctx-sep"></div>`
        : ""
    }<button data-act="reset">Reset chart</button><button data-act="fit">Fit all bars</button><div class="ctx-sep"></div><button data-act="settings">Settings…</button>`;
    document.body.appendChild(menu);
    const r = menu.getBoundingClientRect();
    if (r.right > window.innerWidth) menu.style.left = `${Math.max(4, x - r.width)}px`;
    if (r.bottom > window.innerHeight) menu.style.top = `${Math.max(4, y - r.height)}px`;
    const close = () => {
      menu.remove();
      window.removeEventListener("mousedown", onOut, true);
      window.removeEventListener("keydown", onKey);
    };
    const onOut = (ev) => { if (!menu.contains(ev.target)) close(); };
    const onKey = (ev) => { if (ev.key === "Escape") close(); };
    window.addEventListener("mousedown", onOut, true);
    window.addEventListener("keydown", onKey);
    const ctxCol = menu.querySelector("#ctxColor");
    if (ctxCol && selDraw) {
      ctxCol.oninput = (ev) => {
        selDraw.color = ev.target.value;
        this.drawings.update();
        this.app.saveDrawings(this.cfg.symbol, this.drawings.items);
      };
    }
    menu.onclick = (ev) => {
      const sw = ev.target.closest("[data-color]");
      if (sw && selDraw) {
        selDraw.color = sw.dataset.color;
        this.drawings.update();
        this.app.saveDrawings(this.cfg.symbol, this.drawings.items);
        return close();
      }
      const wBtn = ev.target.closest("[data-w]");
      if (wBtn && selDraw) {
        selDraw.width = Number(wBtn.dataset.w);
        this.drawings.update();
        this.app.saveDrawings(this.cfg.symbol, this.drawings.items);
        return close();
      }
      const stBtn = ev.target.closest("[data-st]");
      if (stBtn && selDraw) {
        selDraw.style = stBtn.dataset.st;
        this.drawings.update();
        this.app.saveDrawings(this.cfg.symbol, this.drawings.items);
        return close();
      }
      const btn = ev.target.closest("[data-act]");
      if (!btn) return;
      const act = btn.dataset.act;
      close();
      if (act === "del-draw" && selDraw) {
        this.drawings.items = this.drawings.items.filter((d) => d !== selDraw);
        this.drawings.selected = null;
        this.drawings.update();
        this.app.saveDrawings(this.cfg.symbol, this.drawings.items);
      } else if (act === "alert" && hasPrice) {
        this.app.setActive(this);
        this.app.panels.openAlertDialog({
          rules: [{ left: { kind: "price", field: "close" }, op: "crosses", right: { kind: "value", v: Number(price.toPrecision(8)) } }],
        });
      } else if (act === "ind-alert" && hasPrice) {
        const ind = this.cfg.indicators.find((i) => i.uid === btn.dataset.uid);
        const def = ind && BY_ID[ind.id];
        const outKey = def?.outputs?.[0]?.key;
        if (ind && outKey) {
          this.app.setActive(this);
          this.app.panels.openAlertDialog({
            rules: [{ left: { kind: "ind", id: ind.id, params: ind.params || {}, output: outKey }, op: "crosses", right: { kind: "value", v: Number(price.toPrecision(8)) } }],
          });
        }
      } else if (act === "hline" && hasPrice) {
        this.drawings.items.push({
          type: "hline",
          points: [{ time: this.bars.at(-1)?.time || 0, price: Number(price.toPrecision(8)) }],
          color: "#2962ff",
        });
        this.drawings.update();
        this.app.saveDrawings(this.cfg.symbol, this.drawings.items);
      } else if (act === "reset") {
        this.resetChart();
      } else if (act === "fit") {
        this.chart.priceScale("right").applyOptions({ autoScale: true });
        this.chart.timeScale().fitContent();
      } else if (act === "settings") {
        this.app.setActive(this);
        this.app.openSettings("symbol");
      }
    };
  }

  showContextMenu(e) {
    e.preventDefault();
    const rect = this.chartEl.getBoundingClientRect();
    const price = this.main?.coordinateToPrice(e.clientY - rect.top);
    this.showQuickMenu(e.clientX, e.clientY, price);
  }

  // ---------- data ----------
  async load({ keepView = false } = {}) {
    const token = (this.loadToken = {});
    this.stopLive();
    this.showMsg(`Loading ${ticker(this.cfg.symbol)}…`);
    try {
      const limit = this.app.settings.bars || 3000;
      const r = await api.candles(this.cfg.symbol, this.cfg.tf, limit);
      if (token !== this.loadToken) return;
      this.cfg.symbol = r.symbol;
      this.provider = r.provider;
      this.notes = r.notes || [];
      this.bars = r.candles;
      this.mtf = {};
      this.replay = null;
      this.el.querySelector(".replay-bar")?.remove();
      this.drawings.setItems(this.app.getDrawings(r.symbol));
      this.showMsg(
        this.bars.length ? "" : "No data for this symbol and timeframe.",
      );
      await this.loadCompare();
      this.render(!keepView);
      this.loadWatermarkData(r.symbol, token);
      this.startLive();
      this.app.onPaneLoaded(this);
    } catch (e) {
      if (token !== this.loadToken) return;
      this.bars = [];
      this.render(true);
      this.showMsg(
        `Couldn't load ${esc(this.cfg.symbol)} on ${esc(this.cfg.tf)}.\n${esc(e.message)}`,
      );
    }
  }

  async loadCompare() {
    this.compareData = {};
    await Promise.all(
      this.cfg.compare.map(async (sym) => {
        try {
          this.compareData[sym] = (
            await api.candles(sym, this.cfg.tf, this.app.settings.bars || 3000)
          ).candles;
        } catch {
          this.compareData[sym] = [];
        }
      }),
    );
  }

  showMsg(text) {
    this.msgEl.classList.toggle("hidden", !text);
    this.msgEl.innerHTML = esc(text).replace(/\n/g, "<br>");
  }

  visibleBars() {
    const raw = this.replay
      ? this.bars.slice(0, this.replay.index + 1)
      : this.bars;
    switch (this.cfg.type) {
      case "heikin":
        return heikinAshi(raw);
      case "renko":
        return renko(raw);
      case "linebreak":
        return lineBreak(raw);
      case "range":
        return rangeBars(raw);
      case "kagi":
        return kagi(raw);
      case "pnf":
        return pointFigure(raw);
      default:
        return raw;
    }
  }

  pointFor(b, prev = null) {
    const time = this.toChart(b.time);
    switch (this.mainType) {
      case "line":
      case "linemarkers":
      case "step":
      case "area":
      case "baseline":
        return { time, value: b.close };
      case "kagi":
        return { time, value: b.close, color: b.color };
      case "columns":
        return {
          time,
          value: b.close,
          color: b.close >= b.open ? this.lookNow.up : this.lookNow.down,
        };
      default: {
        const c = this.barColorAt?.get(b.time);
        if (c) {
          return { time, open: b.open, high: b.high, low: b.low, close: b.close, ...(this.mainType === "bars" ? { color: c } : { color: c, borderColor: c, wickColor: c }) };
        }
        if (this.lookNow?.colorBasedOnPrevClose && prev) {
          const isUp = b.close >= prev.close;
          const L = this.lookNow;
          if (this.mainType === "bars") {
            return { time, open: b.open, high: b.high, low: b.low, close: b.close, color: isUp ? L.up : L.down };
          }
          const bodyCol = this.mainType === "hollow"
            ? (isUp ? "rgba(0,0,0,0)" : (L.body ? L.down : "rgba(0,0,0,0)"))
            : (L.body ? (isUp ? L.up : L.down) : "rgba(0,0,0,0)");
          return {
            time,
            open: b.open,
            high: b.high,
            low: b.low,
            close: b.close,
            color: bodyCol,
            borderColor: isUp ? L.borderUp : L.borderDown,
            wickColor: isUp ? L.wickUp : L.wickDown,
          };
        }
        return { time, open: b.open, high: b.high, low: b.low, close: b.close };
      }
    }
  }

  volPoint(b) {
    return {
      time: this.toChart(b.time),
      value: b.volume || 0,
      color: (b.close >= b.open ? this.lookNow.up : this.lookNow.down) + "73",
    };
  }

  render(resetView) {
    this.lookNow = this.look();
    const prevRange = this.chart.timeScale().getVisibleLogicalRange();
    const atEnd =
      prevRange && this.shown.length && prevRange.to >= this.shown.length - 3;
    if (
      this.mainType !== this.cfg.type ||
      !!this.volume !==
      (!PRICE_ONLY.includes(this.cfg.type) &&
        this.app.settings.volume !== false)
    )
      this.makeMainSeries();
    this.shown = this.visibleBars();
    this.times = this.shown.map((b) => this.toChart(b.time));
    const last = this.shown.at(-1)?.close || 1;
    const autoPrec = last >= 100 ? 2 : last >= 1 ? 4 : last >= 0.01 ? 6 : 8;
    const precision = this.lookNow.precision !== "default" ? Number(this.lookNow.precision) : autoPrec;
    this.main.applyOptions({
      priceFormat: { type: "price", precision, minMove: 1 / 10 ** precision },
    });
    if (this.cfg.type === "baseline" && this.shown.length)
      this.main.applyOptions({
        baseValue: {
          type: "price",
          price: this.shown[Math.max(0, this.shown.length - 150)].close,
        },
      });
    this.main.setData(this.shown.map((b, idx) => this.pointFor(b, idx > 0 ? this.shown[idx - 1] : null)));
    this.volume?.setData(this.shown.map((b) => this.volPoint(b)));
    this.chart.applyOptions({
      timeScale: {
        timeVisible: isIntraday(this.cfg.tf),
        secondsVisible: parseTf(this.cfg.tf).seconds < 60,
      },
    });
    this.chart.priceScale("right").applyOptions({
      mode: this.cfg.compare.length
        ? LW.PriceScaleMode.Percentage
        : this.cfg.log
          ? LW.PriceScaleMode.Logarithmic
          : LW.PriceScaleMode.Normal,
    });
    this.renderCompare();
    this.renderIndicators();
    this.drawings.update();
    const centre = this.app.settings.centreLast || 0;
    if (this.shown.length && (resetView || this.replay || atEnd))
      this.chart.timeScale().setVisibleLogicalRange(
        viewRange(this.shown.length, {
          reset: resetView,
          width: prevRange ? prevRange.to - prevRange.from : 160,
          centre,
        }),
      );
    this.updateLegend();
    this.updateWatermark();
  }

  async loadWatermarkData(symbol, token) {
    const cache = (this.wmCache[symbol] ||= {});
    if (this.cfg.tf === "1D") {
      cache.dailyBars = this.bars;
    } else if (!cache.dailyBars) {
      api
        .candles(symbol, "1D", 300)
        .then((res) => {
          cache.dailyBars = res.candles || [];
          if (token === this.loadToken) this.updateWatermark();
        })
        .catch(() => { });
    }
    if (!cache.metaLoaded) {
      cache.metaLoaded = true;
      api
        .get(`/api/financials?symbol=${encodeURIComponent(symbol)}`)
        .then((fin) => {
          const stats = Object.fromEntries(
            (fin?.stats || []).map((s) => [s.label, s.value]),
          );
          cache.meta = {
            marketCap: stats["Market Cap"] || "",
            sector: stats["Sector"] || "",
            industry: stats["Industry"] || "",
            nextEarnings: fin?.nextEarnings || "",
          };
          if (token === this.loadToken) this.updateWatermark();
        })
        .catch(() => { });
    }
  }

  updateWatermark() {
    if (!this.watermarkEl) return;
    const wmInd = this.cfg.indicators.find(
      (x) => x.id === "custom:watermark" && !x.hidden,
    );
    if (!wmInd || !this.bars.length) {
      this.watermarkEl.classList.add("hidden");
      return;
    }
    const p = wmInd.params || {};
    const pos = String(p.position || "Middle").toLowerCase();
    this.watermarkEl.classList.remove("wm-left", "wm-middle", "wm-right");
    this.watermarkEl.classList.add(pos === "left" ? "wm-left" : pos === "right" ? "wm-right" : "wm-middle");
    const maPeriod = Number(p.maPeriod) || 150;
    const showMA = p.showMA !== "No";
    const showATR = p.showATR !== "No";
    const atrRed = Number.isFinite(Number(p.atrRed)) ? Number(p.atrRed) : 6.0;
    const atrYellow = Number.isFinite(Number(p.atrYellow)) ? Number(p.atrYellow) : 3.0;

    const sym = this.cfg.symbol;
    const cache = this.wmCache[sym] || {};
    const dailyBars = this.cfg.tf === "1D" ? this.bars : cache.dailyBars;
    const lastClose = this.bars.at(-1)?.close;
    const lines = [];

    const cap = cache.meta?.marketCap ? ` (${cache.meta.marketCap})` : "";
    lines.push(`<div class="wm-sym">${esc(ticker(sym))}, ${esc(this.cfg.tf)}${esc(cap)}</div>`);

    const secInd = [cache.meta?.sector, cache.meta?.industry].filter(Boolean).join(", ");
    if (secInd) lines.push(`<div>${esc(secInd)}</div>`);

    if (showATR && dailyBars?.length >= 15) {
      const atrSeries = compute("atr", dailyBars, { length: 14 });
      const atrVal = atrSeries?.value?.at(-1);
      const dClose = dailyBars.at(-1)?.close;
      if (Number.isFinite(atrVal) && Number.isFinite(dClose) && dClose > 0) {
        const atrPct = (atrVal / dClose) * 100;
        const emoji = atrPct >= atrRed ? "🔴" : atrPct >= atrYellow ? "🟡" : "🟢";
        lines.push(`<div>ATR (Daily): ${atrVal.toFixed(2)} (${atrPct.toFixed(2)}%) ${emoji}</div>`);
      }
    }

    if (showMA && dailyBars?.length >= maPeriod && Number.isFinite(lastClose)) {
      const maSeries = compute("sma", dailyBars, { length: maPeriod, source: "close" });
      const dailyMA = maSeries?.value?.at(-1);
      if (Number.isFinite(dailyMA)) {
        const above = lastClose > dailyMA;
        lines.push(
          `<div>${above ? `Above Daily ${maPeriod} MA 🟢` : `Below Daily ${maPeriod} MA 🔴`}</div>`,
        );
      }
    }

    if (cache.meta?.nextEarnings) {
      lines.push(`<div>Earnings: ${esc(cache.meta.nextEarnings)}</div>`);
    }

    this.watermarkEl.innerHTML = lines.join("");
    this.watermarkEl.classList.remove("hidden");
  }

  renderCompare() {
    for (const s of this.compareSeries.values()) this.chart.removeSeries(s);
    this.compareSeries.clear();
    const palette = ["#ff9800", "#e91e63", "#00bcd4", "#8bc34a", "#9c27b0"];
    this.cfg.compare.forEach((sym, k) => {
      const data = (this.compareData?.[sym] || []).filter(
        (b) => !this.replay || b.time <= this.shown.at(-1)?.time,
      );
      const s = this.chart.addSeries(LW.LineSeries, {
        color: palette[k % palette.length],
        lineWidth: 2,
        priceLineVisible: false,
        title: ticker(sym),
      });
      s.setData(
        data.map((b) => ({ time: this.toChart(b.time), value: b.close })),
      );
      this.compareSeries.set(sym, s);
    });
  }

  // Indicator values for one instance: on the chart's bars, on another indicator's output
  // (source "ind:<uid>:<output>"), or on a higher timeframe mapped back without look-ahead.
  computeIndicator(ind, bars) {
    const src = String(ind.params?.source || "");
    if (ind.tf && ind.tf !== this.cfg.tf) {
      const h = this.mtf[ind.tf];
      if (!h) { this.loadMtf(ind.tf); return { pending: true }; }
      if (h.error) return { error: h.error };
      let hb = h.bars;
      if (this.replay && bars.length) {
        // replay: only higher-timeframe bars that had finished by the replayed bar
        const cEnd = bars.at(-1).time + parseTf(this.cfg.tf).seconds, hs = parseTf(ind.tf).seconds;
        hb = hb.filter((x, j) => (j + 1 < hb.length ? hb[j + 1].time : x.time + hs) <= cEnd);
      }
      if (!hb.length) return {};
      const res = compute(ind.id, hb, src.startsWith("ind:") ? { ...ind.params, source: "close" } : ind.params);
      return mapToChart(res, hb, ind.tf, bars, this.cfg.tf);
    }
    if (src.startsWith("ind:")) {
      const [, uid, key] = src.split(":");
      const vals = this.indResults[uid]?.[key];
      if (!Array.isArray(vals)) return { error: "Its source indicator is missing" };
      const synth = bars.map((x, i) => { const v = vals[i]; return { ...x, open: v, high: v, low: v, close: v }; });
      return compute(ind.id, synth, { ...ind.params, source: "close" });
    }
    return compute(ind.id, bars, ind.params);
  }

  async loadMtf(tf) {
    this.mtfLoading ||= {};
    if (this.mtfLoading[tf]) return;
    this.mtfLoading[tf] = true;
    try {
      if (parseTf(tf).seconds < parseTf(this.cfg.tf).seconds) throw new Error(`Pick a timeframe at or above the chart's (${this.cfg.tf})`);
      const r = await api.candles(this.cfg.symbol, tf, 2000);
      this.mtf[tf] = { bars: r.candles, at: Date.now() };
    } catch (e) {
      this.mtf[tf] = { error: e.message, at: Date.now() };
    }
    delete this.mtfLoading[tf];
    this.render(false);
  }

  renderIndicators() {
    for (const list of this.indSeries.values())
      for (const s of list) {
        try { this.chart.removeSeries(s); } catch { /* already gone */ }
      }
    this.indSeries.clear();
    for (const vp of this.vpPrims || []) { try { this.main.detachPrimitive(vp); } catch { /* gone with the series */ } }
    this.vpPrims = [];
    while (this.chart.panes().length > 1) this.chart.removePane(this.chart.panes().length - 1);
    this.indResults = {};
    this.mtf ||= {};
    this.updateWatermark();
    const bars = this.shown, n = bars.length;
    const timeAt = (i) => (i < n ? this.times[i] : this.times[n - 1] + (i - n + 1) * this.step);
    // indicators built on another indicator's output go after their source
    const byUid = new Map(this.cfg.indicators.map((x) => [x.uid, x]));
    const depth = (x, seen = new Set()) => {
      const src = String(x.params?.source || "");
      if (!src.startsWith("ind:") || seen.has(x.uid)) return 0;
      seen.add(x.uid);
      const parent = byUid.get(src.split(":")[1]);
      return parent ? 1 + depth(parent, seen) : 0;
    };
    const ordered = [...this.cfg.indicators].sort((x, y) => depth(x) - depth(y));
    let paneIdx = 0;
    const paneOf = {};
    const markers = [];
    const barColorAt = new Map();
    for (const ind of ordered) {
      const def = BY_ID[ind.id];
      if (!def) continue;
      let res;
      try { res = n ? this.computeIndicator(ind, bars) : {}; } catch (e) { res = { error: e.message }; }
      this.indResults[ind.uid] = res;
      if (ind.hidden || !n) continue;
      if (res.markers && !ind.tf) markers.push(...res.markers);
      if (Array.isArray(res.barColors) && !ind.tf)
        res.barColors.forEach((c, i) => c && i < n && barColorAt.set(bars[i].time, c));
      if (res.volumeProfile) {
        const vp = new VolumeProfile(this, res.volumeProfile);
        this.main.attachPrimitive(vp);
        this.vpPrims.push(vp);
      }
      if (res.rangeProfile) {
        const rp = new RangeVolumeProfile(this, res.rangeProfile);
        this.main.attachPrimitive(rp);
        this.vpPrims.push(rp);
      }
      if (res.sessionProfile) {
        const sp = new SessionVolumeProfile(this, res.sessionProfile);
        sp.keyOf = periodKey;
        sp.tfSeconds = parseTf(this.cfg.tf).seconds;
        this.main.attachPrimitive(sp);
        this.vpPrims.push(sp);
      }
      const outs = def.outputs.filter((o) => Array.isArray(res[o.key]));
      if (!outs.length) continue;
      const src = String(ind.params?.source || "");
      const parentPane = src.startsWith("ind:") ? paneOf[src.split(":")[1]] : undefined;
      const pane = parentPane !== undefined ? parentPane : def.overlay ? 0 : ++paneIdx;
      paneOf[ind.uid] = pane;
      this.paneOf = paneOf;
      const showPriceLabel =
        ind.priceLabel !== undefined ? Boolean(ind.priceLabel) : (pane > 0 || ind.id === "sma");
      const short = /\(([^)]+)\)$/.exec(def.name)?.[1].split(" / ")[0] || def.name;
      const lenParam = ind.params?.length ?? def.inputs?.find((x) => x.key === "length")?.default;
      const singleTitle = lenParam != null ? `${short} ${lenParam}` : short;
      const st = ind.style || {};
      const list = [];
      for (const out of outs) {
        if (ind.id === "volume" && out.key === "value" && st.showVolume === false) continue;
        if (ind.id === "volume" && out.key === "ma" && st.showMA === false) continue;
        const color = (ind.id === "volume" && out.key === "ma" && st.maColor) || ind.colors?.[out.key] || out.color;
        const volPrec = ind.id === "volume" && st.precision && st.precision !== "default"
          ? { priceFormat: { type: "price", precision: Number(st.precision), minMove: 1 / 10 ** Number(st.precision) } }
          : (def.volumeFormat ? { priceFormat: { type: "volume" } } : {});
        const opts = {
          ...(def.noAutoscale ? { autoscaleInfoProvider: () => null } : {}),
          ...volPrec,
          color,
          priceLineVisible: false,
          lastValueVisible: showPriceLabel,
          crosshairMarkerVisible: false,
          title: showPriceLabel && pane === 0 ? (outs.length === 1 ? singleTitle : out.label) : "",
        };
        const s = out.kind === "histogram"
          ? this.chart.addSeries(LW.HistogramSeries, opts, pane)
          : this.chart.addSeries(LW.LineSeries, { ...opts, lineWidth: out.lineWidth || 1, ...(out.dots ? { lineVisible: false, pointMarkersVisible: true, pointMarkersRadius: 1.5 } : {}) }, pane);
        const vals = res[out.key];
        let barColors = res.colors;
        if (ind.id === "volume" && out.kind === "histogram" && (st.upColor || st.downColor)) {
          const upC = (st.upColor || "#26a69a") + "99";
          const dnC = (st.downColor || "#ef5350") + "99";
          barColors = this.shown.map((b) => (b.close >= b.open ? upC : dnC));
        }
        s.setData(out.kind === "histogram" ? histData(vals, barColors, timeAt, n) : lineData(vals, res.breaks, timeAt, n));
        list.push(s);
      }
      if (def.fill && Array.isArray(res[def.fill.a]) && Array.isArray(res[def.fill.b])) {
        const ts = this.chart.timeScale();
        const xOf = (i) => {
          const x0 = ts.timeToCoordinate(timeAt(Math.floor(i)));
          if (Number.isInteger(i) || x0 == null) return x0;
          const x1 = ts.timeToCoordinate(timeAt(Math.ceil(i)));
          return x1 == null ? null : x0 + (x1 - x0) * (i - Math.floor(i));
        };
        const bf = new BandFill(xOf, res[def.fill.a], res[def.fill.b], def.fill.up, def.fill.down);
        list[0].attachPrimitive(bf);
      }
      if (parentPane === undefined)
        for (const lv of def.levels || [])
          list[0].createPriceLine({ price: lv, color: css("--muted"), lineWidth: 1, lineStyle: LW.LineStyle.Dashed, axisLabelVisible: false });
      this.indSeries.set(ind.uid, list);
    }
    // candle colours from indicators (Pine's barcolor), only on charts drawn from the real bars
    const recolor = ["candles", "hollow", "bars"].includes(this.cfg.type) ? barColorAt : new Map();
    if (recolor.size || this.barColorAt?.size) {
      this.barColorAt = recolor;
      this.main.setData(bars.map((b) => this.pointFor(b)));
    }
    this.chart.panes().forEach((p, i) => p.setStretchFactor(i === 0 ? 1 : 0.28));
    const all = [...markers, ...this.extraMarkers]
      .map((m) => ({ ...m, time: this.toChart(m.time) }))
      .filter((m) => !this.replay || m.time <= this.times.at(-1));
    all.sort((x, y) => x.time - y.time);
    this.markers.setMarkers(all);
  }

  // "14 on RSI 14 (1D)": the numeric inputs, what it's built on, and its timeframe.
  indicatorParamsLabel(ind) {
    const def = BY_ID[ind.id];
    if (!def) return "";
    const nums = (def.inputs || [])
      .filter((x) => x.type !== "source")
      .map((x) => {
        const v = ind.params?.[x.key] ?? x.default;
        if (x.type !== "time") return v;
        return v ? new Date(v * 1000).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" }) : x.key === "to" ? "latest" : "pick a bar";
      })
      .join(" ");
    const src = String(ind.params?.source || "");
    let on = "";
    if (src.startsWith("ind:")) {
      const parent = this.cfg.indicators.find((x) => x.uid === src.split(":")[1]);
      const pd = parent && BY_ID[parent.id];
      on = pd ? ` on ${(/\(([^)]+)\)$/.exec(pd.name)?.[1].split(" / ")[0] || pd.name)} ${this.indicatorParamsLabel(parent)}` : " on (missing)";
    }
    return `${nums}${on}${ind.tf && ind.tf !== this.cfg.tf ? ` (${ind.tf})` : ""}`;
  }

  // ---------- legend ----------
  onCrosshair(p) {
    if (this.app.tool !== "cursor" && this.drawings.temp && p.point) {
      const pts = this.drawings.temp.points;
      const pt = this.adjustPoint(this.pointAt(p), pts.at(-2), this.mods);
      if (pt) {
        pts[pts.length - 1] = pt;
        this.drawings.update();
      }
    }
    const i =
      p.logical != null && p.point
        ? Math.max(0, Math.min(this.shown.length - 1, Math.round(p.logical)))
        : null;
    this.updateLegend(i);
    if (this.app.settings.syncCrosshair && p.time && p.point)
      this.app.syncCrosshair(this, p);
  }

  updateLegend(index = null) {
    const L = this.lookNow || this.look();
    const n = this.shown.length;
    const i = index ?? n - 1;
    const b = this.shown[i],
      prev = this.shown[i - 1];
    const chg = b && prev ? ((b.close - prev.close) / prev.close) * 100 : null;
    const cls = chg == null ? "" : chg >= 0 ? "up" : "down";
    const lastBar = this.shown[n - 1], prevLast = this.shown[n - 2];
    const lastDayChg = lastBar && prevLast ? ((lastBar.close - prevLast.close) / prevLast.close) * 100 : null;
    const fm = this.app.feedMeta?.[this.cfg.symbol];
    const srcLabel = fm?.source || this.provider || exchange(this.cfg.symbol);
    const modeLabel = fm?.mode || "REST";
    const symTitle = L.statusTitleMode === "full" ? this.cfg.symbol : ticker(this.cfg.symbol);
    const name = `${symTitle} · ${this.cfg.tf}`;
    const fmtVol = (v) => !Number.isFinite(v) ? "—" : v >= 1e9 ? `${(v / 1e9).toFixed(2)}B` : v >= 1e6 ? `${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `${(v / 1e3).toFixed(1)}K` : String(Math.round(v));
    let html = `<div class="row">`;
    if (L.statusTitle) {
      html += `<span class="title" data-act="symbol">${esc(name)}</span><span class="feed-badge ${modeLabel === "WS" ? "ws" : "rest"}" title="Quote feed: ${esc(srcLabel)} (${esc(modeLabel)})"><span class="feed-dot"></span>${esc(srcLabel)} · ${esc(modeLabel)}</span>`;
    }
    if (b && (L.statusOhlc || L.statusBarChange)) {
      html += `<span class="ohlc ${cls}">`;
      if (L.statusOhlc)
        html += `<span><b>O</b>${fmtPrice(b.open)}</span><span><b>H</b>${fmtPrice(b.high)}</span><span><b>L</b>${fmtPrice(b.low)}</span><span><b>C</b>${fmtPrice(b.close)}</span>`;
      if (L.statusBarChange)
        html += `<span>${fmtPct(chg)}</span>`;
      html += `</span>`;
    }
    if (b && L.statusVolume && Number.isFinite(b.volume)) {
      html += `<span class="ohlc"><span><b>Vol</b>${esc(fmtVol(b.volume))}</span></span>`;
    }
    if (L.statusLastDayChange && lastDayChg != null) {
      html += `<span class="ohlc ${lastDayChg >= 0 ? "up" : "down"}"><span><b>Last</b>${fmtPct(lastDayChg)}</span></span>`;
    }
    const nInd = this.cfg.indicators.length;
    html += "</div>";
    if (L.quickTrade && lastBar) {
      const px = fmtPrice(lastBar.close);
      html += `<div class="qtrade-row"><button class="qtrade-btn sell" data-qtrade="sell" title="Sell ${esc(ticker(this.cfg.symbol))}"><b>${px}</b><span>SELL</span></button><button class="qtrade-btn buy" data-qtrade="buy" title="Buy ${esc(ticker(this.cfg.symbol))}"><b>${px}</b><span>BUY</span></button></div>`;
    }
    html += `<div class="row">`;
    if (nInd)
      html += `<button class="fold" data-act="fold" title="${this.cfg.legendFolded ? "Show" : "Hide"} indicator list">${this.cfg.legendFolded ? `▸ Indicators (${nInd})` : `▾ Indicators (${nInd})`}</button>`;
    html += `<button class="fold" data-act="reset" title="Reset chart zoom &amp; position">↻ Reset</button></div>`;
    for (const sym of this.cfg.compare) {
      html += `<div class="row ind" data-compare="${esc(sym)}"><span class="name">${esc(ticker(sym))} (compare)</span><span class="acts"><button data-act="rmcompare" title="Remove">${ICON.x}</button></span></div>`;
    }
    for (const ind of this.cfg.legendFolded ? [] : this.cfg.indicators) {
      const def = BY_ID[ind.id];
      if (!def) continue;
      const res = this.indResults[ind.uid] || {};
      const showIndInputs = L.statusIndInputs && ind.style?.inputsInStatusLine !== false;
      const showIndVals = L.statusIndValues && ind.style?.valuesInStatusLine !== false;
      const params = showIndInputs ? this.indicatorParamsLabel(ind) : "";
      const vals = !showIndVals
        ? ""
        : res.error
          ? `<span class="down">${esc(res.error)}</span>`
          : res.pending
            ? '<span class="muted">loading…</span>'
            : def.outputs
              .map((o) => {
                const v = res[o.key]?.[i];
                return Number.isFinite(v)
                  ? `<span style="color:${safeColor((ind.id === "volume" && o.key === "ma" && ind.style?.maColor) || ind.colors?.[o.key] || o.color, "inherit")}">${fmtPrice(v)}</span>`
                  : "";
              })
              .join(" ");
      const short =
        /\(([^)]+)\)$/.exec(def.name)?.[1].split(" / ")[0] || def.name;
      const titleHtml = L.statusIndTitles
        ? `<span class="name">${esc(short)}${params ? ` ${esc(params)}` : ""}</span>`
        : "";
      if (!titleHtml && !vals) continue;
      html += `<div class="row ind" data-uid="${esc(ind.uid)}" style="${ind.hidden ? "opacity:.45" : ""}">${titleHtml}<span class="vals">${vals}</span><span class="acts"><button data-act="settings" title="Settings">${ICON.gear}</button><button data-act="hide" title="Show/hide">${ICON.eye}</button><button data-act="remove" title="Remove">${ICON.x}</button></span></div>`;
    }
    for (const note of this.notes || [])
      html += `<div class="row note">${esc(note)}</div>`;
    if (L.statusBg) {
      const alpha = (L.statusBgOpacity / 100) * 0.85;
      this.legendEl.style.background = `rgba(19, 23, 34, ${alpha.toFixed(2)})`;
      this.legendEl.style.padding = "6px 8px";
      this.legendEl.style.borderRadius = "6px";
    } else {
      this.legendEl.style.background = "";
      this.legendEl.style.padding = "";
      this.legendEl.style.borderRadius = "";
    }
    this.legendEl.innerHTML = html;
    this.legendEl.ondblclick = (e) => {
      const row = e.target.closest("[data-uid]");
      if (!row || e.target.closest("button")) return;
      const ind = this.cfg.indicators.find((x) => x.uid === row.dataset.uid);
      if (ind) this.app.openIndicatorSettings(this, ind, "style");
    };
    this.legendEl.onclick = (e) => {
      const qt = e.target.closest("[data-qtrade]");
      if (qt) {
        e.stopPropagation();
        document.querySelector('#bottomTabs [data-tab="paper"]')?.click();
        return;
      }
      const btn = e.target.closest("[data-act]");
      if (!btn) return;
      const act = btn.dataset.act;
      if (act === "symbol") return this.app.openSymbolSearch();
      if (act === "reset") return this.resetChart();
      if (act === "fold") {
        this.cfg.legendFolded = !this.cfg.legendFolded;
        this.app.persist();
        return this.updateLegend(index);
      }
      if (act === "rmcompare") {
        this.cfg.compare = this.cfg.compare.filter(
          (s) => s !== btn.closest("[data-compare]").dataset.compare,
        );
        this.app.persist();
        return this.load({ keepView: true });
      }
      const uid = btn.closest("[data-uid]")?.dataset.uid;
      const ind = this.cfg.indicators.find((x) => x.uid === uid);
      if (!ind) return;
      if (act === "remove") this.removeIndicator(uid);
      if (act === "hide") {
        ind.hidden = !ind.hidden;
        this.render(false);
        this.app.persist();
      }
      if (act === "settings") this.app.openIndicatorSettings(this, ind);
    };
  }

  // ---------- indicators ----------
  addIndicator(id, params = {}) {
    const uid = newUid();
    this.cfg.indicators.push({ uid, id, params });
    this.render(false);
    this.app.persist();
    return uid;
  }
  removeIndicator(uid) {
    this.cfg.indicators = this.cfg.indicators.filter((x) => x.uid !== uid);
    this.render(false);
    this.app.persist();
  }

  // ---------- drawing tools ----------
  pointAt(p) {
    if (p.paneIndex) return null; // drawings live on the price pane only
    if (!p.point || p.logical == null) return null;
    const logical =
      this.chart.timeScale().coordinateToLogical(p.point.x) ?? p.logical;
    const price = this.main.coordinateToPrice(p.point.y);
    const time = this.timeOfLogical(logical);
    return price == null || time == null ? null : { time, price };
  }

  onClick(p) {
    const tool = this.app.tool;
    if (tool === "anchor-pick") {
      const pick = this.app.pendingAnchor;
      const ind = pick?.pane === this && this.cfg.indicators.find((x) => x.uid === pick.uid);
      const pt = this.pointAt(p);
      if (!ind || !pt) return;
      // Snap to the raw bar under the click (works on Renko/Heikin Ashi too).
      let i = this.bars.findIndex((b) => b.time > pt.time) - 1;
      if (i < 0) i = this.bars.length - 1;
      ind.params = { ...ind.params, [pick.key]: this.bars[i].time };
      this.app.pendingAnchor = null;
      this.app.setTool("cursor");
      this.render(false);
      this.app.persist();
      this.app.toast("Anchored.");
      return;
    }
    if (tool === "replay-pick") {
      const pt = this.pointAt(p);
      if (!pt) return;
      // map the clicked time back to the raw bars (works for Renko/Heikin Ashi too)
      let i = this.bars.findIndex((b) => b.time > pt.time) - 1;
      if (i < 0) i = this.bars.length - 1;
      this.app.setTool("cursor");
      this.startReplay(Math.max(1, i));
      return;
    }
    if (tool === "cursor") {
      if (!p.point) return;
      this.drawings.selected = this.drawings.hitTest(p.point.x, p.point.y);
      this.drawings.update();
      return;
    }
    const def = TOOL_BY_ID[tool];
    const d = this.drawings;
    const pt = this.adjustPoint(this.pointAt(p), d.temp?.points.at(-2), p.mods);
    if (!def || !pt) return;
    if (!d.temp) {
      d.temp = { id: newUid(), type: tool, points: [pt] };
      if (def.points > 1) d.temp.points.push({ ...pt });
    } else {
      d.temp.points[d.temp.points.length - 1] = pt;
      if (d.temp.points.length < def.points) d.temp.points.push({ ...pt });
      else d.temp.done = true;
    }
    if (def.points === 1) d.temp.done = true;
    if (d.temp.done) {
      const item = d.temp;
      delete item.done;
      d.temp = null;
      if (item.type === "text") {
        const text = prompt("Note text:", "");
        if (!text) {
          d.update();
          this.app.setTool("cursor");
          return;
        }
        item.text = text;
      }
      d.items.push(item);
      d.selected = item;
      this.app.saveDrawings(this.cfg.symbol, d.items);
      if (!this.app.settings.stayInDrawMode) this.app.setTool("cursor");
    }
    d.update();
  }

  // Shift locks the line to 45° steps from `anchor`; Ctrl (Cmd on Mac) snaps to the bar's open, high, low or close.
  adjustPoint(pt, anchor, mods) {
    if (!pt || !mods) return pt;
    let { time, price } = pt;
    if (mods.shiftKey && anchor) {
      const a = { x: this.timeToX(anchor.time), y: this.main.priceToCoordinate(anchor.price) };
      const b = { x: this.timeToX(time), y: this.main.priceToCoordinate(price) };
      if (a.x != null && a.y != null && b.x != null && b.y != null) {
        const c = constrain45(a, b);
        const t = this.timeOfLogical(this.chart.timeScale().coordinateToLogical(c.x));
        const pr = this.main.coordinateToPrice(c.y);
        if (t != null) time = c.axis === "v" ? anchor.time : t;
        if (pr != null) price = c.axis === "h" ? anchor.price : pr;
      }
    }
    if ((mods.ctrlKey || mods.metaKey || this.app.settings.magnetMode) && this.shown.length) {
      const l = this.logicalOf(time);
      const bar = this.shown[Math.max(0, Math.min(this.shown.length - 1, Math.round(l)))];
      time = bar.time;
      price = snapToOHLC(bar, price);
    }
    return { ...pt, time, price };
  }

  // Cursor tool: drag a drawing to move it, or drag one of its points to resize it.
  startDrag(e) {
    if (this.app.tool !== "cursor" || e.button !== 0) return;
    if (this.app.settings.lockDrawings || this.app.settings.hideDrawings) return;
    const r = this.chartEl.getBoundingClientRect();
    const x0 = e.clientX - r.left,
      y0 = e.clientY - r.top;
    if (y0 > this.chart.panes()[0].getHeight()) return;
    const d = this.drawings;
    const handle = d.selected ? d.handleAt(d.selected, x0, y0) : -1;
    const item = handle >= 0 ? d.selected : d.hitTest(x0, y0);
    if (!item) return;
    e.stopPropagation(); // keeps the chart from panning while the drawing moves
    e.preventDefault();
    d.selected = item;
    d.update();
    const orig = item.points.map((p) => ({ ...p }));
    const ts = this.chart.timeScale();
    const move = (ev) => {
      const x = ev.clientX - r.left,
        y = ev.clientY - r.top;
      if (handle >= 0) {
        const pt = this.pointAt({ point: { x, y }, logical: ts.coordinateToLogical(x) });
        const anchor = orig[handle === 0 ? 1 : 0];
        if (pt) item.points[handle] = this.adjustPoint(pt, anchor, ev);
      } else {
        item.points = orig.map((p) => {
          const time = this.timeOfLogical(ts.coordinateToLogical(this.timeToX(p.time) + x - x0));
          const price = this.main.coordinateToPrice(this.main.priceToCoordinate(p.price) + y - y0);
          return time == null || price == null ? p : { ...p, time, price };
        });
      }
      d.update();
    };
    const up = () => {
      window.removeEventListener("mousemove", move);
      window.removeEventListener("mouseup", up);
      if (item.points.some((p, i) => p.time !== orig[i].time || p.price !== orig[i].price))
        this.app.saveDrawings(this.cfg.symbol, d.items);
    };
    window.addEventListener("mousemove", move);
    window.addEventListener("mouseup", up);
  }

  deleteSelectedDrawing() {
    const d = this.drawings;
    if (!d.selected) return false;
    d.items = d.items.filter((x) => x !== d.selected);
    d.selected = null;
    d.update();
    this.app.saveDrawings(this.cfg.symbol, d.items);
    return true;
  }

  clearDrawings() {
    this.drawings.items = [];
    this.drawings.selected = null;
    this.drawings.temp = null;
    this.drawings.update();
    this.app.saveDrawings(this.cfg.symbol, []);
  }

  setInteractive(on) {
    this.chart.applyOptions({ handleScroll: on, handleScale: on });
    if (on && this.drawings.temp) {
      this.drawings.temp = null;
      this.drawings.update();
    }
  }

  // ---------- live updates ----------
  startLive() {
    this.stopLive();
    if (this.replay || !this.bars.length) return;
    const ex = exchange(this.cfg.symbol);
    const wsTf = BINANCE_WS_TF[this.cfg.tf];
    if (ex === "BINANCE" && this.provider === "Binance" && wsTf)
      this.openSocket(ticker(this.cfg.symbol).toLowerCase(), wsTf, 0);
    else if (ex === "BINANCE" && this.provider === "Binance futures" && wsTf && wsTf !== "1s")
      this.openSocket(ticker(this.cfg.symbol).toLowerCase().replace(/\.p$/, ""), wsTf, 0, ["wss://fstream.binance.com/ws/"]);
    else this.poll();
  }

  openSocket(sym, interval, hostIdx, hosts = [
    "wss://stream.binance.com:9443/ws/",
    "wss://data-stream.binance.vision/ws/",
  ]) {
    if (hostIdx >= hosts.length) return this.poll();
    let opened = false;
    const ws = new WebSocket(`${hosts[hostIdx]}${sym}@kline_${interval}`);
    this.ws = ws;
    ws.onopen = () => {
      opened = true;
      this.app.setStatus("ok");
    };
    ws.onmessage = (m) => {
      const k = JSON.parse(m.data).k;
      if (k)
        this.merge([
          {
            time: k.t / 1000,
            open: +k.o,
            high: +k.h,
            low: +k.l,
            close: +k.c,
            volume: +k.v,
          },
        ]);
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (!opened) this.openSocket(sym, interval, hostIdx + 1, hosts);
      else this.liveTimer = setTimeout(() => this.startLive(), 3000);
    };
  }

  poll() {
    const kind = ["BINANCE", "COINBASE", "KRAKEN", "BYBIT", "BLOFIN"].includes(
      exchange(this.cfg.symbol),
    )
      ? 3000
      : 5000;
    const tick = async () => {
      try {
        const r = await api.candles(this.cfg.symbol, this.cfg.tf, 5);
        this.merge(r.candles);
      } catch {
        /* keep trying */
      }
      this.liveTimer = setTimeout(tick, kind);
    };
    this.liveTimer = setTimeout(tick, kind);
  }

  stopLive() {
    clearTimeout(this.liveTimer);
    this.liveTimer = null;
    if (this.ws) {
      const ws = this.ws;
      this.ws = null;
      ws.close();
    }
  }

  merge(newBars) {
    if (!this.bars.length || this.replay) return;
    let changed = false;
    for (const b of newBars) {
      const last = this.bars.at(-1);
      if (b.time === last.time) {
        this.bars[this.bars.length - 1] = b;
        changed = true;
      } else if (b.time > last.time) {
        this.bars.push(b);
        changed = true;
      }
    }
    if (!changed) return;
    const last = this.bars.at(-1);
    this.app.onPrice(this.cfg.symbol, last.close);
    const simple = [
      "candles",
      "hollow",
      "bars",
      "line",
      "linemarkers",
      "step",
      "area",
      "baseline",
      "columns",
    ].includes(this.cfg.type);
    if (simple) {
      this.shown = this.bars;
      if (this.times.at(-1) !== this.toChart(last.time))
        this.times.push(this.toChart(last.time));
      this.main.update(this.pointFor(last));
      this.volume?.update(this.volPoint(last));
    }
    const now = Date.now();
    if (now - (this.mtfCheckedAt || 0) > 60000) {
      this.mtfCheckedAt = now;
      for (const [tf, h] of Object.entries(this.mtf || {})) if (now - h.at > 60000) this.loadMtf(tf);
    }
    if (!simple || now - (this.lastFull || 0) > 1500) {
      this.lastFull = now;
      if (simple) {
        this.renderIndicators();
        this.updateLegend();
        this.updateWatermark();
      } else this.render(false);
    }
  }

  // ---------- bar replay ----------
  startReplay(index) {
    this.stopLive();
    this.replay = {
      index: Math.max(1, Math.min(index, this.bars.length - 1)),
      playing: false,
      speed: 2,
    };
    let bar = this.el.querySelector(".replay-bar");
    if (!bar) {
      bar = document.createElement("div");
      bar.className = "replay-bar";
      bar.innerHTML = `<span class="hint">Replay</span>
        <button data-r="back" title="Step back">&#9664;&#9664;</button>
        <button data-r="play" title="Play / pause">&#9654;</button>
        <button data-r="fwd" title="Step forward">&#9654;&#9654;</button>
        <select data-r="speed" title="Speed"><option value="0.5">0.5x</option><option value="1">1x</option><option value="2" selected>2x</option><option value="5">5x</option><option value="10">10x</option></select>
        <button data-r="pick" title="Pick a new start bar">Jump to…</button>
        ${this.app.panes.length > 1 ? `<label class="hint" title="Replay every chart in the layout to the same moment"><input type="checkbox" data-r="sync" ${this.app.settings.syncReplay ? "checked" : ""}> All charts</label>` : ""}
        <button data-r="exit" title="Back to live">Exit</button>`;
      this.el.appendChild(bar);
      bar.addEventListener("click", (e) => {
        const r = e.target.closest("[data-r]")?.dataset.r;
        if (r === "back") this.replayStep(-1);
        if (r === "fwd") this.replayStep(1);
        if (r === "play") this.toggleReplay();
        if (r === "pick") this.app.setTool("replay-pick");
        if (r === "exit") this.stopReplay();
      });
      const sync = bar.querySelector('[data-r="sync"]');
      if (sync)
        sync.onchange = (e) => {
          this.app.settings.syncReplay = e.target.checked;
          this.app.persist();
          if (e.target.checked) this.app.onReplayStart?.(this);
          else this.app.onReplayStop?.(this, { keepSelf: true });
        };
      bar.querySelector('[data-r="speed"]').onchange = (e) => {
        this.replay.speed = Number(e.target.value);
        if (this.replay.playing) {
          this.toggleReplay();
          this.toggleReplay();
        }
      };
    }
    this.render(false);
    this.app.onReplayStart?.(this);
  }

  // Follow another chart's replay: show only the bars that had finished by `endTime`.
  replayTo(endTime) {
    const sec = parseTf(this.cfg.tf).seconds;
    let i = this.bars.length - 1;
    while (i > 0 && this.bars[i].time + sec > endTime) i--;
    if (!this.replay) {
      this.stopLive();
      this.replay = { index: i, playing: false, speed: 2, follower: true };
      this.el.querySelector(".replay-bar")?.remove();
      const tag = document.createElement("div");
      tag.className = "replay-bar follower";
      tag.innerHTML = '<span class="hint">Synced replay</span>';
      this.el.appendChild(tag);
    } else this.replay.index = i;
    this.render(false);
  }

  replayStep(dir) {
    if (!this.replay) return;
    const next = this.replay.index + dir;
    if (next < 1 || next >= this.bars.length) {
      if (this.replay.playing) this.toggleReplay();
      return;
    }
    this.replay.index = next;
    this.render(false);
    this.app.onReplayBar?.(this, this.bars[next]);
  }

  toggleReplay() {
    if (!this.replay) return;
    this.replay.playing = !this.replay.playing;
    clearInterval(this.replayTimer);
    if (this.replay.playing)
      this.replayTimer = setInterval(
        () => this.replayStep(1),
        1000 / this.replay.speed,
      );
    const btn = this.el.querySelector('[data-r="play"]');
    if (btn)
      btn.innerHTML = this.replay.playing ? "&#10074;&#10074;" : "&#9654;";
  }

  stopReplay() {
    clearInterval(this.replayTimer);
    const wasFollower = this.replay?.follower;
    this.replay = null;
    this.el.querySelector(".replay-bar")?.remove();
    this.render(true);
    this.startLive();
    if (!wasFollower) this.app.onReplayStop?.(this);
  }

  // ---------- export ----------
  screenshot() {
    const canvas = this.chart.takeScreenshot(true);
    const ctx = canvas.getContext("2d");
    ctx.font = "600 14px -apple-system, Segoe UI, Roboto, sans-serif";
    ctx.fillStyle = css("--text");
    ctx.fillText(`${ticker(this.cfg.symbol)} · ${this.cfg.tf}`, 12, 22);
    return canvas;
  }

  // Time left on the forming candle, under the last price on the price scale (like TradingView).
  tickCountdown() {
    const last = this.bars.at(-1);
    const text = last && !this.replay && this.look().countdown && !PRICE_ONLY.includes(this.cfg.type)
      ? barCountdown(last.time, this.cfg.tf, Date.now() / 1000) : "";
    const y = text ? this.main?.priceToCoordinate(this.shown.at(-1)?.close ?? last.close) : null;
    if (y == null || y < 0 || y > this.chart.panes()[0].getHeight() - 10) return this.countEl.classList.add("hidden");
    this.countEl.textContent = text;
    this.countEl.style.top = `${y + 10}px`;
    this.countEl.style.width = `${this.chart.priceScale("right").width()}px`;
    this.countEl.style.right = "0px";
    const b = this.shown.at(-1) ?? last, L = this.look();
    this.countEl.style.background = b.close >= b.open ? L.up : L.down;
    this.countEl.classList.remove("hidden");
  }

  destroy() {
    clearInterval(this.countTimer);
    this.stopLive();
    clearInterval(this.replayTimer);
    if (this.onSmartScaleMouseUp) window.removeEventListener("mouseup", this.onSmartScaleMouseUp);
    this.chart.remove();
  }
}
