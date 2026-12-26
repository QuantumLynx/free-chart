import { api, download, esc, ticker, exchange } from "./api.js";
import { ChartPane, CHART_TYPES, newUid } from "./chart.js";
import { TOOLS } from "./drawings.js";
import {
  INDICATORS,
  BY_ID,
  registerIndicator,
  compute,
} from "../lib/indicators.js";
import { parseTf, normTf, keepTf, toCsv, MAX_BARS } from "../lib/series.js";
import { LOOK_DEFAULTS } from "../lib/look.js";
import { zonedToUtc, formatClock, zoneLabel } from "../lib/clock.js";
import { initPanels } from "./panels.js";

const $ = (s, el = document) => el.querySelector(s);
const TF_QUICK = ["1m", "5m", "15m", "1h", "4h", "1D", "1W"];
const LAYOUTS = { 1: 1, "2v": 2, "2h": 2, 3: 3, 4: 4, 6: 6, 8: 8, 16: 16 };
const DEFAULT_WATCHLISTS = {
  Main: [
    "BINANCE:BTCUSDT",
    "BINANCE:ETHUSDT",
    "BINANCE:SOLUSDT",
    "US:AAPL",
    "US:NVDA",
    "US:SPY",
    "US:QQQ",
    "FX:EURUSD",
  ],
};

class App {
  constructor() {
    this.panes = [];
    this.active = null;
    this.tool = "cursor";
    this.prices = {};
    this.priceListeners = new Set();
    this.saveTimer = null;
  }

  async init() {
    let state = {};
    try {
      state = await api.get("/api/state");
    } catch {
      /* first run */
    }
    this.state = {
      layout: "1",
      panes: [
        {
          symbol: "BINANCE:BTCUSDT",
          tf: "1D",
          type: "candles",
          indicators: [
            { uid: newUid(), id: "ema", params: { length: 21 } },
            { uid: newUid(), id: "volume", params: {} },
            { uid: newUid(), id: "rsi", params: {} },
          ],
        },
      ],
      watchlists: DEFAULT_WATCHLISTS,
      activeWatchlist: "Main",
      drawings: {},
      settings: {},
      paper: null,
      strategies: {},
      ...state,
    };
    this.settings = {
      theme: "dark",
      volume: false,
      stockFeed: "yahoo",
      bars: 3000,
      utc: false,
      stayInDrawMode: false,
      syncCrosshair: false,
      centreLast: 0,
      ...this.state.settings,
    };
    this.state.settings = this.settings;
    let migratedVol = false;
    if (!this.settings.volAsIndicatorMigrated) {
      const hadOverlayVol = this.settings.volume !== false;
      this.settings.volume = false;
      this.settings.volAsIndicatorMigrated = true;
      if (hadOverlayVol && Array.isArray(this.state.panes)) {
        for (const p of this.state.panes) {
          p.indicators = p.indicators || [];
          if (!p.indicators.some((x) => x.id === "volume")) {
            p.indicators.push({ uid: newUid(), id: "volume", params: {} });
          }
        }
      }
      migratedVol = true;
    }
    document.documentElement.dataset.theme = this.settings.theme;
    await this.loadCustomIndicators();
    this.buildToolbar();
    this.buildDrawbar();
    this.buildRangeBar();
    this.setLayout(this.state.layout, false);
    if (migratedVol) this.persist();
    this.panels = initPanels(this);
    this.bindKeys();
    this.showRibbon();
    this.listenAlerts();
    this.checkHealth();
    setInterval(() => this.checkHealth(), 60000);
  }

  // ---------- persistence ----------
  persist() {
    this.state.panes = this.panes.map((p) => p.cfg);
    this.state.active = this.panes.indexOf(this.active);
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(
      () =>
        api
          .put("/api/state", this.state)
          .catch((e) => this.toast(`Couldn't save: ${e.message}`, "err")),
      400,
    );
  }
  getDrawings(symbol) {
    return structuredClone(this.state.drawings[symbol] || []);
  }
  saveDrawings(symbol, items) {
    this.state.drawings[symbol] = items.map(
      ({ id, type, points, text, color, rr, hidden, width, style }) => ({
        id,
        type,
        points,
        text,
        color,
        rr,
        ...(hidden ? { hidden: true } : {}),
        ...(width ? { width } : {}),
        ...(style && style !== "solid" ? { style } : {}),
      }),
    );
    for (const p of this.panes)
      if (p.cfg.symbol === symbol && p.drawings.items !== items)
        p.drawings.setItems(this.getDrawings(symbol));
    this.persist();
    this.panels?.onObjectsChange?.();
  }

  // ---------- custom indicators ----------
  async loadCustomIndicators() {
    try {
      const list = await api.get("/api/custom");
      for (const c of list) await this.importCustom(c.file, c.mtime);
    } catch {
      /* none */
    }
  }
  async importCustom(file, v = Date.now()) {
    try {
      const mod = await import(`/custom/${encodeURIComponent(file)}?v=${v}`);
      return registerIndicator({
        ...mod.default,
        id: `custom:${file.replace(/\.js$/, "")}`,
      });
    } catch (e) {
      this.toast(
        `Custom indicator ${file} failed to load: ${e.message}`,
        "err",
      );
      return null;
    }
  }

  // ---------- layout ----------
  setLayout(layout, save = true) {
    const count = LAYOUTS[layout] || 1;
    this.state.layout = String(layout);
    const grid = $("#grid");
    grid.dataset.count = count;
    const cols = {
      1: "1fr",
      2: layout === "2h" ? "1fr" : "1fr 1fr",
      3: "2fr 1fr",
      4: "1fr 1fr",
      6: "1fr 1fr 1fr",
      8: "1fr 1fr 1fr 1fr",
      16: "repeat(4, 1fr)",
    }[count];
    const rows = {
      1: "1fr",
      2: layout === "2h" ? "1fr 1fr" : "1fr",
      3: "1fr 1fr",
      4: "1fr 1fr",
      6: "1fr 1fr",
      8: "1fr 1fr",
      16: "repeat(4, 1fr)",
    }[count];
    grid.style.gridTemplateColumns = cols;
    grid.style.gridTemplateRows = rows;
    const cfgs = this.panes.length
      ? this.panes.map((p) => p.cfg)
      : this.state.panes;
    while (this.panes.length > count) this.panes.pop().destroy();
    const tfs = ["1D", "4h", "1h", "15m", "1W", "5m", "30m", "2h"];
    for (let i = 0; i < count; i++) {
      if (this.panes[i]) continue;
      const el = document.createElement("div");
      el.className = "pane";
      grid.appendChild(el);
      const base = cfgs[i] || {
        ...structuredClone(cfgs[0] || {}),
        tf: tfs[i % tfs.length],
        indicators: [],
      };
      const pane = new ChartPane(this, el, base);
      this.panes.push(pane);
      pane.load();
    }
    [...grid.children].forEach((el) => {
      if (!this.panes.some((p) => p.el === el)) el.remove();
    });
    if (count === 3) this.panes[0].el.style.gridRow = "span 2";
    else if (this.panes[0]) this.panes[0].el.style.gridRow = "";
    this.setActive(
      this.panes[Math.min(this.state.active ?? 0, count - 1)] || this.panes[0],
    );
    $("#layoutSel").value = this.state.layout;
    if (save) this.persist();
  }

  setActive(pane) {
    if (!pane || this.active === pane) return;
    this.active?.el.classList.remove("active");
    this.active = pane;
    pane.el.classList.add("active");
    this.syncToolbar();
    this.panels?.onActiveChange?.();
  }

  onPaneLoaded(pane) {
    if (pane === this.active) {
      this.syncToolbar();
      this.panels?.onActiveChange?.();
    }
  }

  // ---------- toolbar ----------
  buildToolbar() {
    const tfBox = $("#tfButtons");
    this.drawTfButtons();
    tfBox.onclick = (e) => {
      const tf = e.target.dataset.tf;
      if (tf) this.setTf(tf);
    };
    tfBox.oncontextmenu = (e) => {
      const tf = e.target.dataset.custom && e.target.dataset.tf;
      if (!tf) return;
      e.preventDefault();
      this.state.customTfs = (this.state.customTfs || []).filter((t) => t !== tf);
      this.drawTfButtons();
      this.persist();
    };
    $("#tfCustom").onkeydown = (e) => {
      if (e.key !== "Enter") return;
      try {
        const tf = normTf(e.target.value);
        this.state.customTfs = keepTf(this.state.customTfs || [], tf, TF_QUICK);
        this.drawTfButtons();
        this.setTf(tf);
        e.target.value = "";
        e.target.blur();
      } catch (err) {
        this.toast(err.message, "err");
      }
    };
    $("#chartType").innerHTML = CHART_TYPES.map(
      ([v, l]) => `<option value="${v}">${l}</option>`,
    ).join("");
    $("#chartType").onchange = (e) => {
      this.active.cfg.type = e.target.value;
      this.active.render(true);
      this.persist();
    };
    $("#symbolBtn").onclick = () => this.openSymbolSearch();
    $("#indicatorsBtn").onclick = () => this.openIndicatorPicker();
    $("#compareBtn").onclick = () =>
      this.openSymbolSearch(
        "",
        (sym) => {
          this.active.cfg.compare.push(sym);
          this.persist();
          this.active.load({ keepView: true });
        },
        "Compare with…",
      );
    $("#layoutSel").onchange = (e) => this.setLayout(e.target.value);
    $("#syncSymbol").checked = !!this.settings.syncSymbol;
    $("#syncSymbol").onchange = (e) => {
      this.settings.syncSymbol = e.target.checked;
      this.persist();
    };
    $("#replayBtn").onclick = () => {
      if (this.active.replay) return this.active.stopReplay();
      this.setTool("replay-pick");
      this.toast("Click the bar you want replay to start from.");
    };
    $("#alertBtn").onclick = () => this.panels.openAlertDialog();
    $("#logBtn").onclick = () => {
      this.active.cfg.log = !this.active.cfg.log;
      this.active.render(false);
      this.syncToolbar();
      this.persist();
    };
    $("#snapBtn").onclick = () =>
      this.active
        .screenshot()
        .toBlob((b) =>
          download(
            `${ticker(this.active.cfg.symbol)}-${this.active.cfg.tf}.png`,
            b,
          ),
        );
    $("#csvBtn").onclick = () => this.exportCsv();
    $("#themeBtn").onclick = () => {
      this.settings.theme = this.settings.theme === "dark" ? "light" : "dark";
      document.documentElement.dataset.theme = this.settings.theme;
      this.panes.forEach((p) => p.applyTheme());
      this.panels.onTheme?.();
      this.persist();
    };
    $("#settingsBtn").onclick = () => this.openSettings();
  }

  syncToolbar() {
    const p = this.active;
    if (!p) return;
    $("#symbolLabel").textContent = ticker(p.cfg.symbol);
    $("#symbolBtn").title =
      `${p.cfg.symbol} — change symbol (or just start typing)`;
    document
      .querySelectorAll("#tfButtons button")
      .forEach((b) => b.classList.toggle("active", b.dataset.tf === p.cfg.tf));
    $("#tfCustom").placeholder = TF_QUICK.includes(p.cfg.tf) ? "7m" : p.cfg.tf;
    $("#tfCustom").classList.toggle("on", !TF_QUICK.includes(p.cfg.tf));
    $("#chartType").value = p.cfg.type;
    $("#logBtn").classList.toggle("on", !!p.cfg.log);
    $("#replayBtn").classList.toggle("on", !!p.replay);
  }

  drawTfButtons() {
    const valid = (t) => { try { return parseTf(t) && true; } catch { return false; } };
    const custom = (this.state.customTfs || []).filter(valid).map(
      (t) => `<button data-tf="${t}" data-custom="1" title="Right-click to remove">${t}</button>`,
    );
    $("#tfButtons").innerHTML = [...TF_QUICK.map((t) => `<button data-tf="${t}">${t}</button>`), ...custom].join("");
    this.syncToolbar();
  }

  setTf(tf) {
    this.active.cfg.tf = tf;
    this.active.load();
    this.syncToolbar();
    this.persist();
  }

  setSymbol(sym, pane = this.active) {
    const targets = this.settings.syncSymbol ? this.panes : [pane];
    for (const p of targets) {
      p.cfg.symbol = sym;
      p.cfg.compare = p.cfg.compare.filter((s) => s !== sym);
      p.load();
    }
    this.syncToolbar();
    this.persist();
  }

  buildRangeBar() {
    const bar = $("#rangeBar");
    if (!bar) return;
    const setActive = (key) => {
      bar.querySelectorAll("[data-range]").forEach((b) => b.classList.toggle("active", b.dataset.range === key));
    };
    bar.onclick = async (e) => {
      const btn = e.target.closest("[data-range]");
      if (!btn || !this.active) return;
      const key = btn.dataset.range;
      setActive(key);
      $("#rangeInfo").textContent = "";
      await this.active.setDateRange(key);
      this.persist();
    };
    this.buildClock();
    $("#rangeGotoBtn").onclick = () => {
      if (!this.active) return;
      const zone = this.chartZone();
      const nowSec = Math.floor(Date.now() / 1000);
      const dt = new Date(nowSec * 1000);
      const pad = (n) => String(n).padStart(2, "0");
      const today = `${dt.getUTCFullYear()}-${pad(dt.getUTCMonth() + 1)}-${pad(dt.getUTCDate())}`;
      const card = this.modal(
        "Go to date",
        `<div class="form-grid">
          <label class="field">Date<input id="gotoDate" type="date" value="${today}"></label>
          <label class="field">Time<input id="gotoTime" type="time" value="12:00"></label>
          <p class="hint-text">Read in the chart's time zone (${esc(zoneLabel(zone))}).</p>
        </div>`,
        { foot: '<button class="btn" data-cancel>Cancel</button><button class="btn primary" data-ok>Go</button>' },
      );
      card.querySelector("[data-cancel]").onclick = () => this.closeModal();
      card.querySelector("[data-ok]").onclick = () => {
        const d = card.querySelector("#gotoDate").value;
        const t = card.querySelector("#gotoTime").value;
        const utc = zonedToUtc(d, t, zone);
        if (utc == null) return this.toast("Choose a valid date and time.", "err");
        this.closeModal();
        setActive("");
        $("#rangeInfo").textContent = `Centred on ${d} ${t}`;
        this.active.goToTime(utc);
        this.persist();
      };
    };
    $("#rangeCustomBtn").onclick = () => {
      if (!this.active) return;
      const today = new Date().toISOString().slice(0, 10);
      const fromDef = new Date(Date.now() - 90 * 86400e3).toISOString().slice(0, 10);
      const card = this.modal(
        "Custom date range",
        `<div class="form-grid">
          <label class="field">From<input id="rngFrom" type="date" value="${fromDef}"></label>
          <label class="field">To<input id="rngTo" type="date" value="${today}"></label>
        </div>`,
        { foot: '<button class="btn" data-cancel>Cancel</button><button class="btn primary" data-ok>Apply</button>' },
      );
      card.querySelector("[data-cancel]").onclick = () => this.closeModal();
      card.querySelector("[data-ok]").onclick = async () => {
        const f = card.querySelector("#rngFrom").value;
        const t = card.querySelector("#rngTo").value;
        if (!f || !t || f > t) return this.toast("Choose a valid From / To range.", "err");
        const fromSec = Math.floor(Date.parse(f + "T00:00:00Z") / 1000);
        const toSec = Math.floor(Date.parse(t + "T23:59:59Z") / 1000);
        this.closeModal();
        setActive("");
        $("#rangeInfo").textContent = `${f} → ${t}`;
        await this.active.setCustomRange(fromSec, toSec);
        this.persist();
      };
    };
  }

  // The chart's time zone: the Canvas/Symbol setting, else the browser's zone.
  chartZone() {
    return { ...LOOK_DEFAULTS, ...this.settings.look }.timezone || "local";
  }

  // Live clock in the range bar, in the chart's time zone. Click opens Settings to change it.
  buildClock() {
    const btn = $("#rangeClock");
    if (!btn) return;
    const tick = () => {
      const zone = this.chartZone();
      btn.textContent = `${formatClock(Math.floor(Date.now() / 1000), zone)} ${zoneLabel(zone)}`;
    };
    tick();
    clearInterval(this.clockTimer);
    this.clockTimer = setInterval(tick, 1000);
    btn.onclick = () => this.openSettings("symbol");
  }

  buildDrawbar() {
    const bar = $("#drawbar");
    bar.innerHTML =
      TOOLS.map(
        (t, i) =>
          `${i === 1 ? "<hr>" : ""}<button data-tool="${t.id}" title="${t.label}"><svg viewBox="0 0 24 24">${t.icon}</svg></button>`,
      ).join("") +
      '<hr>' +
      '<button data-toggle="magnet" title="Magnet mode (snap to OHLC)"><svg viewBox="0 0 24 24"><path d="M6 4v8a6 6 0 0 0 12 0V4M6 8h3M15 8h3"/></svg></button>' +
      '<button data-toggle="keep" title="Keep drawing (stay in drawing mode)"><svg viewBox="0 0 24 24"><path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg></button>' +
      '<button data-toggle="lock" title="Lock all drawings"><svg viewBox="0 0 24 24"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg></button>' +
      '<button data-toggle="hide" title="Hide all drawings"><svg viewBox="0 0 24 24"><path d="M17.9 17.9A10.1 10.1 0 0 1 12 20c-7 0-11-8-11-8a18.5 18.5 0 0 1 5.1-5.9M9.9 4.2A9.1 9.1 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.2 3.2M1 1l22 22"/></svg></button>' +
      '<hr><button data-act="alert" title="Create alert (selected line, SMA, or EMA)"><svg viewBox="0 0 24 24"><path d="M6 16V11a6 6 0 1 1 12 0v5l2 2H4zM10 20h4"/></svg></button>' +
      '<button data-act="delete" title="Delete selected drawing (Delete key)"><svg viewBox="0 0 24 24"><path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/></svg></button>' +
      '<button data-act="clear" title="Remove all drawings on this symbol"><svg viewBox="0 0 24 24"><path d="M5 5l14 14M19 5L5 19"/></svg></button>';
    const syncDrawToggles = () => {
      bar.querySelector('[data-toggle="magnet"]')?.classList.toggle("active", !!this.settings.magnetMode);
      bar.querySelector('[data-toggle="keep"]')?.classList.toggle("active", !!this.settings.stayInDrawMode);
      bar.querySelector('[data-toggle="lock"]')?.classList.toggle("active", !!this.settings.lockDrawings);
      bar.querySelector('[data-toggle="hide"]')?.classList.toggle("active", !!this.settings.hideDrawings);
      for (const p of this.panes || []) {
        if (p.drawings) {
          p.drawings.hiddenAll = !!this.settings.hideDrawings;
          p.drawings.update();
        }
      }
    };
    this.syncDrawToggles = syncDrawToggles;
    bar.onclick = (e) => {
      const b = e.target.closest("button");
      if (!b) return;
      if (b.dataset.tool)
        this.setTool(this.tool === b.dataset.tool ? "cursor" : b.dataset.tool);
      if (b.dataset.toggle === "magnet") {
        this.settings.magnetMode = !this.settings.magnetMode;
        syncDrawToggles();
        this.persist();
      }
      if (b.dataset.toggle === "keep") {
        this.settings.stayInDrawMode = !this.settings.stayInDrawMode;
        syncDrawToggles();
        this.persist();
      }
      if (b.dataset.toggle === "lock") {
        this.settings.lockDrawings = !this.settings.lockDrawings;
        syncDrawToggles();
        this.persist();
      }
      if (b.dataset.toggle === "hide") {
        this.settings.hideDrawings = !this.settings.hideDrawings;
        syncDrawToggles();
        this.persist();
      }
      if (b.dataset.act === "alert") this.alertOnSelectedDrawing();
      if (b.dataset.act === "delete" && !this.active.deleteSelectedDrawing())
        this.toast("Click a drawing first to select it.");
      if (
        b.dataset.act === "clear" &&
        confirm(`Remove every drawing on ${ticker(this.active.cfg.symbol)}?`)
      )
        this.active.clearDrawings();
    };
    syncDrawToggles();
    this.setTool("cursor");
  }

  setTool(tool) {
    this.tool = tool;
    document
      .querySelectorAll("#drawbar [data-tool]")
      .forEach((b) => b.classList.toggle("active", b.dataset.tool === tool));
    for (const p of this.panes) p.setInteractive(tool === "cursor");
    document.body.style.cursor = tool === "cursor" ? "" : "crosshair";
  }

  // ---------- modals ----------
  modal(title, bodyHtml, { foot = "", wide = false } = {}) {
    const card = $("#modalCard");
    card.style.width = wide ? "min(780px, 96vw)" : "";
    card.innerHTML = `<div class="modal-head"><span>${esc(title)}</span><button data-close title="Close"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div><div class="modal-body">${bodyHtml}</div>${foot ? `<div class="modal-foot">${foot}</div>` : ""}`;
    $("#modal").classList.remove("hidden");
    card.querySelector("[data-close]").onclick = () => this.closeModal();
    $("#modal").onmousedown = (e) => {
      if (e.target.id === "modal") this.closeModal();
    };
    return card;
  }
  closeModal() {
    $("#modal").classList.add("hidden");
    $("#modalCard").innerHTML = "";
  }

  openSymbolSearch(initial = "", onPick = null, title = "Symbol search") {
    const card = this.modal(
      title,
      `<input class="search-in" id="symQ" placeholder="BTC, AAPL, EURUSD, ^FTSE, VOD.L…" autocomplete="off" value="${esc(initial)}"><div class="list" id="symList"></div><div class="hint-text" style="margin-top:8px">Crypto: Binance (falls back to Coinbase and Kraken). US stocks and ETFs: Nasdaq. Forex: Kraken. Global indices, futures and non-US stocks use Yahoo symbols (YAHOO:^FTSE, YAHOO:GC=F) when Yahoo is reachable.</div>`,
    );
    const q = card.querySelector("#symQ"),
      list = card.querySelector("#symList");
    let sel = 0,
      results = [],
      timer;
    const pick = (sym) => {
      this.closeModal();
      if (onPick) onPick(sym);
      else this.setSymbol(sym);
    };
    const draw = () => {
      list.innerHTML =
        results
          .map(
            (r, i) =>
              `<div class="item ${i === sel ? "sel" : ""}" data-i="${i}"><span><b>${esc(ticker(r.symbol))}</b> <span class="muted">${esc(r.name || "")}</span></span><span class="meta">${esc(r.type || "")} · ${esc(r.exchange || "")}</span></div>`,
          )
          .join("") ||
        (q.value.trim()
          ? `<div class="item" data-raw="1"><span>Open <b>${esc(q.value.trim().toUpperCase())}</b></span><span class="meta">press Enter</span></div>`
          : "");
    };
    const run = async () => {
      const v = q.value.trim();
      if (!v) {
        results = [];
        draw();
        return;
      }
      try {
        results = await api.search(v);
      } catch {
        results = [];
      }
      if (q.value.trim() === v) {
        sel = 0;
        draw();
      }
    };
    q.oninput = () => {
      clearTimeout(timer);
      timer = setTimeout(run, 180);
    };
    q.onkeydown = (e) => {
      if (e.key === "ArrowDown") {
        sel = Math.min(sel + 1, results.length - 1);
        draw();
        e.preventDefault();
      }
      if (e.key === "ArrowUp") {
        sel = Math.max(sel - 1, 0);
        draw();
        e.preventDefault();
      }
      if (e.key === "Enter") pick(results[sel]?.symbol || q.value.trim());
    };
    list.onclick = (e) => {
      const it = e.target.closest(".item");
      if (!it) return;
      pick(
        it.dataset.raw ? q.value.trim() : results[Number(it.dataset.i)].symbol,
      );
    };
    q.focus();
    q.setSelectionRange(q.value.length, q.value.length);
    if (initial) run();
  }

  openIndicatorPicker() {
    const card = this.modal(
      "Indicators",
      `<input class="search-in" id="indQ" placeholder="Search ${INDICATORS.length} indicators…" autocomplete="off"><div class="list" id="indList"></div>`,
      {
        foot: '<span class="hint-text" style="margin-right:auto">No limit per chart. Write your own in the Indicator editor tab.</span><button class="btn" data-new>New custom indicator</button>',
      },
    );
    const q = card.querySelector("#indQ"),
      list = card.querySelector("#indList");
    const draw = () => {
      const term = q.value.trim().toLowerCase();
      const groups = {};
      for (const d of INDICATORS) {
        if (
          term &&
          !`${d.name} ${d.id} ${d.group}`.toLowerCase().includes(term)
        )
          continue;
        (groups[d.group || "Other"] ||= []).push(d);
      }
      list.innerHTML = Object.entries(groups)
        .sort(([g1], [g2]) => (g2 === "Quant (bonus)") - (g1 === "Quant (bonus)"))
        .map(
          ([g, ds]) =>
            `<div class="group ${g === "Quant (bonus)" ? "gold-text" : ""}">${esc(g)}</div>${ds.map((d) => `<div class="item" data-id="${esc(d.id)}"><span>${esc(d.name)}</span><span class="meta">${d.overlay ? "on price" : "own pane"}</span></div>`).join("")}`,
        )
        .join("");
    };
    q.oninput = draw;
    list.onclick = (e) => {
      const it = e.target.closest("[data-id]");
      if (!it) return;
      const uid = this.active.addIndicator(it.dataset.id);
      const anchor = (BY_ID[it.dataset.id].inputs || []).find((i) => i.type === "time");
      if (anchor) {
        this.closeModal();
        this.pickAnchor(this.active, uid, anchor.key);
      } else this.toast(`Added ${BY_ID[it.dataset.id].name}`);
    };
    card.querySelector("[data-new]").onclick = () => {
      this.closeModal();
      this.panels.showBottom("editor");
    };
    draw();
    q.focus();
  }

  /** Wait for a click on the chart and anchor indicator `uid` there (Anchored VWAP). Escape keeps the current anchor. */
  pickAnchor(pane, uid, key) {
    this.pendingAnchor = { pane, uid, key };
    this.setTool("anchor-pick");
    this.toast("Click the bar to anchor it to.");
  }

  openIndicatorSettings(pane, ind, initialTab = "style") {
    if (ind.id === "volume") return this.openVolumeSettings(pane, ind, initialTab);
    const def = BY_ID[ind.id];
    const fields = (def.inputs || [])
      .map((i) => {
        const v = ind.params?.[i.key] ?? i.default;
        if (i.type === "source") {
          // Indicators on indicators: any output of another indicator on this chart can be the source.
          const others = pane.cfg.indicators
            .filter((x) => x.uid !== ind.uid && !String(x.params?.source || "").includes(ind.uid) && BY_ID[x.id]?.outputs.length)
            .flatMap((x) => BY_ID[x.id].outputs.map((o) => [`ind:${x.uid}:${o.key}`, `${(/\(([^)]+)\)$/.exec(BY_ID[x.id].name)?.[1].split(" / ")[0] || BY_ID[x.id].name)} ${pane.indicatorParamsLabel(x)}: ${o.label}`]));
          const price = ["close", "open", "high", "low", "hl2", "hlc3", "ohlc4", "hlcc4"].map((s) => `<option ${s === v ? "selected" : ""}>${s}</option>`).join("");
          const inds = others.map(([val, label]) => `<option value="${esc(val)}" ${val === v ? "selected" : ""}>${esc(label)}</option>`).join("");
          return `<label class="field">${esc(i.label)}<select data-k="${i.key}"><optgroup label="Price">${price}</optgroup>${inds ? `<optgroup label="Another indicator">${inds}</optgroup>` : ""}</select></label>`;
        }
        if (i.type === "select")
          return `<label class="field">${esc(i.label)}<select data-k="${i.key}">${i.options.map((s) => `<option ${s === v ? "selected" : ""}>${s}</option>`).join("")}</select></label>`;
        if (i.type === "time") {
          const local = v ? new Date((v - new Date(v * 1000).getTimezoneOffset() * 60) * 1000).toISOString().slice(0, 16) : "";
          return `<label class="field">${esc(i.label)}<input data-k="${i.key}" data-type="time" type="datetime-local" value="${local}"><button class="btn small" type="button" data-pick="${i.key}">Pick on chart</button></label>`;
        }
        return `<label class="field">${esc(i.label)}<input data-k="${i.key}" data-type="${i.type}" type="number" step="${i.type === "int" ? 1 : "any"}" value="${v}"></label>`;
      })
      .join("");
    const colors = def.outputs
      .map(
        (o) =>
          `<label class="field">${esc(o.label)}<input data-c="${o.key}" type="color" value="${(ind.colors?.[o.key] || o.color).slice(0, 7)}"></label>`,
      )
      .join("");
    const defaultPriceLabel = !def.overlay || ind.id === "sma";
    const showPriceLabel = ind.priceLabel !== undefined ? Boolean(ind.priceLabel) : defaultPriceLabel;
    const card = this.modal(
      def.name,
      `<div class="form-grid">${fields || '<span class="hint-text">No inputs.</span>'}<label class="field">Timeframe<select data-tf>${["", "5m", "15m", "1h", "4h", "1D", "1W", "1M"].map((t) => `<option value="${t}" ${(ind.tf || "") === t ? "selected" : ""}>${t || `Same as chart (${pane.cfg.tf})`}</option>`).join("")}</select></label><label class="field">Price scale label<select data-plabel><option value="1" ${showPriceLabel ? "selected" : ""}>Show</option><option value="0" ${!showPriceLabel ? "selected" : ""}>Hide</option></select></label></div><p class="hint-text">A higher timeframe shows its value once each of its bars has closed, so history never peeks ahead.</p>${colors ? `<h4>Colours</h4><div class="form-grid">${colors}</div>` : ""}`,
      {
        foot: '<button class="btn" data-reset>Defaults</button><button class="btn primary" data-ok>Apply</button>',
      },
    );
    card.querySelector("[data-ok]").onclick = async () => {
      ind.params = {};
      card.querySelectorAll("[data-k]").forEach((el) => {
        ind.params[el.dataset.k] =
          el.dataset.type === "time"
            ? el.value
              ? Math.floor(new Date(el.value).getTime() / 1000)
              : 0
            : el.dataset.type
              ? Number(el.value)
              : el.value;
      });
      ind.colors = {};
      card.querySelectorAll("[data-c]").forEach((el) => {
        ind.colors[el.dataset.c] = el.value;
      });
      ind.tf = card.querySelector("[data-tf]").value || undefined;
      ind.priceLabel = card.querySelector("[data-plabel]").value === "1";
      this.closeModal();
      pane.render(false);
      this.persist();
    };
    card.querySelectorAll("[data-pick]").forEach((b) => {
      b.onclick = () => {
        this.closeModal();
        this.pickAnchor(pane, ind.uid, b.dataset.pick);
      };
    });
    card.querySelector("[data-reset]").onclick = () => {
      ind.params = {};
      ind.colors = {};
      delete ind.priceLabel;
      this.closeModal();
      pane.render(false);
      this.persist();
    };
  }

  openVolumeSettings(pane, ind, initialTab = "style") {
    const def = BY_ID[ind.id];
    const st = ind.style || {};
    const upCol = st.upColor || "#26a69a";
    const downCol = st.downColor || "#ef5350";
    const maCol = st.maColor || ind.colors?.ma || "#f59e0b";
    const showVol = st.showVolume !== false;
    const showMA = st.showMA !== false && ind.params?.showMA !== "No";
    const showPriceLabel = ind.priceLabel !== undefined ? Boolean(ind.priceLabel) : true;
    const showVals = st.valuesInStatusLine !== false;
    const showInputs = st.inputsInStatusLine !== false;
    const prec = st.precision || "default";
    const vis = ind.visibility || { minutes: true, hours: true, days: true, weeks: true, months: true };
    const precOptions = [
      ["default", "Default"],
      ["0", "0"],
      ["1", "1"],
      ["2", "2"],
      ["3", "3"],
      ["4", "4"],
      ["5", "5"],
      ["6", "6"],
      ["7", "7"],
      ["8", "8"],
    ];
    const fields = (def.inputs || [])
      .map((i) => {
        const v = ind.params?.[i.key] ?? i.default;
        if (i.type === "select")
          return `<label class="field">${esc(i.label)}<select data-k="${i.key}">${i.options.map((s) => `<option ${s === v ? "selected" : ""}>${s}</option>`).join("")}</select></label>`;
        return `<label class="field">${esc(i.label)}<input data-k="${i.key}" data-type="${i.type}" type="number" step="${i.type === "int" ? 1 : "any"}" value="${v}"></label>`;
      })
      .join("");
    const card = this.modal(
      "Vol",
      `<div class="tv-top-tabs">
        <button class="tv-top-tab ${initialTab === "inputs" ? "on" : ""}" data-vtab="inputs">Inputs</button>
        <button class="tv-top-tab ${initialTab === "style" ? "on" : ""}" data-vtab="style">Style</button>
        <button class="tv-top-tab ${initialTab === "vis" ? "on" : ""}" data-vtab="vis">Visibility</button>
      </div>
      <div class="set-pane ${initialTab === "inputs" ? "" : "hidden"}" data-vpane="inputs">
        <div class="form-grid">
          ${fields}
        </div>
      </div>
      <div class="set-pane ${initialTab === "style" ? "" : "hidden"}" data-vpane="style">
        <label class="tv-row"><input id="vShowVol" type="checkbox" ${showVol ? "checked" : ""}><span>Volume</span></label>
        <div class="tv-row tv-row-colors tv-indent">
          <span class="tv-sublabel">Growing</span>
          <div class="tv-vol-pill"><input id="vUp" type="color" value="${upCol}"><span class="tv-vol-line" style="background:${upCol}"></span></div>
        </div>
        <div class="tv-row tv-row-colors tv-indent">
          <span class="tv-sublabel">Falling</span>
          <div class="tv-vol-pill"><input id="vDown" type="color" value="${downCol}"><span class="tv-vol-line" style="background:${downCol}"></span></div>
        </div>
        <div class="tv-row tv-row-colors" style="margin-top:6px">
          <label class="tv-chk"><input id="vShowMA" type="checkbox" ${showMA ? "checked" : ""}><span>Volume MA</span></label>
          <div class="tv-vol-pill"><input id="vMaCol" type="color" value="${maCol}"><span class="tv-vol-line" style="background:${maCol}"></span></div>
        </div>
        <div class="tv-sec-title" style="margin-top:16px">OUTPUT VALUES</div>
        <div class="tv-row tv-row-select">
          <span>Precision</span>
          <select id="vPrec">${precOptions.map(([v, t]) => `<option value="${v}" ${prec === v ? "selected" : ""}>${t}</option>`).join("")}</select>
        </div>
        <label class="tv-row"><input id="vPriceLabel" type="checkbox" ${showPriceLabel ? "checked" : ""}><span>Labels on price scale</span></label>
        <label class="tv-row"><input id="vStatusVals" type="checkbox" ${showVals ? "checked" : ""}><span>Values in status line</span></label>
        <div class="tv-sec-title" style="margin-top:16px">INPUT VALUES</div>
        <label class="tv-row"><input id="vStatusInputs" type="checkbox" ${showInputs ? "checked" : ""}><span>Inputs in status line</span></label>
      </div>
      <div class="set-pane ${initialTab === "vis" ? "" : "hidden"}" data-vpane="vis">
        <div class="tv-sec-title">TIMEFRAMES</div>
        <label class="tv-row"><input id="vVisMin" type="checkbox" ${vis.minutes !== false ? "checked" : ""}><span>Minutes</span></label>
        <label class="tv-row"><input id="vVisHr" type="checkbox" ${vis.hours !== false ? "checked" : ""}><span>Hours</span></label>
        <label class="tv-row"><input id="vVisDay" type="checkbox" ${vis.days !== false ? "checked" : ""}><span>Days</span></label>
        <label class="tv-row"><input id="vVisWk" type="checkbox" ${vis.weeks !== false ? "checked" : ""}><span>Weeks</span></label>
        <label class="tv-row"><input id="vVisMo" type="checkbox" ${vis.months !== false ? "checked" : ""}><span>Months</span></label>
      </div>`,
      {
        foot: '<button class="btn" data-reset style="margin-right:auto">Defaults</button><button class="btn" data-cancel>Cancel</button><button class="btn primary" data-ok>Ok</button>',
      },
    );
    card.querySelectorAll("[data-vtab]").forEach((b) => {
      b.onclick = () => {
        const t = b.dataset.vtab;
        card.querySelectorAll("[data-vtab]").forEach((x) => x.classList.toggle("on", x.dataset.vtab === t));
        card.querySelectorAll("[data-vpane]").forEach((x) => x.classList.toggle("hidden", x.dataset.vpane !== t));
      };
    });
    for (const id of ["vUp", "vDown", "vMaCol"]) {
      const inp = card.querySelector(`#${id}`);
      inp?.addEventListener("input", () => {
        const line = inp.parentElement?.querySelector(".tv-vol-line");
        if (line) line.style.background = inp.value;
      });
    }
    card.querySelector("[data-cancel]").onclick = () => this.closeModal();
    card.querySelector("[data-reset]").onclick = () => {
      ind.params = {};
      ind.colors = {};
      delete ind.style;
      delete ind.visibility;
      delete ind.priceLabel;
      this.closeModal();
      pane.render(false);
      this.persist();
    };
    card.querySelector("[data-ok]").onclick = () => {
      ind.params = {};
      card.querySelectorAll("[data-k]").forEach((el) => {
        ind.params[el.dataset.k] = el.dataset.type ? Number(el.value) : el.value;
      });
      const showMaChecked = card.querySelector("#vShowMA").checked;
      ind.params.showMA = showMaChecked ? "Yes" : "No";
      const upVal = card.querySelector("#vUp").value;
      const dnVal = card.querySelector("#vDown").value;
      const maVal = card.querySelector("#vMaCol").value;
      ind.colors = { value: upVal, ma: maVal };
      ind.style = {
        showVolume: card.querySelector("#vShowVol").checked,
        upColor: upVal,
        downColor: dnVal,
        showMA: showMaChecked,
        maColor: maVal,
        precision: card.querySelector("#vPrec").value,
        valuesInStatusLine: card.querySelector("#vStatusVals").checked,
        inputsInStatusLine: card.querySelector("#vStatusInputs").checked,
      };
      ind.visibility = {
        minutes: card.querySelector("#vVisMin").checked,
        hours: card.querySelector("#vVisHr").checked,
        days: card.querySelector("#vVisDay").checked,
        weeks: card.querySelector("#vVisWk").checked,
        months: card.querySelector("#vVisMo").checked,
      };
      delete ind.tf;
      ind.priceLabel = card.querySelector("#vPriceLabel").checked;
      this.closeModal();
      pane.render(false);
      this.persist();
    };
  }

  openSettings(initialTab = "symbol") {
    const s = this.settings;
    const look = { ...LOOK_DEFAULTS, ...s.look };
    const upVal = look.up || "#089981";
    const downVal = look.down || "#f23645";
    const borderUpVal = look.borderUp || upVal;
    const borderDownVal = look.borderDown || downVal;
    const wickUpVal = look.wickUp || upVal;
    const wickDownVal = look.wickDown || downVal;
    const tzOptions = [
      ["local", "My local time"],
      ["UTC", "UTC"],
      ["America/New_York", "(UTC-5) New York"],
      ["America/Chicago", "(UTC-6) Chicago"],
      ["America/Los_Angeles", "(UTC-8) Los Angeles"],
      ["Europe/London", "(UTC+0) London"],
      ["Europe/Berlin", "(UTC+1) Berlin"],
      ["Asia/Jerusalem", "(UTC+2) Jerusalem"],
      ["Asia/Dubai", "(UTC+4) Dubai"],
      ["Asia/Kolkata", "(UTC+5:30) Kolkata"],
      ["Asia/Singapore", "(UTC+8) Singapore"],
      ["Asia/Tokyo", "(UTC+9) Tokyo"],
      ["Australia/Sydney", "(UTC+10) Sydney"],
    ];
    const precOptions = [
      ["default", "Default"],
      ["0", "1"],
      ["1", "1/10"],
      ["2", "1/100"],
      ["3", "1/1000"],
      ["4", "1/10000"],
      ["5", "1/100000"],
      ["6", "1/1000000"],
      ["7", "1/10000000"],
      ["8", "1/100000000"],
    ];
    const curTz = look.timezone || (s.utc ? "UTC" : "local");
    const tabBtn = (id, label, svg) =>
      `<button class="tv-nav-item ${initialTab === id ? "on" : ""}" data-stab="${id}"><span class="tv-nav-ico">${svg}</span><span>${label}</span></button>`;
    const card = this.modal(
      "Settings",
      `<div class="tv-set-wrap">
        <nav class="tv-set-nav">
          ${tabBtn("symbol", "Symbol", '<svg viewBox="0 0 24 24"><path d="M8 4v3m0 10v3M6 7h4v10H6zm10-3v5m0 6v5m-2-11h4v6h-4z"/></svg>')}
          ${tabBtn("status", "Status line", '<svg viewBox="0 0 24 24"><path d="M4 6h16M4 11h11M4 16h14M4 20h8"/></svg>')}
          ${tabBtn("look", "Canvas", '<svg viewBox="0 0 24 24"><path d="M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z"/></svg>')}
          ${tabBtn("gen", "General", '<svg viewBox="0 0 24 24"><path d="M4 21v-7m0-4V3m8 18v-9m0-4V3m8 18v-5m0-4V3M1 14h6m2-6h6m2 8h6"/></svg>')}
          ${tabBtn("data", "Data sources", '<svg viewBox="0 0 24 24"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v6c0 1.66 3.58 3 8 3s8-1.34 8-3V5M4 11v6c0 1.66 3.58 3 8 3s8-1.34 8-3v-6"/></svg>')}
        </nav>
        <div class="tv-set-main">
          <div class="set-pane ${initialTab === "symbol" ? "" : "hidden"}" data-spane="symbol">
            <div class="tv-sec-title">CANDLES</div>
            <label class="tv-row"><input id="lPrevClose" type="checkbox" ${look.colorBasedOnPrevClose ? "checked" : ""}><span>Color bars based on previous close</span></label>
            <div class="tv-row tv-row-colors">
              <label class="tv-chk"><input id="lBody" type="checkbox" ${look.body !== false ? "checked" : ""}><span>Body</span></label>
              <div class="tv-swatches"><input id="lUp" type="color" value="${upVal}" title="Up body"><input id="lDown" type="color" value="${downVal}" title="Down body"></div>
            </div>
            <div class="tv-row tv-row-colors">
              <label class="tv-chk"><input id="lBorders" type="checkbox" ${look.borders ? "checked" : ""}><span>Borders</span></label>
              <div class="tv-swatches"><input id="lBorderUp" type="color" value="${borderUpVal}" title="Up border"><input id="lBorderDown" type="color" value="${borderDownVal}" title="Down border"></div>
            </div>
            <div class="tv-row tv-row-colors">
              <label class="tv-chk"><input id="lWicks" type="checkbox" ${look.wicks !== false ? "checked" : ""}><span>Wick</span></label>
              <div class="tv-swatches"><input id="lWickUp" type="color" value="${wickUpVal}" title="Up wick"><input id="lWickDown" type="color" value="${wickDownVal}" title="Down wick"></div>
            </div>
            <div class="tv-sec-title" style="margin-top:18px">DATA MODIFICATION</div>
            <div class="tv-row tv-row-select">
              <span>Precision</span>
              <select id="lPrecision">${precOptions.map(([v, t]) => `<option value="${v}" ${(look.precision || "default") === v ? "selected" : ""}>${t}</option>`).join("")}</select>
            </div>
            <div class="tv-row tv-row-select">
              <span>Timezone</span>
              <select id="lTimezone">${tzOptions.map(([v, t]) => `<option value="${v}" ${curTz === v ? "selected" : ""}>${t}</option>`).join("")}</select>
            </div>
          </div>

          <div class="set-pane ${initialTab === "status" ? "" : "hidden"}" data-spane="status">
            <div class="tv-sec-title">INSTRUMENT</div>
            <div class="tv-row tv-row-select">
              <label class="tv-chk"><input id="stTitle" type="checkbox" ${look.statusTitle !== false ? "checked" : ""}><span>Title</span></label>
              <select id="stTitleMode">
                <option value="ticker" ${(look.statusTitleMode || "ticker") === "ticker" ? "selected" : ""}>Ticker</option>
                <option value="full" ${look.statusTitleMode === "full" ? "selected" : ""}>Exchange and ticker</option>
              </select>
            </div>
            <label class="tv-row"><input id="stOhlc" type="checkbox" ${look.statusOhlc !== false ? "checked" : ""}><span>Chart values</span></label>
            <label class="tv-row"><input id="stBarChg" type="checkbox" ${look.statusBarChange !== false ? "checked" : ""}><span>Bar change values</span></label>
            <label class="tv-row"><input id="stVol" type="checkbox" ${look.statusVolume ? "checked" : ""}><span>Volume</span></label>
            <label class="tv-row"><input id="stLastChg" type="checkbox" ${look.statusLastDayChange ? "checked" : ""}><span>Last day change values</span></label>
            <div class="tv-sec-title" style="margin-top:18px">INDICATORS</div>
            <label class="tv-row"><input id="stIndTitles" type="checkbox" ${look.statusIndTitles !== false ? "checked" : ""}><span>Titles</span></label>
            <label class="tv-row tv-indent"><input id="stIndInputs" type="checkbox" ${look.statusIndInputs !== false ? "checked" : ""}><span>Inputs</span></label>
            <label class="tv-row"><input id="stIndVals" type="checkbox" ${look.statusIndValues !== false ? "checked" : ""}><span>Values</span></label>
            <div class="tv-row tv-row-slider">
              <label class="tv-chk"><input id="stBg" type="checkbox" ${look.statusBg ? "checked" : ""}><span>Background</span></label>
              <input id="stBgOp" type="range" min="0" max="100" value="${look.statusBgOpacity ?? 50}">
            </div>
            <label class="tv-chk"><input id="stQuickTrade" type="checkbox" ${look.quickTrade ? "checked" : ""}><span>Buy / Sell quick buttons</span></label>
          </div>

          <div class="set-pane ${initialTab === "look" ? "" : "hidden"}" data-spane="look">
            <div class="tv-sec-title">CANVAS</div>
            <div class="form-grid">
              <label class="field">Volume on the price chart<select id="sVol"><option value="1" ${s.volume ? "selected" : ""}>Show</option><option value="0" ${!s.volume ? "selected" : ""}>Hide</option></select></label>
              <label class="field">Grid lines<select id="lGrid">${[["both", "Both"], ["vert", "Vertical only"], ["horz", "Horizontal only"], ["none", "None"]].map(([v, t]) => `<option value="${v}" ${look.grid === v ? "selected" : ""}>${t}</option>`).join("")}</select></label>
              <label class="field">Background<select id="lBgOn"><option value="0" ${!look.bg ? "selected" : ""}>Follow the theme</option><option value="1" ${look.bg ? "selected" : ""}>My colour</option></select></label>
              <label class="field">Background colour<input id="lBg" type="color" value="${look.bg || "#131722"}"></label>
              <label class="field">Last price line<select id="lLine"><option value="1" ${look.priceLine !== false ? "selected" : ""}>Show</option><option value="0" ${look.priceLine === false ? "selected" : ""}>Hide</option></select></label>
              <label class="field">Countdown to bar close<select id="lCount"><option value="1" ${look.countdown !== false ? "selected" : ""}>Show</option><option value="0" ${look.countdown === false ? "selected" : ""}>Hide</option></select></label>
            </div>
          </div>

          <div class="set-pane ${initialTab === "gen" ? "" : "hidden"}" data-spane="gen">
            <div class="tv-sec-title">GENERAL</div>
            <div class="form-grid">
              <label class="field">Bars to load per chart<input id="sBars" type="number" min="200" max="${MAX_BARS}" step="100" value="${s.bars}"></label>
              <label class="field">After placing a drawing<select id="sStay"><option value="0" ${!s.stayInDrawMode ? "selected" : ""}>Back to cursor</option><option value="1" ${s.stayInDrawMode ? "selected" : ""}>Keep the tool</option></select></label>
              <label class="field">Latest candles<select id="sCentre"><option value="0" ${!s.centreLast ? "selected" : ""}>At the right edge</option><option value="35" ${s.centreLast ? "selected" : ""}>Last 35 in the centre</option></select></label>
              <label class="field">Crosshair across charts<select id="sSync"><option value="0" ${!s.syncCrosshair ? "selected" : ""}>Independent</option><option value="1" ${s.syncCrosshair ? "selected" : ""}>Synced</option></select></label>
            </div>
          </div>

          <div class="set-pane ${initialTab === "data" ? "" : "hidden"}" data-spane="data">
            <div class="tv-sec-title">DATA SOURCES</div>
            <div class="form-grid">
              <label class="field">US stock chart feed<select id="sStockFeed"><option value="yahoo" ${(s.stockFeed || "yahoo") === "yahoo" ? "selected" : ""}>Yahoo Finance (consolidated volume)</option><option value="auto" ${s.stockFeed === "auto" ? "selected" : ""}>Alpaca / Polygon first</option></select></label>
              <label class="field">Finviz data (when key set)<select id="sFinviz"><option value="1" ${s.useFinviz !== false ? "selected" : ""}>Enabled</option><option value="0" ${s.useFinviz === false ? "selected" : ""}>Disabled</option></select></label>
              <label class="field">Performance<select id="sAdj"><option value="0" ${!s.adjPerf ? "selected" : ""}>Unadjusted (Finviz / Yahoo)</option><option value="1" ${s.adjPerf ? "selected" : ""}>Dividend-adjusted (Yahoo)</option></select></label>
            </div>
            <p class="hint-text" style="margin-top:10px">Alpaca's free IEX feed only counts IEX volume (~2% of market). Switch US stock chart feed to <b>Yahoo Finance</b> for full consolidated volume.</p>
            <p class="hint-text" style="margin-top:6px">Optional API keys (Alpaca, Finviz, Polygon, OANDA) live locally in <code>data/feeds.json</code> and stay on your machine.</p>
          </div>
        </div>
      </div>`,
      {
        wide: true,
        foot: '<button class="btn" data-reset style="margin-right:auto">Defaults</button><button class="btn" data-cancel>Cancel</button><button class="btn primary" data-ok>Ok</button>',
      },
    );
    card.querySelectorAll("[data-stab]").forEach((b) => {
      b.onclick = () => {
        const t = b.dataset.stab;
        card.querySelectorAll("[data-stab]").forEach((x) => x.classList.toggle("on", x.dataset.stab === t));
        card.querySelectorAll("[data-spane]").forEach((x) => x.classList.toggle("hidden", x.dataset.spane !== t));
      };
    });
    card.querySelector("[data-cancel]").onclick = () => this.closeModal();
    card.querySelector("[data-reset]").onclick = () => {
      delete s.look;
      this.closeModal();
      this.persist();
      this.panes.forEach((p) => { p.applyTheme(); p.updateLegend(); });
    };
    card.querySelector("[data-ok]").onclick = async () => {
      const lookChanged = (v, def) => (v.toLowerCase() === def ? "" : v);
      const upHex = $("#lUp").value;
      const downHex = $("#lDown").value;
      const newTz = $("#lTimezone").value;
      const newBars = Math.max(200, Math.min(MAX_BARS, Number($("#sBars").value) || 3000));
      const newFeed = $("#sStockFeed").value;
      const newAdj = $("#sAdj").value === "1";
      const needsReload = newBars !== s.bars || newFeed !== s.stockFeed || newAdj !== !!s.adjPerf;
      s.look = {
        up: lookChanged(upHex, "#089981"),
        down: lookChanged(downHex, "#f23645"),
        body: $("#lBody").checked,
        colorBasedOnPrevClose: $("#lPrevClose").checked,
        bg: $("#lBgOn").value === "1" ? $("#lBg").value : "",
        grid: $("#lGrid").value,
        borders: $("#lBorders").checked,
        borderUp: lookChanged($("#lBorderUp").value, upHex.toLowerCase()),
        borderDown: lookChanged($("#lBorderDown").value, downHex.toLowerCase()),
        wicks: $("#lWicks").checked,
        wickUp: lookChanged($("#lWickUp").value, upHex.toLowerCase()),
        wickDown: lookChanged($("#lWickDown").value, downHex.toLowerCase()),
        precision: $("#lPrecision").value,
        timezone: newTz,
        priceLine: $("#lLine").value === "1",
        countdown: $("#lCount").value === "1",
        statusTitle: $("#stTitle").checked,
        statusTitleMode: $("#stTitleMode").value,
        statusOhlc: $("#stOhlc").checked,
        statusBarChange: $("#stBarChg").checked,
        statusVolume: $("#stVol").checked,
        statusLastDayChange: $("#stLastChg").checked,
        statusIndTitles: $("#stIndTitles").checked,
        statusIndInputs: $("#stIndInputs").checked,
        statusIndValues: $("#stIndVals").checked,
        statusBg: $("#stBg").checked,
        statusBgOpacity: Number($("#stBgOp").value) || 0,
        quickTrade: $("#stQuickTrade").checked,
      };
      Object.assign(s, {
        bars: newBars,
        utc: newTz === "UTC",
        volume: $("#sVol").value === "1",
        stayInDrawMode: $("#sStay").value === "1",
        syncCrosshair: $("#sSync").value === "1",
        centreLast: Number($("#sCentre").value) || 0,
        stockFeed: newFeed,
        useFinviz: $("#sFinviz").value === "1",
        adjPerf: newAdj,
      });
      this.closeModal();
      clearTimeout(this.saveTimer);
      this.state.panes = this.panes.map((p) => p.cfg);
      this.state.active = this.panes.indexOf(this.active);
      await api.put("/api/state", this.state);
      if (needsReload) {
        window.location.reload();
      } else {
        this.panes.forEach((p) => { p.applyTheme(); p.updateLegend(); });
      }
    };
  }

  syncCrosshair(src, p) {
    const utc = src.timeOfLogical(p.logical);
    for (const pane of this.panes) {
      if (pane === src || !pane.shown.length) continue;
      const l = pane.logicalOf(utc);
      const i = Math.max(0, Math.min(pane.shown.length - 1, Math.round(l)));
      const b = pane.shown[i];
      if (b) pane.chart.setCrosshairPosition(b.close, pane.times[i], pane.main);
    }
  }

  exportCsv() {
    const p = this.active;
    const extra = {};
    for (const ind of p.cfg.indicators) {
      const def = BY_ID[ind.id];
      const res = p.indResults[ind.uid] || {};
      for (const o of def?.outputs || [])
        if (Array.isArray(res[o.key])) extra[`${ind.id}_${o.key}`] = res[o.key];
    }
    const f = {
      time: "unix+iso",
      pattern: "YYYY-MM-DD HH:mm:ss",
      utc: true,
      delimiter: ",",
      decimals: null,
      decimalComma: false,
      header: true,
      off: [],
      ...this.settings.csv,
    };
    const cols = ["open", "high", "low", "close", "volume", ...Object.keys(extra)];
    const opt = (v, label, cur) =>
      `<option value="${esc(v)}" ${String(cur) === v ? "selected" : ""}>${esc(label)}</option>`;
    const card = this.modal(
      "Export chart data (CSV)",
      `<div class="form-grid">
      <label class="field">Time<select id="cTime">${opt("unix+iso", "Unix seconds and ISO", f.time)}${opt("unix", "Unix seconds", f.time)}${opt("unixms", "Unix milliseconds", f.time)}${opt("iso", "ISO (2026-11-24T14:30:00Z)", f.time)}${opt("custom", "My own pattern", f.time)}</select></label>
      <label class="field">Pattern<input id="cPat" value="${esc(f.pattern)}" placeholder="DD/MM/YYYY HH:mm"></label>
      <label class="field">Pattern time zone<select id="cUtc">${opt("1", "UTC", f.utc ? "1" : "0")}${opt("0", "My local time", f.utc ? "1" : "0")}</select></label>
      <label class="field">Separator<select id="cDelim">${opt(",", "Comma ,", f.delimiter)}${opt(";", "Semicolon ;", f.delimiter)}${opt("\t", "Tab", f.delimiter)}${opt("|", "Pipe |", f.delimiter)}</select></label>
      <label class="field">Decimals<input id="cDec" type="number" min="0" max="12" value="${f.decimals ?? ""}" placeholder="As is"></label>
      <label class="field">Decimal mark<select id="cComma">${opt("0", "Point 1234.5", f.decimalComma ? "1" : "0")}${opt("1", "Comma 1234,5", f.decimalComma ? "1" : "0")}</select></label>
      <label class="field">Header row<select id="cHead">${opt("1", "Yes", f.header ? "1" : "0")}${opt("0", "No", f.header ? "1" : "0")}</select></label>
    </div><h4>Columns</h4><div class="row-flex" style="flex-wrap:wrap;gap:6px 16px">${cols.map((k) => `<label class="hint-text"><input type="checkbox" data-col="${esc(k)}" ${f.off.includes(k) ? "" : "checked"}> ${esc(k)}</label>`).join("")}</div>
    <p class="hint-text">Pattern tokens: YYYY YY MM DD HH mm ss. Put the separator inside the pattern (YYYY.MM.DD,HH:mm) to get separate date and time columns, the way MetaTrader writes them. Your choices are remembered.</p>`,
      { foot: '<button class="btn" data-reset>Defaults</button><button class="btn primary" data-ok>Download</button>' },
    );
    card.querySelector("[data-reset]").onclick = () => {
      delete this.settings.csv;
      this.persist();
      this.closeModal();
      this.exportCsv();
    };
    card.querySelector("[data-ok]").onclick = async () => {
      const dec = $("#cDec").value;
      const off = [...card.querySelectorAll("[data-col]")].filter((el) => !el.checked).map((el) => el.dataset.col);
      this.settings.csv = {
        time: $("#cTime").value,
        pattern: $("#cPat").value || "YYYY-MM-DD HH:mm:ss",
        utc: $("#cUtc").value === "1",
        delimiter: $("#cDelim").value,
        decimals: dec === "" ? null : Math.max(0, Math.min(12, Number(dec))),
        decimalComma: $("#cComma").value === "1",
        header: $("#cHead").value === "1",
        off,
      };
      this.persist();
      const ext = this.settings.csv.delimiter === "\t" ? "tsv" : "csv";
      download(
        `${ticker(p.cfg.symbol)}-${p.cfg.tf}.${ext}`,
        toCsv(p.shown, extra, { ...this.settings.csv, columns: cols.filter((k) => !off.includes(k)) }),
      );
      this.closeModal();
    };
  }

  // ---------- keys ----------
  bindKeys() {
    document.addEventListener("keydown", (e) => {
      const typing = /INPUT|TEXTAREA|SELECT/.test(
        document.activeElement?.tagName,
      );
      if (e.key === "Escape") {
        if (!$("#modal").classList.contains("hidden")) return this.closeModal();
        if (this.tool !== "cursor") return this.setTool("cursor");
        if (this.active?.drawings.selected) {
          this.active.drawings.selected = null;
          this.active.drawings.update();
        }
        return;
      }
      if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
      if (
        (e.key === "Delete" || e.key === "Backspace") &&
        this.active?.deleteSelectedDrawing()
      ) {
        e.preventDefault();
        return;
      }
      if (!$("#modal").classList.contains("hidden")) return;
      if (/^[a-z0-9^]$/i.test(e.key)) {
        e.preventDefault();
        this.openSymbolSearch(e.key.toUpperCase());
      }
    });
  }

  // A drawn line as an alert condition: trend lines and rays are checked at the line's price on
  // each bar, on the server, so they fire with this tab closed.
  lineOperandFor(d) {
    const [a, b] = d.points;
    const line = (extend, label) => ({ kind: "line", label, line: { t1: a.time, p1: a.price, t2: b.time, p2: b.price, extend } });
    switch (d.type) {
      case "hline": return { kind: "value", v: Number(a.price.toPrecision(8)) };
      case "hray": return { kind: "line", label: "Horizontal ray", line: { t1: a.time, p1: a.price, t2: a.time + 1, p2: a.price, extend: "right" } };
      case "trend": return line("none", "Trend line (between its two points)");
      case "ray": return line("right", "Ray");
      case "extended": return line("both", "Extended line");
      case "channel": return line("none", "Channel's first line");
      default: return null;
    }
  }

  alertOnSelectedDrawing() {
    const d = this.active?.drawings.selected;
    if (d) {
      const right = this.lineOperandFor(d);
      if (!right) return this.toast("Alerts work on trend lines, rays, extended and horizontal lines.");
      return this.panels.openAlertDialog({ rules: [{ left: { kind: "price", field: "close" }, op: "crosses", right }] });
    }
    const maInds = (this.active?.cfg.indicators || []).filter((x) => x.id === "sma" || x.id === "ema");
    const activeHtml = maInds.length
      ? `<h4>On this chart</h4><div class="row-flex" style="flex-wrap:wrap;gap:6px;margin-bottom:10px">${maInds
          .map((x, idx) => {
            const len = Number(x.params?.length) || (x.id === "sma" ? 20 : 21);
            return `<button class="btn" data-ma-idx="${idx}">Price crosses ${x.id.toUpperCase()} (${len})</button>`;
          })
          .join("")}</div>`
      : "";
    const defLen = Number(maInds[0]?.params?.length) || 50;
    const defType = maInds[0]?.id || "sma";
    const card = this.modal(
      "Create chart alert",
      `${activeHtml}<h4>Based on Moving Average (SMA / EMA)</h4><div class="form-grid"><label class="field">Indicator<select id="alMaType"><option value="sma" ${defType === "sma" ? "selected" : ""}>SMA (Simple Moving Average)</option><option value="ema" ${defType === "ema" ? "selected" : ""}>EMA (Exponential Moving Average)</option></select></label><label class="field">Length<input id="alMaLen" type="number" min="1" step="1" value="${defLen}"></label><label class="field">Condition<select id="alMaOp"><option value="crosses">Crosses</option><option value="crossesAbove">Crosses up</option><option value="crossesBelow">Crosses down</option></select></label></div><p class="hint-text">Tip: To alert on a drawn line instead, click the line on the chart first, then click the bell icon.</p>`,
      {
        foot: '<button class="btn" data-price>Price alert</button><button class="btn primary" data-ma-ok>Create MA alert</button>',
      },
    );
    card.querySelectorAll("[data-ma-idx]").forEach((btn) => {
      btn.onclick = () => {
        const x = maInds[Number(btn.dataset.maIdx)];
        const len = Number(x.params?.length) || (x.id === "sma" ? 20 : 21);
        this.closeModal();
        this.panels.openAlertDialog({
          rules: [{ left: { kind: "price", field: "close" }, op: "crosses", right: { kind: "ind", id: x.id, params: { length: len }, output: "value" } }],
        });
      };
    });
    card.querySelector("[data-price]").onclick = () => {
      this.closeModal();
      this.panels.openAlertDialog();
    };
    card.querySelector("[data-ma-ok]").onclick = () => {
      const id = card.querySelector("#alMaType").value;
      const length = Math.max(1, Math.round(Number(card.querySelector("#alMaLen").value) || 20));
      const op = card.querySelector("#alMaOp").value;
      this.closeModal();
      this.panels.openAlertDialog({
        rules: [{ left: { kind: "price", field: "close" }, op, right: { kind: "ind", id, params: { length }, output: "value" } }],
      });
    };
  }

  // ---------- replay across charts ----------
  syncReplayFrom(pane, bar) {
    if (!bar) return;
    const end = bar.time + parseTf(pane.cfg.tf).seconds;
    for (const p of this.panes) if (p !== pane && p.bars.length && !(p.replay && !p.replay.follower)) p.replayTo(end);
  }
  onReplayStart(pane) {
    if (this.settings.syncReplay && !pane.replay?.follower) this.syncReplayFrom(pane, pane.bars[pane.replay.index]);
    this.syncToolbar();
    this.panels?.onReplayChange?.();
  }
  onReplayBar(pane, bar) {
    if (this.settings.syncReplay && !pane.replay?.follower) this.syncReplayFrom(pane, bar);
    this.panels?.onReplayBar?.(pane, bar);
  }
  onReplayStop(pane) {
    for (const p of this.panes) if (p !== pane && p.replay?.follower) p.stopReplay();
    this.syncToolbar();
    this.panels?.onReplayChange?.();
  }

  // The Academy ribbon: hidden for a week after it's closed.
  showRibbon() {
    const el = $("#ribbon");
    let hiddenUntil = 0;
    try { hiddenUntil = Number(localStorage.getItem("qt-ribbon-hidden-until")) || 0; } catch { /* storage off */ }
    if (Date.now() < hiddenUntil) return;
    el.classList.remove("hidden");
    document.body.classList.add("has-ribbon");
    el.querySelector(".ribbon-x").onclick = () => {
      el.classList.add("hidden");
      document.body.classList.remove("has-ribbon");
      try { localStorage.setItem("qt-ribbon-hidden-until", String(Date.now() + 7 * 86400e3)); } catch { /* storage off */ }
    };
  }

  // ---------- prices, alerts, status ----------
  // Pass the latest quotes to every pane so each can show its extended-hours price tag.
  setExtendedQuotes(quotes) {
    for (const p of this.panes || []) p.setExtended?.(quotes[p.cfg.symbol]);
  }

  onPrice(symbol, price) {
    this.prices[symbol] = price;
    for (const fn of this.priceListeners) fn(symbol, price);
  }
  setFeedMeta(symbol, meta) {
    this.feedMeta ||= {};
    const prev = this.feedMeta[symbol];
    if (prev && prev.source === meta.source && prev.mode === meta.mode) return;
    this.feedMeta[symbol] = meta;
    for (const p of this.panes || []) {
      if (p.cfg.symbol === symbol) p.updateLegend();
    }
  }

  listenAlerts() {
    const es = new EventSource("/api/events");
    es.addEventListener("alert", (m) => {
      const e = JSON.parse(m.data);
      this.toast(`Alert: ${e.text}`, "alert", 12000);
      this.beep();
      if ("Notification" in window && Notification.permission === "granted")
        new Notification("Quant Terminal alert", { body: e.text });
      this.panels?.onAlertFired?.(e);
    });
    es.addEventListener("alert-delivery", (m) => {
      const e = JSON.parse(m.data);
      if (typeof e.telegram === "string" && e.telegram.startsWith("failed"))
        this.toast(`Telegram ${e.telegram}`, "err", 12000);
      this.panels?.onAlertDelivery?.(e);
    });
  }

  beep() {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const o = ctx.createOscillator(),
        g = ctx.createGain();
      o.connect(g);
      g.connect(ctx.destination);
      o.frequency.value = 880;
      g.gain.value = 0.08;
      o.start();
      o.stop(ctx.currentTime + 0.25);
    } catch {
      /* no audio */
    }
  }

  async checkHealth() {
    try {
      const h = await api.get("/api/health");
      const failing = Object.entries(h.providers || {})
        .filter(([, v]) => !v.ok)
        .map(([k]) => k);
      this.setStatus(
        failing.length ? "warn" : "ok",
        failing.length
          ? `Some sources are failing (${failing.join(", ")}); fallbacks are in use.`
          : "All data sources responding",
      );
    } catch {
      this.setStatus(
        "bad",
        "The local server is not responding. Is it still running?",
      );
    }
  }
  setStatus(level, title) {
    const el = $("#status");
    el.className = `status ${level}`;
    if (title) el.title = title;
  }

  toast(text, kind = "", ms = 3500) {
    const el = document.createElement("div");
    el.className = `toast ${kind}`;
    el.textContent = text;
    $("#toasts").appendChild(el);
    setTimeout(() => el.remove(), ms);
  }
}

const app = new App();
window.app = app;
app.init().catch((e) => {
  console.error(e);
  document.body.insertAdjacentHTML(
    "beforeend",
    `<div class="toast err" style="position:fixed;left:20px;bottom:20px">Startup failed: ${esc(e.message)}</div>`,
  );
});
