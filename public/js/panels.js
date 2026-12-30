// Side panel (watchlist, alerts, calendar) and bottom panel (tester, screener, heatmap, paper, editor).
import {
  api,
  download,
  esc,
  safeColor,
  fmtPrice,
  fmtPct,
  fmtNum,
  ticker,
  exchange,
} from "./api.js";
import { INDICATORS, BY_ID, registerIndicator } from "../lib/indicators.js";
import { mountPtqCheck, renderPtqTab } from "./ptq.js";
import { openTelegramSettings } from "./telegram.js";
import { renderNews, renderSeasonals, renderFinancials } from "./research.js";
import { mountQuantChecks } from "./quantui.js";
import { makeResizable, LIMITS } from "./resize.js";
import { TOOL_BY_ID } from "./drawings.js";
import { moveSymbol, shownLists, sortSectionedSymbols, SORTS, watchlistShowsPreColumns } from "./watchlist.js";
import { syncBrackets } from "./paper.js";
import { initPortfolioUI } from "./portfolio.js";
import { initAlgoUI } from "./algo.js";
import {
  backtest,
  tradesCsv,
  EXAMPLE_STRATEGIES,
  OPS,
  magnifierTf,
} from "../lib/backtest.js";
import { parseTf } from "../lib/series.js";

const $ = (s, el = document) => el.querySelector(s);
const LW = window.LightweightCharts;
const css = (n) =>
  getComputedStyle(document.documentElement).getPropertyValue(n).trim();


// ---------- operand picker (shared by tester, alerts, screener scans) ----------
const PRICE = [
  "close",
  "open",
  "high",
  "low",
  "volume",
  "hl2",
  "hlc3",
  "ohlc4",
];
const OP_LABEL = {
  ">": "is above",
  "<": "is below",
  ">=": "is at or above",
  "<=": "is at or below",
  crossesAbove: "crosses above",
  crossesBelow: "crosses below",
  crosses: "crosses",
};
const outputsOf = (def) => [
  ...def.outputs.map((o) => o.key),
  ...(def.id === "supertrend" ? ["direction"] : []),
];
const mainInput = (def) =>
  (def.inputs || []).find((i) => i.type === "int" || i.type === "float");

function operandHtml(o) {
  const val =
    o.kind === "line"
      ? "l"
      : o.kind === "value"
        ? "v"
        : o.kind === "price"
          ? `p:${o.field}`
          : `i:${o.id}`;
  const opts = [
    o.kind === "line" ? `<option value="l" selected>${esc(o.label || "Drawn line")}</option>` : "",
    `<optgroup label="Price">${PRICE.map((f) => `<option value="p:${f}" ${val === `p:${f}` ? "selected" : ""}>${f === "close" ? "Price (close)" : f}</option>`).join("")}</optgroup>`,
    `<option value="v" ${val === "v" ? "selected" : ""}>Value</option>`,
    `<optgroup label="Indicators">${INDICATORS.filter((d) => d.outputs.length)
      .map(
        (d) =>
          `<option value="i:${esc(d.id)}" ${val === `i:${d.id}` ? "selected" : ""}>${esc(d.name)}</option>`,
      )
      .join("")}</optgroup>`,
  ].join("");
  let extra = "";
  if (o.kind === "value")
    extra = `<input class="num" data-v type="number" step="any" value="${o.v ?? 0}">`;
  if (o.kind === "ind") {
    const def = BY_ID[o.id];
    const mi = def && mainInput(def);
    if (mi)
      extra += `<input class="num" data-p="${mi.key}" type="number" step="any" title="${esc(mi.label)}" value="${o.params?.[mi.key] ?? mi.default}">`;
    const outs = def ? outputsOf(def) : [];
    if (outs.length > 1)
      extra += `<select data-out>${outs.map((k) => `<option ${k === o.output ? "selected" : ""}>${k}</option>`).join("")}</select>`;
  }
  const lineData = o.kind === "line" ? ` data-line="${esc(JSON.stringify(o.line))}" data-label="${esc(o.label || "Drawn line")}"` : "";
  return `<span class="operand"${lineData}><select data-kind>${opts}</select>${extra}</span>`;
}

function readOperand(span) {
  const k = span.querySelector("[data-kind]").value;
  if (k === "l") return { kind: "line", line: JSON.parse(span.dataset.line), label: span.dataset.label };
  if (k === "v")
    return {
      kind: "value",
      v: Number(span.querySelector("[data-v]")?.value || 0),
    };
  if (k.startsWith("p:")) return { kind: "price", field: k.slice(2) };
  const id = k.slice(2),
    def = BY_ID[id];
  const params = {};
  const p = span.querySelector("[data-p]");
  if (p) params[p.dataset.p] = Number(p.value);
  return {
    kind: "ind",
    id,
    params,
    output: span.querySelector("[data-out]")?.value || outputsOf(def)[0],
  };
}

function ruleHtml(r) {
  return `<div class="rule">${operandHtml(r.left)}<select data-op>${OPS.map((o) => `<option value="${o}" ${o === r.op ? "selected" : ""}>${OP_LABEL[o]}</option>`).join("")}</select>${operandHtml(r.right)}<button class="x" title="Remove">&times;</button></div>`;
}

function bindRules(container, onChange = () => {}) {
  container.addEventListener("change", (e) => {
    const span = e.target.closest(".operand");
    if (span && e.target.matches("[data-kind]")) {
      const k = e.target.value;
      const o =
        k === "v"
          ? { kind: "value", v: 0 }
          : k.startsWith("p:")
            ? { kind: "price", field: k.slice(2) }
            : {
                kind: "ind",
                id: k.slice(2),
                params: {},
                output: outputsOf(BY_ID[k.slice(2)])[0],
              };
      span.outerHTML = operandHtml(o);
    }
    onChange();
  });
  container.addEventListener("click", (e) => {
    if (e.target.matches(".rule .x")) {
      e.target.closest(".rule").remove();
      onChange();
    }
  });
}

const readRules = (container) =>
  [...container.querySelectorAll(".rule")].map((r) => {
    const ops = r.querySelectorAll(".operand");
    return {
      left: readOperand(ops[0]),
      op: r.querySelector("[data-op]").value,
      right: readOperand(ops[1]),
    };
  });

function compileRules(groups) {
  const indicators = {};
  const ref = (o) => {
    if (o.kind === "line") return { line: o.line };
    if (o.kind === "value") return Number(o.v);
    if (o.kind === "price") return o.field;
    const key = `${o.id}_${Object.values(o.params || {}).join("_")}`.replace(
      /[^a-z0-9_]/gi,
      "_",
    );
    indicators[key] = { id: o.id, params: o.params || {} };
    return `${key}.${o.output}`;
  };
  const out = { indicators };
  for (const [name, rules] of Object.entries(groups))
    out[name] = rules.map((r) => ({
      left: ref(r.left),
      op: r.op,
      right: ref(r.right),
    }));
  return out;
}

function toOperand(x, indicators) {
  if (x && typeof x === "object" && x.line) return { kind: "line", line: x.line, label: "Drawn line" };
  if (typeof x === "number") return { kind: "value", v: x };
  if (PRICE.includes(x)) return { kind: "price", field: x };
  const [k, out] = String(x).split(".");
  const s = indicators[k];
  const def = BY_ID[s?.id];
  if (!def) return { kind: "value", v: 0 };
  return {
    kind: "ind",
    id: s.id,
    params: { ...(s.params || {}) },
    output: out || s.output || outputsOf(def)[0],
  };
}

const defaultRule = () => ({
  left: { kind: "price", field: "close" },
  op: "crossesAbove",
  right: { kind: "ind", id: "ema", params: { length: 50 }, output: "value" },
});

// ==========================================================================================
export function initPanels(app) {
  const side = $("#sideBody"),
    sideLower = $("#sideLowerBody"),
    bottom = $("#bottomBody"),
    bottomEl = $("#bottom");
  let sideTab = "watchlist",
    sideLowerTab = "snapshot",
    bottomTab = "tester",
    alertTab = "alerts",
    alertSearch = "",
    alertSearchOpen = false,
    alertSort = "newest";
  const P = {};
  const portfolioUI = initPortfolioUI({ app, api, ticker, exchange, fmtPrice, fmtNum, fmtPct });
  const algoUI = initAlgoUI({ app, api });
  const redraw = () => { if (bottomTab === "heatmap" && !bottomEl.classList.contains("collapsed")) drawHeatmap(); };
  makeResizable(bottomEl, bottomEl.parentElement, { axis: "y", key: "qt-bottom-height", limits: LIMITS.bottom, onResize: redraw });
  makeResizable($(".side"), $(".main"), { axis: "x", key: "qt-side-width", limits: LIMITS.side });
  makeResizable($(".side-lower"), $(".side"), { axis: "y", key: "qt-side-lower-height", limits: { min: 100, keepChart: 120, fallback: 280 } });

  // ---------- tabs ----------
  const sideEl = document.querySelector(".side");
  const sideBtn = $("#sideToggle");
  try {
    if (localStorage.getItem("qt_side_hidden") === "1") sideEl?.classList.add("hidden");
  } catch { /* storage off */ }
  const syncSideBtn = () => {
    const open = sideEl && !sideEl.classList.contains("hidden");
    if (sideBtn) sideBtn.classList.toggle("active", Boolean(open));
    document.querySelectorAll("#sideRail button[data-tab]").forEach((b) =>
      b.classList.toggle("active", Boolean(open && b.dataset.tab === sideTab)),
    );
    document.querySelectorAll("#sideRail button[data-lower]").forEach((b) =>
      b.classList.toggle("active", Boolean(open && b.dataset.lower === sideLowerTab)),
    );
  };
  const setSideOpen = (open) => {
    if (!sideEl) return;
    sideEl.classList.toggle("hidden", !open);
    try { localStorage.setItem("qt_side_hidden", open ? "0" : "1"); } catch { /* storage off */ }
    syncSideBtn();
    window.dispatchEvent(new Event("resize"));
  };
  syncSideBtn();
  if (sideBtn && sideEl) {
    sideBtn.onclick = () => setSideOpen(sideEl.classList.contains("hidden"));
  }
  $("#sideTabs").onclick = (e) => {
    const t = e.target.dataset.tab;
    if (t) showSide(t);
  };
  $("#sideLowerTabs").onclick = (e) => {
    const t = e.target.dataset.tab;
    if (t) showSideLower(t);
  };
  $("#sideRail").onclick = (e) => {
    const btn = e.target.closest("button");
    if (!btn) return;
    const t = btn.dataset.tab;
    const l = btn.dataset.lower;
    const isOpen = sideEl && !sideEl.classList.contains("hidden");
    if (t) {
      if (isOpen && t === sideTab) return setSideOpen(false);
      if (!isOpen) setSideOpen(true);
      return showSide(t);
    }
    if (l) {
      if (isOpen && l === sideLowerTab) return setSideOpen(false);
      if (!isOpen) setSideOpen(true);
      return showSideLower(l);
    }
  };
  $("#bottomTabs").onclick = (e) => {
    const t = e.target.closest("[data-tab]")?.dataset.tab;
    if (t) showBottom(t, true);
  };
  $("#bottomToggle").onclick = () => {
    bottomEl.classList.toggle("collapsed");
    if (!bottomEl.classList.contains("collapsed")) renderBottom();
  };

  function showSide(t) {
    if (t === "calendar" || t === "news") return showSideLower(t);
    sideTab = t;
    if (sideEl?.classList.contains("hidden")) setSideOpen(true);
    document
      .querySelectorAll("#sideTabs button")
      .forEach((b) => b.classList.toggle("active", b.dataset.tab === t));
    syncSideBtn();
    renderSide();
  }
  function showSideLower(t) {
    sideLowerTab = t;
    if (sideEl?.classList.contains("hidden")) setSideOpen(true);
    document
      .querySelectorAll("#sideLowerTabs button")
      .forEach((b) => b.classList.toggle("active", b.dataset.tab === t));
    syncSideBtn();
    renderSideLower();
  }
  function showBottom(t, toggle = false) {
    if (
      toggle &&
      t === bottomTab &&
      !bottomEl.classList.contains("collapsed")
    ) {
      bottomEl.classList.add("collapsed");
      return;
    }
    bottomTab = t;
    bottomEl.classList.remove("collapsed");
    document
      .querySelectorAll("#bottomTabs [data-tab]")
      .forEach((b) => b.classList.toggle("active", b.dataset.tab === t));
    renderBottom();
  }
  const renderSide = () =>
    ({
      watchlist: renderWatchlist,
      alerts: renderAlerts,
      objects: renderObjects,
    })[sideTab]();
  const renderSideLower = () =>
    ({
      calendar: renderCalendar,
      news: () => renderNews(sideLower, app),
      snapshot: renderSnapshot,
    })[sideLowerTab]();
  const renderBottom = () => {
    if (!bottomEl.classList.contains("collapsed"))
      ({
        tester: renderTester,
        screener: renderScreener,
        heatmap: renderHeatmap,
        seasonals: () => renderSeasonals(bottom, app),
        financials: () => renderFinancials(bottom, app),
        paper: renderPaper,
        portfolio: () => portfolioUI.render(bottom),
        algo: () => algoUI.render(bottom),
        editor: renderEditor,
        ptq: () => renderPtqTab(bottom, app),
      })[bottomTab]();
  };

  // ======================= WATCHLIST =======================
  let quotes = {};
  function wlSymbols() {
    return app.state.watchlists[app.state.activeWatchlist] || [];
  }
  const showAll = () => !!app.state.watchlistShowAll;
  const WL_COLORS = [
    ["#ef5350", "Red"],
    ["#26a69a", "Green"],
    ["#3b82f6", "Blue"],
    ["#f59e0b", "Amber"],
    ["#ab47bc", "Purple"],
    ["", "Clear"],
  ];
  const isSection = (s) => String(s).startsWith("###");
  const sectionName = (s) => String(s).slice(3);
  function openColorPopover(anchor, curColor, onPick) {
    document.querySelector(".chart-ctx")?.remove();
    const r = anchor.getBoundingClientRect();
    const pop = document.createElement("div");
    pop.className = "chart-ctx";
    pop.style.left = `${Math.min(window.innerWidth - 160, r.left)}px`;
    pop.style.top = `${r.bottom + 4}px`;
    pop.innerHTML = `<div class="ctx-colors">${WL_COLORS.filter(([c]) => c).map(([c, l]) => `<button class="ctx-swatch" data-c="${c}" style="background:${c};${curColor === c ? "outline:2px solid #fff;" : ""}" title="${l}"></button>`).join("")}<button data-c="" style="padding:2px 6px;font-size:11px;margin-left:2px" title="Clear flag">✕</button></div>`;
    document.body.appendChild(pop);
    const close = () => { pop.remove(); window.removeEventListener("mousedown", onOut, true); };
    const onOut = (ev) => { if (!pop.contains(ev.target)) close(); };
    window.addEventListener("mousedown", onOut, true);
    pop.onclick = (ev) => {
      const b = ev.target.closest("[data-c]");
      if (!b) return;
      close();
      onPick(b.dataset.c);
    };
  }
  function renderWatchlist() {
    const names = Object.keys(app.state.watchlists);
    const listFlags = app.state.wlListColors || {};
    const listCol = safeColor(listFlags[app.state.activeWatchlist], "");
    const activeLabel = showAll() ? "All lists" : app.state.activeWatchlist;
    side.innerHTML = `<div class="wl-head"><button class="btn small wl-drop-btn" id="wlDropBtn" title="Switch or manage watchlists"><span style="display:inline-flex;align-items:center;gap:6px;min-width:0">${!showAll() ? `<span style="font-size:15px;line-height:1;color:${listCol || "var(--muted)"};opacity:${listCol ? 1 : 0.5}">⚑</span>` : ""}<span class="wl-name">${esc(activeLabel)}</span></span><span class="muted">▾</span></button><button class="btn small" id="wlAdvBtn" title="Advanced view (expanded table)">⊞</button><button class="btn small" id="wlNew" title="New list">+ List</button><input type="file" id="wlFileIn" accept=".txt,.csv" style="display:none"></div>
      <div style="padding:8px;display:flex;gap:6px"><div class="wl-add-wrap"><input class="in" id="wlAdd" placeholder="Add symbol to ${esc(app.state.activeWatchlist)}…" autocomplete="off"><div class="wl-drop hidden" id="wlDrop"></div></div><select class="in" id="wlSort" style="width:auto" title="Sort the list">${Object.entries(SORTS).map(([k, l]) => `<option value="${k}" ${k === (app.state.watchlistSort || "own") ? "selected" : ""}>${l}</option>`).join("")}</select></div><div id="wlRows"></div>`;
    $("#wlSort").onchange = (e) => {
      app.state.watchlistSort = e.target.value;
      app.persist();
      drawRows();
    };
    $("#wlAdvBtn").onclick = () => openWlAdvancedModal();
    const createList = () => {
      const n = prompt("Name for the new list:");
      if (!n || app.state.watchlists[n]) return;
      app.state.watchlists[n] = [];
      app.state.activeWatchlist = n;
      app.state.watchlistShowAll = false;
      app.persist();
      renderWatchlist();
    };
    const renameList = () => {
      const oldName = app.state.activeWatchlist;
      const n = prompt(`Rename "${oldName}" to:`, oldName)?.trim();
      if (!n || n === oldName) return;
      if (app.state.watchlists[n]) return app.toast("A list with that name already exists.", "err");
      const next = {};
      for (const [k, v] of Object.entries(app.state.watchlists)) next[k === oldName ? n : k] = v;
      app.state.watchlists = next;
      if (app.state.wlListColors?.[oldName]) {
        app.state.wlListColors[n] = app.state.wlListColors[oldName];
        delete app.state.wlListColors[oldName];
      }
      app.state.activeWatchlist = n;
      app.persist();
      renderWatchlist();
    };
    const copyList = () => {
      const src = app.state.activeWatchlist;
      const n = prompt("Name for the copy:", `${src} copy`)?.trim();
      if (!n) return;
      if (app.state.watchlists[n]) return app.toast("A list with that name already exists.", "err");
      app.state.watchlists[n] = [...(app.state.watchlists[src] || [])];
      if (app.state.wlListColors?.[src]) app.state.wlListColors[n] = app.state.wlListColors[src];
      app.state.activeWatchlist = n;
      app.state.watchlistShowAll = false;
      app.persist();
      renderWatchlist();
    };
    const addSection = () => {
      const s = prompt("Section title (e.g. Tech, Swing, Long-term):")?.trim();
      if (!s) return;
      app.state.watchlistShowAll = false;
      app.state.watchlistSort = "own";
      wlSymbols().push(`###${s}`);
      app.persist();
      renderWatchlist();
    };
    const clearList = () => {
      const curName = app.state.activeWatchlist;
      if (!confirm(`Remove all symbols from "${curName}"?`)) return;
      app.state.watchlists[curName] = [];
      app.persist();
      renderWatchlist();
    };
    const deleteList = () => {
      if (names.length < 2) return app.toast("Keep at least one list.");
      if (!confirm(`Delete the list "${app.state.activeWatchlist}"?`)) return;
      delete app.state.watchlists[app.state.activeWatchlist];
      app.state.activeWatchlist = Object.keys(app.state.watchlists)[0];
      app.persist();
      renderWatchlist();
    };
    $("#wlFileIn").onchange = async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const text = await file.text();
      const rawTokens = text.split(/[\r\n,;]+/).map((x) => x.trim().replace(/^["']|["']$/g, "")).filter((x) => x && !/^symbol$|^ticker$/i.test(x));
      if (!rawTokens.length) return app.toast("No symbols found in file.", "err");
      const list = wlSymbols();
      let added = 0;
      for (const tok of rawTokens.slice(0, 100)) {
        if (tok.startsWith("###")) { list.push(tok); added++; continue; }
        try {
          const r = await api.get(`/api/resolve?symbol=${encodeURIComponent(tok)}`);
          if (!list.includes(r.id)) { list.push(r.id); added++; }
        } catch { /* skip unresolved */ }
      }
      app.persist();
      drawRows();
      refreshQuotes();
      app.toast(`Imported ${added} item${added === 1 ? "" : "s"} into ${app.state.activeWatchlist}.`);
    };
    $("#wlNew").onclick = createList;
    $("#wlDropBtn").onclick = (e) => {
      document.querySelector(".chart-ctx")?.remove();
      const r = e.currentTarget.getBoundingClientRect();
      const menu = document.createElement("div");
      menu.className = "chart-ctx";
      menu.style.minWidth = "220px";
      menu.style.maxHeight = "75vh";
      menu.style.overflowY = "auto";
      menu.style.left = `${Math.max(8, Math.min(window.innerWidth - 230, r.left))}px`;
      menu.style.top = `${r.bottom + 4}px`;
      const swatches = WL_COLORS.filter(([c]) => c).map(([c, l]) => `<button class="ctx-swatch" data-lc="${c}" style="background:${c};${listCol === c ? "outline:2px solid #fff;" : ""}" title="Flag ${l}"></button>`).join("");
      const listItems = names.map((n) => {
        const c = safeColor(listFlags[n], "");
        const isAct = !showAll() && n === app.state.activeWatchlist;
        return `<button class="wl-menu-item ${isAct ? "active" : ""}" data-pick="${esc(n)}"><span>${esc(n)}</span><span style="font-size:15px;line-height:1;color:${c || "var(--muted)"};opacity:${c ? 1 : 0.35}">⚑</span></button>`;
      }).join("");
      menu.innerHTML = `<div class="ctx-colors"><span class="muted" style="font-size:11px;margin-right:2px">Flag</span>${swatches}<button data-lc="" style="padding:2px 6px;font-size:11px;margin-left:2px" title="Clear flag">✕</button></div>
        <button data-wact="alert">Add alert on the list…</button>
        <button data-wact="cols">Customize columns…</button>
        <button data-wact="copy">Make a copy…</button>
        <button data-wact="rename">Rename</button>
        <button data-wact="section">Add section</button>
        <button data-wact="clear">Clear list</button>
        <div class="ctx-sep"></div>
        <button data-wact="new">Create new list…</button>
        <button data-wact="tv">Import from TradingView URL…</button>
        <button data-wact="upload">Upload list (.txt / .csv)…</button>
        <button data-wact="export">Download list</button>
        <button data-wact="del" style="color:var(--down)">Delete list</button>
        <div class="ctx-sep"></div>
        <div class="wl-menu-sec">Watchlists</div>
        <button class="wl-menu-item ${showAll() ? "active" : ""}" data-pick=""><span>All lists</span></button>
        ${listItems}`;
      document.body.appendChild(menu);
      const close = () => { menu.remove(); window.removeEventListener("mousedown", onOut, true); window.removeEventListener("keydown", onKey); };
      const onOut = (ev) => { if (!menu.contains(ev.target)) close(); };
      const onKey = (ev) => { if (ev.key === "Escape") close(); };
      window.addEventListener("mousedown", onOut, true);
      window.addEventListener("keydown", onKey);
      menu.onclick = (ev) => {
        const lcBtn = ev.target.closest("[data-lc]");
        if (lcBtn) {
          app.state.wlListColors ||= {};
          if (lcBtn.dataset.lc) app.state.wlListColors[app.state.activeWatchlist] = lcBtn.dataset.lc;
          else delete app.state.wlListColors[app.state.activeWatchlist];
          app.persist();
          close();
          return renderWatchlist();
        }
        const pickBtn = ev.target.closest("[data-pick]");
        if (pickBtn) {
          const val = pickBtn.dataset.pick;
          app.state.watchlistShowAll = !val;
          if (val) app.state.activeWatchlist = val;
          app.persist();
          close();
          renderWatchlist();
          return refreshQuotes();
        }
        const act = ev.target.closest("[data-wact]")?.dataset.wact;
        if (!act) return;
        close();
        if (act === "alert") openAlertDialog({ scope: app.state.activeWatchlist });
        else if (act === "cols") openWlColsModal();
        else if (act === "copy") copyList();
        else if (act === "rename") renameList();
        else if (act === "section") addSection();
        else if (act === "clear") clearList();
        else if (act === "new") createList();
        else if (act === "tv") {
          const url = prompt("Paste a public TradingView watchlist URL (e.g. https://www.tradingview.com/watchlists/344689081/):")?.trim();
          if (!url) return;
          app.toast("Importing TradingView watchlist…");
          api.post("/api/watchlist/import-tv", { url }).then((res) => {
            if (!res.symbols?.length) return app.toast("No symbols found in that watchlist.", "err");
            let listName = res.name || "TradingView";
            if (app.state.watchlists[listName]) {
              const over = confirm(`"${listName}" already exists. OK to replace it, Cancel to create a new copy.`);
              if (!over) {
                let k = 2;
                while (app.state.watchlists[`${listName} (${k})`]) k++;
                listName = `${listName} (${k})`;
              }
            }
            app.state.watchlists[listName] = res.symbols;
            app.state.activeWatchlist = listName;
            app.state.watchlistShowAll = false;
            app.persist();
            renderWatchlist();
            refreshQuotes();
            app.toast(`Imported ${res.symbols.length} symbols into "${listName}".`);
          }).catch((err) => app.toast(err.message, "err"));
        }
        else if (act === "upload") $("#wlFileIn").click();
        else if (act === "export") download(`${app.state.activeWatchlist}.txt`, wlSymbols().map((s) => isSection(s) ? s : ticker(s)).join("\n"), "text/plain");
        else if (act === "del") deleteList();
      };
    };
    const wlIn = $("#wlAdd"),
      wlDrop = $("#wlDrop");
    let wlRes = [],
      wlSel = 0,
      wlTimer;
    const addToWl = (sym) => {
      const list = wlSymbols();
      if (!list.includes(sym)) list.push(sym);
      wlIn.value = "";
      wlRes = [];
      wlDrop.classList.add("hidden");
      app.persist();
      drawRows();
      refreshQuotes();
    };
    const drawDrop = () => {
      if (!wlRes.length) {
        wlDrop.classList.add("hidden");
        return;
      }
      wlDrop.innerHTML = wlRes
        .slice(0, 12)
        .map(
          (r, i) =>
            `<div class="item ${i === wlSel ? "sel" : ""}" data-sym="${esc(r.symbol)}"><span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap"><b>${esc(ticker(r.symbol))}</b> <span class="muted">${esc(r.name || "")}</span></span><span class="meta">${esc(r.exchange || r.type || "")}</span></div>`,
        )
        .join("");
      wlDrop.classList.remove("hidden");
    };
    wlIn.oninput = () => {
      clearTimeout(wlTimer);
      const v = wlIn.value.trim();
      if (!v) {
        wlRes = [];
        return drawDrop();
      }
      wlTimer = setTimeout(async () => {
        try {
          const res = await api.search(v);
          if (wlIn.value.trim() === v) {
            wlRes = res;
            wlSel = 0;
            drawDrop();
          }
        } catch {
          wlRes = [];
          drawDrop();
        }
      }, 180);
    };
    wlDrop.onmousedown = (e) => {
      e.preventDefault();
      const item = e.target.closest("[data-sym]");
      if (item) addToWl(item.dataset.sym);
    };
    wlIn.onblur = () => setTimeout(() => wlDrop.classList.add("hidden"), 120);
    wlIn.onkeydown = async (e) => {
      if (e.key === "ArrowDown" && wlRes.length) {
        wlSel = Math.min(wlSel + 1, Math.min(wlRes.length, 12) - 1);
        drawDrop();
        return e.preventDefault();
      }
      if (e.key === "ArrowUp" && wlRes.length) {
        wlSel = Math.max(wlSel - 1, 0);
        drawDrop();
        return e.preventDefault();
      }
      if (e.key === "Escape") {
        wlDrop.classList.add("hidden");
        return;
      }
      if (e.key !== "Enter" || !wlIn.value.trim()) return;
      if (wlRes[wlSel]?.symbol && !wlDrop.classList.contains("hidden")) {
        return addToWl(wlRes[wlSel].symbol);
      }
      try {
        const r = await api.get(
          `/api/resolve?symbol=${encodeURIComponent(wlIn.value.trim())}`,
        );
        addToWl(r.id);
      } catch (err) {
        app.toast(err.message, "err");
      }
    };
    const rows = $("#wlRows");
    rows.onclick = (e) => {
      if (e.target.closest("#wlColsBtn")) return openWlColsModal();
      const sortEl = e.target.closest("[data-wsort]");
      if (sortEl) {
        const k = sortEl.dataset.wsort;
        const cycles = {
          name: ["az", "za", "own"],
          price: ["priceDown", "priceUp", "own"],
          chg: ["chgDown", "chgUp", "own"],
          pre: ["preDown", "preUp", "own"],
          vol: ["volDown", "volUp", "own"],
        };
        const seq = cycles[k] || ["own"];
        const cur = app.state.watchlistSort || "own";
        const idx = seq.indexOf(cur);
        const next = seq[(idx + 1) % seq.length];
        app.state.watchlistSort = next;
        const sel = $("#wlSort");
        if (sel) sel.value = next;
        app.persist();
        return drawRows();
      }
      const head = e.target.closest(".wl-list-head");
      if (head) {
        app.state.activeWatchlist = head.dataset.list;
        app.persist();
        return renderWatchlist();
      }
      const row = e.target.closest(".wl-row");
      if (!row) return;
      if (e.target.closest(".x")) {
        const l = row.dataset.list;
        app.state.watchlists[l] = app.state.watchlists[l].filter((s) => s !== row.dataset.sym);
        app.persist();
        return drawRows();
      }
      if (isSection(row.dataset.sym)) {
        const key = `${row.dataset.list}:${row.dataset.sym}`;
        app.state.wlCollapsed ||= {};
        app.state.wlCollapsed[key] = !app.state.wlCollapsed[key];
        app.persist();
        return drawRows();
      }
      app.setSymbol(row.dataset.sym);
    };
    rows.ondblclick = (e) => {
      const sec = e.target.closest(".wl-sec");
      if (!sec) return;
      const l = sec.dataset.list, oldSym = sec.dataset.sym;
      const n = prompt("Rename section:", sectionName(oldSym))?.trim();
      if (!n || `###${n}` === oldSym) return;
      const arr = app.state.watchlists[l];
      const idx = arr.indexOf(oldSym);
      if (idx >= 0) arr[idx] = `###${n}`;
      app.persist();
      drawRows();
    };
    rows.oncontextmenu = (e) => {
      const row = e.target.closest(".wl-row");
      if (!row) return;
      e.preventDefault();
      document.querySelector(".chart-ctx")?.remove();
      const l = row.dataset.list, sym = row.dataset.sym;
      const menu = document.createElement("div");
      menu.className = "chart-ctx";
      menu.style.left = `${Math.min(window.innerWidth - 190, e.clientX)}px`;
      menu.style.top = `${Math.min(window.innerHeight - 130, e.clientY)}px`;
      menu.innerHTML = `<button data-ract="addsec">Add section above</button>${isSection(sym) ? '<button data-ract="rensec">Rename section</button>' : ""}<button data-ract="del" style="color:var(--down)">Remove</button>`;
      document.body.appendChild(menu);
      const close = () => { menu.remove(); window.removeEventListener("mousedown", onOut, true); window.removeEventListener("keydown", onKey); };
      const onOut = (ev) => { if (!menu.contains(ev.target)) close(); };
      const onKey = (ev) => { if (ev.key === "Escape") close(); };
      window.addEventListener("mousedown", onOut, true);
      window.addEventListener("keydown", onKey);
      menu.onclick = (ev) => {
        const act = ev.target.closest("[data-ract]")?.dataset.ract;
        if (!act) return;
        close();
        if (act === "addsec") {
          const n = prompt("Section title:")?.trim();
          if (!n) return;
          app.state.watchlistSort = "own";
          const arr = app.state.watchlists[l];
          const at = arr.indexOf(sym);
          arr.splice(at < 0 ? 0 : at, 0, `###${n}`);
          app.persist();
          renderWatchlist();
        } else if (act === "rensec") {
          const n = prompt("Rename section:", sectionName(sym))?.trim();
          if (!n) return;
          const arr = app.state.watchlists[l];
          const at = arr.indexOf(sym);
          if (at >= 0) arr[at] = `###${n}`;
          app.persist();
          drawRows();
        } else if (act === "del") {
          app.state.watchlists[l] = app.state.watchlists[l].filter((s) => s !== sym);
          app.persist();
          drawRows();
        }
      };
    };
    // Drag a row to reorder it, or onto another list (in "All lists") to move it there.
    let dragged = null;
    const clearMarks = () => rows.querySelectorAll(".drop-before,.drop-after,.drop-into").forEach((el) => el.classList.remove("drop-before", "drop-after", "drop-into"));
    const target = (e) => {
      const row = e.target.closest(".wl-row");
      if (row) {
        const r = row.getBoundingClientRect();
        const isSec = row.classList.contains("wl-sec");
        const after = isSec ? e.clientY > r.top + r.height * 0.35 : e.clientY > r.top + r.height / 2;
        if (isSec && after && !isSection(dragged?.sym)) {
          const arr = app.state.watchlists[row.dataset.list] || [];
          const idx = arr.indexOf(row.dataset.sym);
          const nextSym = idx >= 0 ? arr[idx + 1] : undefined;
          return { el: row, cls: "drop-after", list: row.dataset.list, before: nextSym, expandSec: row.dataset.sym };
        }
        const next = after ? row.nextElementSibling : row;
        return { el: row, cls: after ? "drop-after" : "drop-before", list: row.dataset.list, before: next?.classList.contains("wl-row") ? next.dataset.sym : undefined };
      }
      const sec = e.target.closest(".wl-list");
      return sec && { el: sec, cls: "drop-into", list: sec.dataset.list };
    };
    rows.ondragstart = (e) => {
      const row = e.target.closest(".wl-row");
      if (!row) return;
      dragged = { sym: row.dataset.sym, list: row.dataset.list };
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", row.dataset.sym);
      row.classList.add("dragging");
    };
    rows.ondragover = (e) => {
      const t = dragged && target(e);
      if (!t) return;
      e.preventDefault();
      clearMarks();
      t.el.classList.add(t.cls);
    };
    rows.ondragleave = (e) => { if (!rows.contains(e.relatedTarget)) clearMarks(); };
    rows.ondrop = (e) => {
      const t = dragged && target(e);
      clearMarks();
      if (!t) return;
      e.preventDefault();
      if (moveSymbol(app.state.watchlists, dragged.list, dragged.sym, t.list, t.before)) {
        if (t.expandSec && app.state.wlCollapsed) {
          delete app.state.wlCollapsed[`${t.list}:${t.expandSec}`];
        }
        app.persist();
        drawRows();
      }
    };
    rows.ondragend = () => { dragged = null; clearMarks(); rows.querySelector(".dragging")?.classList.remove("dragging"); };
    drawRows();
  }
  function openWlAdvancedModal() {
    const syms = [
      ...new Set(
        shownLists(app.state.watchlists, app.state.activeWatchlist, showAll())
          .flatMap((l) => app.state.watchlists[l] || [])
          .filter((s) => !isSection(s)),
      ),
    ];
    const renderTable = (qText = "") => {
      const needle = qText.trim().toLowerCase();
      const filtered = needle
        ? syms.filter((s) => ticker(s).toLowerCase().includes(needle) || exchange(s).toLowerCase().includes(needle))
        : syms;
      if (!filtered.length) return `<tr><td colspan="${watchlistShowsPreColumns(quotes) ? 8 : 6}" class="hint-text" style="padding:14px;text-align:center">No matching symbols.</td></tr>`;
      return filtered
        .map((s) => {
          const q = quotes[s] || {};
          const live = app.prices[s] ?? q.price;
          const chg = q.change != null ? `${q.change >= 0 ? "+" : ""}${fmtPrice(q.change)}` : "—";
          const chgCls = q.changePct == null ? "" : q.changePct >= 0 ? "up" : "down";
          const preCls = q.preChangePct == null ? "" : q.preChangePct >= 0 ? "up" : "down";
          const showPre = watchlistShowsPreColumns(quotes);
          return `<tr class="wl-adv-row" data-sym="${esc(s)}">
            <td><b>${esc(ticker(s))}</b></td>
            <td class="muted">${esc(exchange(s))}</td>
            <td class="num">${fmtPrice(live)}</td>
            <td class="num ${chgCls}">${chg}</td>
            <td class="num ${chgCls}">${fmtPct(q.changePct)}</td>
            ${showPre ? `<td class="num">${q.prePrice != null ? fmtPrice(q.prePrice) : "—"}</td>
            <td class="num ${preCls}">${q.preChangePct != null ? fmtPct(q.preChangePct) : "—"}</td>` : ""}
            <td class="num">${q.volume != null ? fmtNum(q.volume) : "—"}</td>
          </tr>`;
        })
        .join("");
    };
    const showPre = watchlistShowsPreColumns(quotes);
    const card = app.modal(
      `Watchlist — ${showAll() ? "All lists" : app.state.activeWatchlist}`,
      `<div class="wl-adv-wrap">
        <input class="in" id="wlAdvSearch" placeholder="Filter by symbol or exchange…" autocomplete="off" style="margin-bottom:10px">
        <div class="wl-adv-scroll">
          <table class="wl-adv-tbl">
            <thead><tr><th>Symbol</th><th>Exchange</th><th class="num">Last</th><th class="num">Chg</th><th class="num">Chg%</th>${showPre ? `<th class="num">Pre</th><th class="num">Pre%</th>` : ""}<th class="num">Volume</th></tr></thead>
            <tbody id="wlAdvBody">${renderTable()}</tbody>
          </table>
        </div>
      </div>`,
      { wide: true },
    );
    const inp = card.querySelector("#wlAdvSearch");
    const tbody = card.querySelector("#wlAdvBody");
    inp.oninput = () => {
      tbody.innerHTML = renderTable(inp.value);
    };
    tbody.onclick = (e) => {
      const tr = e.target.closest("tr[data-sym]");
      if (!tr) return;
      app.setSymbol(tr.dataset.sym);
      app.closeModal();
    };
    inp.focus();
  }

  function wlColsCfg() {
    return {
      price: true,
      chg: true,
      prePrice: false,
      preChg: false,
      vol: false,
      ...(app.state.wlCols || {}),
    };
  }
  function openWlColsModal() {
    const c = wlColsCfg();
    const defs = [
      ["price", "Last price"],
      ["chg", "Change %"],
      ["prePrice", "Pre-market price"],
      ["preChg", "Pre-market change %"],
      ["vol", "Volume"],
    ];
    const card = app.modal(
      "Watchlist columns",
      `<div class="wl-col-opts">${defs
        .map(
          ([k, label]) =>
            `<label class="wl-col-opt"><input type="checkbox" data-col="${k}" ${c[k] ? "checked" : ""}><span>${esc(label)}</span></label>`,
        )
        .join("")}</div>`,
      { foot: '<button class="btn" data-reset>Defaults</button><button class="btn primary" data-ok>Done</button>' },
    );
    card.querySelectorAll("[data-col]").forEach((cb) => {
      cb.onchange = () => {
        app.state.wlCols = { ...wlColsCfg(), [cb.dataset.col]: cb.checked };
        app.persist();
        drawRows();
      };
    });
    card.querySelector("[data-reset]").onclick = () => {
      delete app.state.wlCols;
      app.persist();
      app.closeModal();
      drawRows();
    };
    card.querySelector("[data-ok]").onclick = () => app.closeModal();
  }

  function drawRows() {
    const box = $("#wlRows");
    if (!box) return;
    const cur = app.active?.cfg.symbol;
    const by = app.state.watchlistSort || "own";
    const own = by === "own";
    const listFlags = app.state.wlListColors || {};
    const collapsed = app.state.wlCollapsed || {};
    const cols = wlColsCfg();
    const preLive = watchlistShowsPreColumns(quotes);
    const showPrePx = !!cols.prePrice && preLive;
    const showPreChg = !!cols.preChg && preLive;
    const gridParts = ["minmax(64px,1fr)"];
    if (cols.price) gridParts.push("50px");
    if (cols.chg) gridParts.push("50px");
    if (showPrePx) gridParts.push("50px");
    if (showPreChg) gridParts.push("50px");
    if (cols.vol) gridParts.push("52px");
    gridParts.push("16px");
    box.style.setProperty("--wl-grid", gridParts.join(" "));
    const row = (s, l) => {
      if (isSection(s)) {
        const isCol = !!collapsed[`${l}:${s}`];
        return `<div class="wl-row wl-sec" draggable="${own}" data-sym="${esc(s)}" data-list="${esc(l)}" title="Click to collapse/expand, double-click to rename"><span>${isCol ? "▸" : "▾"} ${esc(sectionName(s))}</span><button class="x" title="Remove section">×</button></div>`;
      }
      const q = quotes[s] || {};
      const live = app.prices[s] ?? q.price;
      const cells = [
        cols.price ? `<span class="px">${fmtPrice(live)}</span>` : "",
        cols.chg ? `<span class="chg ${q.changePct == null ? "" : q.changePct >= 0 ? "up" : "down"}">${fmtPct(q.changePct)}</span>` : "",
        showPrePx ? `<span class="pre-px">${q.prePrice != null ? fmtPrice(q.prePrice) : "—"}</span>` : "",
        showPreChg ? `<span class="pre-chg ${q.preChangePct == null ? "" : q.preChangePct >= 0 ? "up" : "down"}">${q.preChangePct != null ? fmtPct(q.preChangePct) : "—"}</span>` : "",
        cols.vol ? `<span class="wl-vol">${q.volume != null ? fmtNum(q.volume) : "—"}</span>` : "",
      ].join("");
      return `<div class="wl-row ${s === cur ? "current" : ""}" draggable="${own}" data-sym="${esc(s)}" data-list="${esc(l)}" title="${own ? "Drag to reorder" : "Pick My order to drag rows"}"><span class="sym">${esc(ticker(s))} <span class="ex">${esc(exchange(s))}</span></span>${cells}<button class="x" title="Remove"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>`;
    };
    const arrow = (ascKey, descKey) =>
      by === ascKey ? ' <span class="wl-sort-arr">▲</span>' : by === descKey ? ' <span class="wl-sort-arr">▼</span>' : "";
    const hdrCells = [
      cols.price ? `<span class="wl-col-sort" data-wsort="price">Last${arrow("priceUp", "priceDown")}</span>` : "",
      cols.chg ? `<span class="wl-col-sort" data-wsort="chg">Chg%${arrow("chgUp", "chgDown")}</span>` : "",
      showPrePx ? `<span class="wl-col-sort" data-wsort="pre">Pre${arrow("preUp", "preDown")}</span>` : "",
      showPreChg ? `<span class="wl-col-sort" data-wsort="pre">Pre%${arrow("preUp", "preDown")}</span>` : "",
      cols.vol ? `<span class="wl-col-sort" data-wsort="vol">Vol${arrow("volUp", "volDown")}</span>` : "",
    ].join("");
    const hdr = `<div class="wl-cols"><span class="wl-col-sort" data-wsort="name">Symbol${arrow("az", "za")}</span>${hdrCells}<button class="wl-cols-btn" id="wlColsBtn" title="Show/hide columns">⚙</button></div>`;
    const lists = app.state.watchlists;
    box.innerHTML = hdr + shownLists(lists, app.state.activeWatchlist, showAll())
      .map((l) => {
        const lc = listFlags[l];
        const symCount = lists[l].filter((s) => !isSection(s)).length;
        const head = showAll() ? `<div class="wl-list-head ${l === app.state.activeWatchlist ? "active" : ""}" data-list="${esc(l)}" title="Add new symbols to this list">${lc ? `<span style="color:${esc(lc)};margin-right:5px">⚑</span>` : ""}${esc(l)} <span class="muted">${symCount}</span></div>` : "";
        const liveQuotes = {
          ...quotes,
          ...Object.fromEntries(
            lists[l]
              .filter((s) => !isSection(s) && app.prices[s] != null)
              .map((s) => [s, { ...quotes[s], price: app.prices[s] }]),
          ),
        };
        const ordered = sortSectionedSymbols(lists[l], by, liveQuotes, ticker, collapsed, l);
        const body = ordered.map((s) => row(s, l)).join("") || `<div class="pad hint-text">${showAll() ? "Empty. Drag a symbol here." : "Empty list. Add a symbol above."}</div>`;
        return `<div class="wl-list" data-list="${esc(l)}">${head}${body}</div>`;
      })
      .join("");
  }
  async function refreshQuotes() {
    const shown = shownLists(app.state.watchlists, app.state.activeWatchlist, showAll()).flatMap((l) => app.state.watchlists[l]).filter((s) => !isSection(s));
    const chartSyms = (app.panes || []).map((p) => p.cfg.symbol).filter(Boolean);
    const syms = [...new Set([...chartSyms, ...shown, ...paperSymbols()])];
    if (!syms.length) return;
    try {
      const q = await api.quotes(syms);
      Object.assign(quotes, q);
      app.setExtendedQuotes?.(q);
      for (const [s, v] of Object.entries(q)) {
        if (v.price) app.onPrice(s, v.price);
        if (v.source) app.setFeedMeta?.(s, { source: v.source, mode: v.mode || "REST" });
      }
      if (sideTab === "watchlist") drawRows();
    } catch {
      /* offline */
    }
  }
  setInterval(refreshQuotes, 5000);
  refreshQuotes();

  // ======================= OBJECTS =======================
  function renderObjects() {
    const pane = app.active;
    if (!pane) {
      side.innerHTML = '<div class="pad hint-text">Open a chart to manage drawings and indicators.</div>';
      return;
    }
    const items = pane.drawings?.items || [];
    const inds = pane.cfg?.indicators || [];
    const symLabel = `${ticker(pane.cfg.symbol)} · ${exchange(pane.cfg.symbol)}, ${pane.cfg.tf}`;
    const drawRows = items.map((d, idx) => {
      const def = TOOL_BY_ID[d.type];
      const label = def?.name || d.type;
      const detail = d.text
        ? d.text.slice(0, 20)
        : (d.type === "hline" || d.type === "hray") && d.points?.[0]?.price != null
          ? fmtPrice(d.points[0].price)
          : "";
      const sel = pane.drawings.selected === d;
      const col = d.color || "#2962ff";
      return `<div class="obj-row ${sel ? "sel" : ""} ${d.hidden ? "muted" : ""}" data-kind="draw" data-i="${idx}">
        <input type="color" class="obj-color" value="${esc(col)}" title="Change color">
        <span class="obj-name">${esc(label)}${detail ? `<span class="obj-sub">${esc(detail)}</span>` : ""}</span>
        <span class="obj-acts"><button data-act="eye" title="${d.hidden ? "Show" : "Hide"}">${d.hidden ? "🚫" : "👁"}</button><button data-act="del" title="Remove">×</button></span>
      </div>`;
    }).join("");
    const indRows = inds.map((ind, idx) => {
      const def = BY_ID[ind.id];
      const label = def?.name || ind.id;
      return `<div class="obj-row ${ind.hidden ? "muted" : ""}" data-kind="ind" data-i="${idx}">
        <span class="obj-name">${esc(label)}</span>
        <span class="obj-acts"><button data-act="eye" title="${ind.hidden ? "Show" : "Hide"}">${ind.hidden ? "🚫" : "👁"}</button><button data-act="del" title="Remove">×</button></span>
      </div>`;
    }).join("");
    const selDraw = pane.drawings?.selected;
    const selW = Number(selDraw?.width) || 1.5;
    const selS = selDraw?.style || "solid";
    const styleBar = selDraw
      ? `<div class="obj-style-bar"><span class="muted">Selected:</span>${[1, 2, 3, 4].map((w) => `<button data-ow="${w}" class="${Math.round(selW) === w || (w === 1 && selW === 1.5) ? "on" : ""}">${w}px</button>`).join("")}${[["solid", "Solid"], ["dashed", "Dashed"], ["dotted", "Dotted"]].map(([k, l]) => `<button data-ost="${k}" class="${selS === k ? "on" : ""}">${l}</button>`).join("")}</div>`
      : "";
    side.innerHTML = `<div class="obj-head"><span>${esc(symLabel)}</span>${items.length ? '<button class="btn small" id="objClear">Clear drawings</button>' : ""}</div>
      ${styleBar}
      <div class="obj-sec">Drawings (${items.length})</div>
      ${drawRows || '<div class="pad hint-text">No drawings on this chart.</div>'}
      <div class="obj-sec">Indicators (${inds.length})</div>
      ${indRows || '<div class="pad hint-text">No indicators on this chart.</div>'}`;
    side.querySelectorAll("[data-ow]").forEach((b) => {
      b.onclick = () => {
        if (!selDraw) return;
        selDraw.width = Number(b.dataset.ow);
        pane.drawings.update();
        app.saveDrawings(pane.cfg.symbol, pane.drawings.items);
      };
    });
    side.querySelectorAll("[data-ost]").forEach((b) => {
      b.onclick = () => {
        if (!selDraw) return;
        selDraw.style = b.dataset.ost;
        pane.drawings.update();
        app.saveDrawings(pane.cfg.symbol, pane.drawings.items);
      };
    });
    const clr = $("#objClear");
    if (clr) {
      clr.onclick = () => {
        pane.clearDrawings();
        renderObjects();
      };
    }
    side.querySelectorAll(".obj-row").forEach((row) => {
      const colIn = row.querySelector(".obj-color");
      if (colIn) {
        colIn.onclick = (e) => e.stopPropagation();
        colIn.oninput = (e) => {
          const d = pane.drawings.items[Number(row.dataset.i)];
          if (!d) return;
          d.color = e.target.value;
          pane.drawings.update();
          app.saveDrawings(pane.cfg.symbol, pane.drawings.items);
        };
      }
      row.onclick = (e) => {
        if (e.target.closest(".obj-color")) return;
        const kind = row.dataset.kind;
        const idx = Number(row.dataset.i);
        const act = e.target.closest("[data-act]")?.dataset.act;
        if (kind === "draw") {
          const d = pane.drawings.items[idx];
          if (!d) return;
          if (act === "eye") {
            d.hidden = !d.hidden;
            if (d.hidden && pane.drawings.selected === d) pane.drawings.selected = null;
            pane.drawings.update();
            app.saveDrawings(pane.cfg.symbol, pane.drawings.items);
          } else if (act === "del") {
            if (pane.drawings.selected === d) pane.drawings.selected = null;
            pane.drawings.items.splice(idx, 1);
            pane.drawings.update();
            app.saveDrawings(pane.cfg.symbol, pane.drawings.items);
          } else {
            pane.drawings.selected = d;
            pane.drawings.update();
            renderObjects();
          }
        } else if (kind === "ind") {
          const ind = pane.cfg.indicators[idx];
          if (!ind) return;
          if (act === "eye") {
            ind.hidden = !ind.hidden;
            app.persist();
            pane.renderIndicators();
            pane.updateLegend();
            renderObjects();
          } else if (act === "del") {
            pane.cfg.indicators.splice(idx, 1);
            app.persist();
            pane.renderIndicators();
            pane.updateLegend();
            renderObjects();
          }
        }
      };
    });
  }

  // ======================= ALERTS =======================
  const BADGE_COLORS = ["#2962ff", "#26a69a", "#ef5350", "#f59e0b", "#ab47bc", "#00bcd4", "#ec4899", "#8bc34a"];
  function badgeColor(sym) {
    let h = 0;
    for (let i = 0; i < sym.length; i++) h = (h * 31 + sym.charCodeAt(i)) | 0;
    return BADGE_COLORS[Math.abs(h) % BADGE_COLORS.length];
  }
  function fmtAlertTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const mons = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const pad = (n) => String(n).padStart(2, "0");
    return `${days[d.getDay()]} ${pad(d.getDate())} ${mons[d.getMonth()]} '${String(d.getFullYear()).slice(-2)} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }
  function alertStatusInfo(a) {
    if (a.active) return { text: "Active", cls: "active" };
    if (a.stopReason === "expired") return { text: "Stopped — Expired", cls: "expired" };
    if (a.stopReason === "triggered" || a.fired > 0) return { text: "Stopped — Triggered", cls: "triggered" };
    return { text: "Stopped", cls: "stopped" };
  }
  function alertTitle(a) {
    if (a.message) return a.message;
    const sym = a.watchlist ? a.watchlist : ticker(a.symbol || "");
    return `${sym} ${describeAlert(a)}`;
  }

  async function renderAlerts() {
    let list = [],
      log = [];
    try {
      [list, log] = await Promise.all([
        api.get("/api/alerts"),
        api.get("/api/alerts/log"),
      ]);
    } catch {
      /* server down */
    }
    const q = alertSearch.trim().toLowerCase();
    const filterFn = (sym, txt) => !q || `${sym} ${txt}`.toLowerCase().includes(q);
    let shownAlerts = list.filter((a) => filterFn(a.watchlist || ticker(a.symbol || ""), alertTitle(a)));
    if (alertSort === "symbol") {
      shownAlerts.sort((a, b) => (a.symbol || a.watchlist || "").localeCompare(b.symbol || b.watchlist || ""));
    } else if (alertSort === "active") {
      shownAlerts.sort((a, b) => Number(b.active) - Number(a.active) || Date.parse(b.createdAt || 0) - Date.parse(a.createdAt || 0));
    } else {
      shownAlerts.sort((a, b) => Date.parse(b.lastFiredAt || b.createdAt || 0) - Date.parse(a.lastFiredAt || a.createdAt || 0));
    }
    const shownLog = log.filter((e) => filterFn(ticker(e.symbol || ""), e.condition || e.text || ""));
    const sortTitle = alertSort === "newest" ? "Sort: Newest" : alertSort === "symbol" ? "Sort: Ticker A–Z" : "Sort: Active first";

    side.innerHTML = `
      <div class="tv-al-head">
        <div class="tv-al-tabs">
          <button class="tv-al-tab ${alertTab === "alerts" ? "on" : ""}" data-atab="alerts">Alerts${list.length ? ` <span class="tv-al-cnt">${list.length}</span>` : ""}</button>
          <button class="tv-al-tab ${alertTab === "log" ? "on" : ""}" data-atab="log">Log${log.length ? ` <span class="tv-al-cnt">${log.length}</span>` : ""}</button>
        </div>
        <div class="tv-al-bar">
          <div class="tv-al-bar-r">
            <button class="tv-al-ibtn" id="alNew" title="Create alert">+</button>
            <button class="btn small" id="alTelegram" title="Telegram notification settings">Telegram</button>
          </div>
          <div class="tv-al-bar-r">
            <button class="tv-al-ibtn ${alertSearchOpen ? "on" : ""}" id="alSearchBtn" title="Search alerts">🔍</button>
            <button class="tv-al-ibtn" id="alSortBtn" title="${sortTitle}">↓≡</button>
            <button class="tv-al-ibtn" id="alMoreBtn" title="More actions">•••</button>
          </div>
        </div>
        ${alertSearchOpen ? `<div class="tv-al-search"><input class="in" id="alSearchInput" placeholder="Filter by ticker or condition…" value="${esc(alertSearch)}"></div>` : ""}
      </div>
      <div class="tv-al-body" id="alBody"></div>`;

    side.querySelectorAll("[data-atab]").forEach((b) => {
      b.onclick = () => {
        alertTab = b.dataset.atab;
        renderAlerts();
      };
    });
    $("#alNew").onclick = () => openAlertDialog();
    const showTelegram = () => openTelegramSettings(app, updateTelegramButton);
    function updateTelegramButton() {
      api.get("/api/telegram").then((c) => {
        const b = $("#alTelegram");
        if (!b) return;
        b.textContent = c.enabled ? "Telegram: on" : "Telegram";
        b.title = c.enabled ? `Sending triggered alerts to ${c.channel}` : "Telegram notification settings";
      }).catch(() => {});
    }
    $("#alTelegram").onclick = showTelegram;
    updateTelegramButton();
    $("#alSearchBtn").onclick = () => {
      alertSearchOpen = !alertSearchOpen;
      if (!alertSearchOpen) alertSearch = "";
      renderAlerts();
      if (alertSearchOpen) setTimeout(() => $("#alSearchInput")?.focus(), 0);
    };
    const si = $("#alSearchInput");
    if (si) {
      si.oninput = () => {
        alertSearch = si.value;
        renderAlertsBody(shownAlerts, shownLog, list);
      };
    }
    $("#alSortBtn").onclick = () => {
      alertSort = alertSort === "newest" ? "symbol" : alertSort === "symbol" ? "active" : "newest";
      app.toast(alertSort === "newest" ? "Sorted by newest" : alertSort === "symbol" ? "Sorted by ticker" : "Sorted by active first");
      renderAlerts();
    };
    $("#alMoreBtn").onclick = (ev) => {
      ev.stopPropagation();
      document.querySelector(".tv-al-menu")?.remove();
      const menu = document.createElement("div");
      menu.className = "tv-al-menu";
      const needPerm = "Notification" in window && Notification.permission !== "granted";
      menu.innerHTML = `
        <button data-m="check">Check alerts now</button>
        <button data-m="startAll">Restart all stopped</button>
        <button data-m="stopAll">Stop all active</button>
        <button data-m="clearStopped">Remove all stopped</button>
        <button data-m="clearLog">Clear log</button>
        ${needPerm ? '<button data-m="perm">Enable desktop notifications</button>' : ""}
      `;
      const r = ev.currentTarget.getBoundingClientRect();
      menu.style.top = `${r.bottom + 4}px`;
      menu.style.right = `${Math.max(8, window.innerWidth - r.right)}px`;
      document.body.appendChild(menu);
      const close = () => {
        menu.remove();
        window.removeEventListener("click", close);
      };
      setTimeout(() => window.addEventListener("click", close), 0);
      menu.onclick = async (me) => {
        const act = me.target.closest("[data-m]")?.dataset.m;
        if (!act) return;
        close();
        if (act === "check") {
          await api.post("/api/alerts/check", {});
          app.toast("Alerts checked.");
        } else if (act === "startAll") {
          await Promise.all(list.filter((a) => !a.active).map((a) => api.patch(`/api/alerts/${a.id}`, { active: true, lastBar: null, lastBars: {} })));
        } else if (act === "stopAll") {
          await Promise.all(list.filter((a) => a.active).map((a) => api.patch(`/api/alerts/${a.id}`, { active: false, stopReason: "manual" })));
        } else if (act === "clearStopped") {
          await Promise.all(list.filter((a) => !a.active).map((a) => api.del(`/api/alerts/${a.id}`)));
        } else if (act === "clearLog") {
          await api.del("/api/alerts/log");
        } else if (act === "perm") {
          await Notification.requestPermission();
        }
        renderAlerts();
      };
    };

    renderAlertsBody(shownAlerts, shownLog, list);
  }

  function renderAlertsBody(shownAlerts, shownLog, allAlerts) {
    const body = $("#alBody");
    if (!body) return;
    const q = alertSearch.trim().toLowerCase();
    const filterFn = (sym, txt) => !q || `${sym} ${txt}`.toLowerCase().includes(q);
    if (alertTab === "alerts") {
      const rows = (q ? allAlerts.filter((a) => filterFn(a.watchlist || ticker(a.symbol || ""), alertTitle(a))) : shownAlerts);
      body.innerHTML =
        rows
          .map((a) => {
            const sym = a.watchlist ? a.watchlist : ticker(a.symbol || "");
            const st = alertStatusInfo(a);
            const ts = fmtAlertTime(a.lastFiredAt || a.createdAt);
            const col = badgeColor(sym);
            return `<div class="tv-al-row" data-id="${esc(a.id)}">
              <div class="tv-al-main">
                <div class="tv-al-title">${esc(alertTitle(a))}${a.tf ? ` <span class="tv-al-tf">${esc(a.tf)}</span>` : ""}</div>
                <div class="tv-al-meta">
                  <span class="tv-al-badge" style="background:${col}">${esc(sym.slice(0, 2))}</span>
                  <span class="tv-al-sym">${esc(sym)}</span>
                  <span class="tv-al-dot">•</span>
                  <span class="tv-al-status ${st.cls}">${st.text}</span>
                  ${ts ? `<span class="tv-al-dot">•</span><span class="tv-al-time">${esc(ts)}</span>` : ""}
                </div>
              </div>
              <div class="tv-al-acts">
                <button class="tv-al-abtn" data-act="toggle" title="${a.active ? "Stop" : "Restart"}">${a.active ? "⏸" : "▶"}</button>
                <button class="tv-al-abtn" data-act="edit" title="Edit">✎</button>
                <button class="tv-al-abtn danger" data-act="del" title="Delete">×</button>
              </div>
            </div>`;
          })
          .join("") ||
        '<div class="pad hint-text">No alerts yet. Click + to create one — alerts run on the server even with this tab closed.</div>';

      body.onclick = async (e) => {
        const row = e.target.closest("[data-id]");
        if (!row) return;
        const id = row.dataset.id;
        const a = allAlerts.find((x) => x.id === id);
        if (!a) return;
        const btn = e.target.closest("[data-act]");
        if (btn) {
          e.stopPropagation();
          const act = btn.dataset.act;
          if (act === "del") await api.del(`/api/alerts/${id}`);
          else if (act === "toggle") {
            await api.patch(`/api/alerts/${id}`, {
              active: !a.active,
              ...(a.active ? { stopReason: "manual" } : { stopReason: null, lastBar: null, lastBars: {} }),
            });
          } else if (act === "edit") {
            const conds = a.conditions?.length ? a.conditions : [{ left: a.left, op: a.op, right: a.right }];
            return openAlertDialog({
              editId: a.id,
              symbol: a.symbol,
              watchlist: a.watchlist,
              tf: a.tf,
              rules: conds.map((c) => ({
                left: toOperand(c.left, a.indicators || {}),
                op: c.op,
                right: toOperand(c.right, a.indicators || {}),
              })),
              match: a.match,
              trigger: a.trigger,
              message: a.message,
              webhook: a.webhook,
              expiresAt: a.expiresAt,
            });
          }
          return renderAlerts();
        }
        if (a.symbol) app.setSymbol(a.symbol, a.tf || undefined);
      };
      return;
    }

    // Log tab
    const logs = q ? shownLog.filter((e) => filterFn(ticker(e.symbol || ""), e.condition || e.text || "")) : shownLog;
    body.innerHTML =
      logs
        .slice(0, 100)
        .map((e) => {
          const sym = ticker(e.symbol || "ALERT");
          const col = badgeColor(sym);
          const isExp = e.status === "expired";
          const stText = isExp
            ? "Expired"
            : `Triggered${e.price != null ? ` @ ${fmtPrice(e.price)}` : ""}`;
          return `<div class="tv-al-row" data-sym="${esc(e.symbol || "")}" data-tf="${esc(e.tf || "")}">
            <div class="tv-al-main">
              <div class="tv-al-title">${esc(e.condition || e.text)}${e.tf ? ` <span class="tv-al-tf">${esc(e.tf)}</span>` : ""}</div>
              <div class="tv-al-meta">
                <span class="tv-al-badge" style="background:${col}">${esc(sym.slice(0, 2))}</span>
                <span class="tv-al-sym">${esc(sym)}</span>
                <span class="tv-al-dot">•</span>
                <span class="tv-al-status ${isExp ? "expired" : "triggered"}">${esc(stText)}</span>
                <span class="tv-al-dot">•</span>
                <span class="tv-al-time">${esc(fmtAlertTime(e.at))}</span>
                ${e.webhook ? `<span class="tv-al-dot">•</span><span>webhook ${esc(e.webhook)}</span>` : ""}
                ${e.telegram ? `<span class="tv-al-dot">•</span><span class="tg-delivery ${e.telegram.startsWith("failed") ? "err" : ""}">Telegram ${esc(e.telegram)}</span>` : ""}
              </div>
            </div>
          </div>`;
        })
        .join("") || '<div class="pad hint-text">No alert events logged yet.</div>';

    body.onclick = (e) => {
      const row = e.target.closest("[data-sym]");
      if (!row || !row.dataset.sym) return;
      app.setSymbol(row.dataset.sym, row.dataset.tf || undefined);
    };
  }
  function describeAlert(a) {
    if (a.message) return a.message;
    const name = (x) => {
      if (typeof x === "number") return fmtPrice(x);
      if (PRICE.includes(x)) return x === "close" ? "Price" : x;
      const [k, out] = String(x).split(".");
      const s = a.indicators?.[k];
      const def = BY_ID[s?.id];
      return def
        ? `${def.name.replace(/ \(.*\)$/, "")} ${Object.values(s.params || {}).join(" ")}${out && outputsOf(def).length > 1 ? ` ${out}` : ""}`
        : x;
    };
    const conds = a.conditions?.length ? a.conditions : [{ left: a.left, op: a.op, right: a.right }];
    const nm = (x) => (x && typeof x === "object" && x.line ? "your drawn line" : name(x));
    return conds.map((c) => `${nm(c.left)} ${OP_LABEL[c.op] || c.op} ${nm(c.right)}`).join(a.match === "any" ? " or " : " and ");
  }
  function openAlertDialog(preset = {}) {
    const p = app.active;
    const isEdit = Boolean(preset.editId);
    const price = p?.shown.at(-1)?.close ?? 0;
    const rules = preset.rules || [preset.rule || {
      left: { kind: "price", field: "close" },
      op: "crossesAbove",
      right: { kind: "value", v: Number(price.toPrecision(6)) },
    }];
    const expVal = preset.expiresAt
      ? new Date(Date.parse(preset.expiresAt) - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16)
      : "";
    const card = app.modal(
      isEdit ? "Edit alert" : "Create alert",
      `<div class="form-grid"><label class="field">Symbol<input id="aSym" value="${esc(preset.symbol ?? p?.cfg.symbol ?? "")}"></label><label class="field">Check<select id="aScope"><option value="">Just this symbol</option>${Object.keys(app.state.watchlists || {}).map((n) => `<option value="${esc(n)}" ${preset.watchlist === n ? "selected" : ""}>Every symbol on ${esc(n)}</option>`).join("")}</select></label><label class="field">Timeframe<input id="aTf" value="${esc(preset.tf || p?.cfg.tf || "1h")}"></label></div>
      <h4>Conditions</h4><div class="rules" id="aRule">${rules.map(ruleHtml).join("")}</div>
      <div class="row-flex"><button class="btn small" id="aAdd">+ Condition</button><label class="field" style="flex-direction:row;align-items:center;gap:6px">Fire when<select id="aMatch"><option value="all" ${(preset.match || "all") === "all" ? "selected" : ""}>all are true</option><option value="any" ${preset.match === "any" ? "selected" : ""}>any is true</option></select></label><span class="hint-text">Up to 5.</span></div>
      <div class="form-grid"><label class="field">Trigger<select id="aTrig"><option value="once" ${(preset.trigger || "once") === "once" ? "selected" : ""}>Only once</option><option value="oncePerBar" ${preset.trigger === "oncePerBar" ? "selected" : ""}>Once per bar</option><option value="oncePerBarClose" ${preset.trigger === "oncePerBarClose" ? "selected" : ""}>Once per bar close</option></select></label><label class="field">Expiration (optional)<input id="aExp" type="datetime-local" value="${esc(expVal)}"></label><label class="field">Message (optional)<input id="aMsg" placeholder="BTC broke out" value="${esc(preset.message || "")}"></label></div>
      <h4>Also send to (optional)</h4><div class="row-flex"><input class="in" id="aHook" placeholder="Discord, Slack or Telegram webhook URL" value="${esc(preset.webhook || "")}" style="flex:1"><button class="btn" id="aTest">Test</button></div>
      <p class="hint-text">Telegram: https://api.telegram.org/bot&lt;token&gt;/sendMessage?chat_id=&lt;your id&gt;. To send all alerts to one Telegram channel, use Telegram settings in the Alerts panel. Alerts are checked every 15 seconds while the app runs.</p>`,
      {
        foot: `<button class="btn primary" id="aOk">${isEdit ? "Save alert" : "Create alert"}</button>`,
        wide: true,
      },
    );
    bindRules(card.querySelector("#aRule"));
    card.querySelector("#aAdd").onclick = () => {
      const box = card.querySelector("#aRule");
      if (box.querySelectorAll(".rule").length >= 5) return app.toast("An alert can have up to 5 conditions.");
      box.insertAdjacentHTML("beforeend", ruleHtml({ left: { kind: "price", field: "close" }, op: ">", right: { kind: "value", v: Number(price.toPrecision(6)) } }));
    };
    card.querySelector("#aTest").onclick = async () => {
      try {
        const r = await api.post("/api/webhook-test", {
          url: card.querySelector("#aHook").value.trim(),
        });
        app.toast(
          r.ok ? "Test message sent." : `Webhook replied HTTP ${r.status}`,
          r.ok ? "" : "err",
        );
      } catch (e) {
        app.toast(e.message, "err");
      }
    };
    card.querySelector("#aOk").onclick = async () => {
      const rs = readRules(card.querySelector("#aRule"));
      if (!rs.length) return app.toast("Add a condition.", "err");
      const c = compileRules({ rules: rs });
      try {
        const watchlist = card.querySelector("#aScope").value;
        const expInput = card.querySelector("#aExp").value;
        const payload = {
          symbol: watchlist ? "" : card.querySelector("#aSym").value.trim(),
          watchlist: watchlist || undefined,
          tf: card.querySelector("#aTf").value.trim(),
          left: c.rules[0].left,
          op: c.rules[0].op,
          right: c.rules[0].right,
          conditions: c.rules,
          match: card.querySelector("#aMatch").value,
          indicators: c.indicators,
          trigger: card.querySelector("#aTrig").value,
          expiresAt: expInput ? new Date(expInput).toISOString() : null,
          message: card.querySelector("#aMsg").value.trim(),
          webhook: card.querySelector("#aHook").value.trim(),
        };
        if (isEdit) {
          await api.patch(`/api/alerts/${preset.editId}`, payload);
          app.toast("Alert updated.");
        } else {
          await api.post("/api/alerts", payload);
          app.toast("Alert created.");
        }
        app.closeModal();
        if ("Notification" in window && Notification.permission === "default")
          Notification.requestPermission();
        showSide("alerts");
      } catch (e) {
        app.toast(e.message, "err");
      }
    };
  }

  // ======================= CALENDAR =======================
  let calFilter = "High", calView = "economic", calMine = false;
  async function renderCalendar() {
    sideLower.innerHTML = `<div class="pad row-flex"><select class="in" id="calV"><option value="economic">Economic</option><option value="earnings">Earnings</option><option value="dividends">Dividends</option></select><span class="spacer"></span>${
      calView === "economic"
        ? '<select class="in" id="calF"><option value="all">All</option><option value="Medium">Medium + high</option><option value="High">High impact</option></select>'
        : `<label class="hint-text"><input type="checkbox" id="calMine" ${calMine ? "checked" : ""}> My watchlists</label>`
    }</div><div id="calList" class="pad hint-text">Loading…</div>`;
    $("#calV").value = calView;
    $("#calV").onchange = (e) => { calView = e.target.value; renderCalendar(); };
    if ($("#calF")) { $("#calF").value = calFilter; $("#calF").onchange = (e) => { calFilter = e.target.value; renderCalendar(); }; }
    if ($("#calMine")) $("#calMine").onchange = (e) => { calMine = e.target.checked; renderCalendar(); };
    const list = $("#calList");
    const dayHead = (label) => `<h4 class="pad" style="margin:0;padding-bottom:0">${esc(label)}</h4>`;
    const fmtDay = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "short" });
    const mine = new Set(Object.values(app.state.watchlists || {}).flat());
    try {
      if (calView === "economic") {
        const rows = await api.get("/api/calendar");
        const keep = (r) => calFilter === "all" || r.impact === "High" || (calFilter === "Medium" && r.impact === "Medium");
        let day = "";
        list.className = "";
        list.innerHTML = rows.filter(keep).map((r) => {
          const d = new Date(r.date);
          const label = d.toLocaleDateString(undefined, { weekday: "long", day: "numeric", month: "short" });
          const head = label !== day ? dayHead((day = label)) : "";
          return `${head}<div class="card"><div class="top"><span><b>${esc(r.country)}</b> ${esc(r.title)}</span><span class="impact-${esc(r.impact)}">${esc(r.impact)}</span></div><div class="sub">${d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}${r.forecast ? ` · forecast ${esc(r.forecast)}` : ""}${r.previous ? ` · previous ${esc(r.previous)}` : ""}</div></div>`;
        }).join("") || '<div class="pad hint-text">Nothing at this impact level this week.</div>';
        return;
      }
      const rows = (await api.get(`/api/${calView}?days=5`)).filter((r) => !calMine || mine.has(r.symbol));
      rows.sort((x, y) => x.date.localeCompare(y.date) || (mine.has(y.symbol) - mine.has(x.symbol)) || (y.marketCap || 0) - (x.marketCap || 0));
      let day = "";
      list.className = "";
      list.innerHTML = rows.slice(0, 250).map((r) => {
        const head = r.date !== day ? dayHead(fmtDay((day = r.date))) : "";
        const star = mine.has(r.symbol) ? ' <span class="up" title="On your watchlist">●</span>' : "";
        const sub = calView === "earnings"
          ? `${esc(r.when)}${r.epsForecast ? ` · EPS forecast ${esc(r.epsForecast)}` : ""}${r.lastYearEps ? ` · last year ${esc(r.lastYearEps)}` : ""}${r.marketCap ? ` · cap ${fmtNum(r.marketCap)}` : ""}`
          : `${r.amount != null ? `${fmtPrice(r.amount)} a share` : ""}${r.payDate ? ` · paid ${esc(r.payDate)}` : ""}${r.annual ? ` · ${fmtPrice(r.annual)} a year` : ""}`;
        return `${head}<div class="card cal-row" data-sym="${esc(r.symbol)}" style="cursor:pointer"><div class="top"><span><b>${esc(r.ticker)}</b>${star} <span class="muted">${esc((r.name || "").slice(0, 34))}</span></span></div><div class="sub">${sub}</div></div>`;
      }).join("") || `<div class="pad hint-text">${calMine ? "None of your watchlist symbols in the next five trading days." : "Nothing listed for the next five trading days."}</div>`;
      list.onclick = (e) => { const row = e.target.closest(".cal-row"); if (row) app.setSymbol(row.dataset.sym); };
    } catch (e) {
      list.textContent = `Calendar unavailable: ${e.message}`;
    }
  }

  // ======================= STRATEGY TESTER =======================
  let lastResult = null,
    equityChart = null;
  const tState = {
    groups: null,
    settings: {
      direction: "long",
      stopLossPct: 0,
      takeProfitPct: 0,
      trailingStopPct: 0,
      exitMatch: "all",
      maxBarsInTrade: 0,
      initialCapital: 10000,
      positionPct: 100,
      feePct: 0.1,
      slippagePct: 0.05,
      spreadPct: 0,
      intrabar: "worst",
    },
  };
  // Imported strategies are text from anywhere: settings come back as plain numbers or a known option.
  const cleanSetting = (k, v) =>
    k === "intrabar" ? (["worst", "ohlc", "magnifier"].includes(v) ? v : "worst") : Number(v) || 0;
  function strategyToUi(s) {
    const ind = s.indicators || {};
    const g = (k) =>
      (s[k] || []).map((r) => ({
        left: toOperand(r.left, ind),
        op: r.op,
        right: toOperand(r.right, ind),
      }));
    tState.groups = {
      entryLong: g("entryLong"),
      exitLong: g("exitLong"),
      entryShort: g("entryShort"),
      exitShort: g("exitShort"),
    };
    for (const k of ["stopLossPct", "takeProfitPct", "trailingStopPct", "maxBarsInTrade"])
      tState.settings[k] = cleanSetting(k, s[k] || 0);
    tState.settings.exitMatch = s.exitMatch === "any" ? "any" : "all";
  }
  if (!tState.groups) strategyToUi(EXAMPLE_STRATEGIES["EMA cross (9/21)"]);

  function readTester() {
    const groups = {};
    for (const k of ["entryLong", "exitLong", "entryShort", "exitShort"])
      groups[k] = readRules(bottom.querySelector(`[data-g="${k}"]`));
    tState.groups = groups;
    bottom.querySelectorAll("[data-s]").forEach((el) => {
      tState.settings[el.dataset.s] =
        el.type === "number" ? Number(el.value) : el.value;
    });
    return { ...compileRules(groups), ...tState.settings };
  }

  function renderTester() {
    const group = (k, title) =>
      `<h4>${title}</h4><div class="rules" data-g="${k}">${(tState.groups[k] || []).map(ruleHtml).join("")}</div><button class="btn small" data-add="${k}">+ Condition</button>`;
    const num = (k, label, step = "any") =>
      `<label class="field">${label}<input data-s="${k}" type="number" step="${step}" value="${esc(tState.settings[k])}"></label>`;
    const saved = Object.keys(app.state.strategies || {});
    bottom.innerHTML = `<div class="tester"><div class="left">
      <div class="row-flex"><select class="in" id="tPreset"><option value="">Load a strategy…</option><optgroup label="Examples">${Object.keys(
        EXAMPLE_STRATEGIES,
      )
        .map((n) => `<option value="ex:${esc(n)}">${esc(n)}</option>`)
        .join(
          "",
        )}</optgroup>${saved.length ? `<optgroup label="Saved">${saved.map((n) => `<option value="sv:${esc(n)}">${esc(n)}</option>`).join("")}</optgroup>` : ""}</select><button class="btn primary" id="tRun">Run on chart</button></div>
      <p class="hint-text">Entry conditions must all be true. Exits can need all of theirs or just one. Leave a section empty to skip it. Signals use the bar's close and fill at the next bar's open.</p>
      ${group("entryLong", "Buy (enter long) when")}${group("exitLong", "Sell (exit long) when")}${group("entryShort", "Enter short when")}${group("exitShort", "Exit short when")}
      <h4>Exits</h4><div class="row-flex"><label class="field">Exit when<select class="in" data-s="exitMatch"><option value="all"${tState.settings.exitMatch === "any" ? "" : " selected"}>all exit conditions are true</option><option value="any"${tState.settings.exitMatch === "any" ? " selected" : ""}>any one exit condition is true</option></select></label>${num("maxBarsInTrade", "Exit after this many bars (0 = off)", 1)}</div>
      <h4>Risk</h4><div class="row-flex">${num("stopLossPct", "Stop loss %")}${num("takeProfitPct", "Take profit %")}${num("trailingStopPct", "Trailing stop %")}</div>
      <h4>Money</h4><div class="row-flex">${num("initialCapital", "Starting capital")}${num("positionPct", "Position size %")}${num("feePct", "Fee % per side")}${num("slippagePct", "Slippage % per side")}${num("spreadPct", "Spread % (bid to ask)")}<button class="btn small" id="tSpread" title="Read the live bid and ask (crypto)">Live spread</button></div>
      <h4>Fills inside a bar</h4><div class="row-flex"><label class="field">Stops and targets<select class="in" data-s="intrabar">${[
        ["worst", "Stop first when a bar touches both (cautious)"],
        ["ohlc", "TradingView's path: open, nearer extreme, far extreme, close"],
        ["magnifier", "Bar magnifier: real lower-timeframe bars inside each bar"],
      ]
        .map(([v, t]) => `<option value="${v}"${tState.settings.intrabar === v ? " selected" : ""}>${t}</option>`)
        .join("")}</select></label></div>
      <h4>Your own data</h4><div class="row-flex"><button class="btn small" id="tImpBars">Import bars (CSV)</button><button class="btn small" id="tImpSig">Import signal (CSV)</button><input type="file" id="tImpFile" accept=".csv,.txt,text/csv" hidden></div>
      <p class="hint-text">Bars: time, open, high, low, close and volume, one symbol per file (an Alpaca export works as it is). They chart as CSV:NAME on their own timeframe and longer. Signal: time and position, 1 long, 0 flat, -1 short, from that bar's close. It loads here as rules, so Run on chart and the quant checks test your strategy as written.</p>
      <div class="row-flex" style="margin-top:12px"><button class="btn" id="tSave">Save strategy</button><button class="btn" id="tJson">Edit as JSON</button></div>
    </div><div class="right" id="tOut"><div class="hint-text">Pick or build a strategy, then press <b>Run on chart</b>. It runs on the active chart's symbol and timeframe.</div></div></div>`;
    for (const k of ["entryLong", "exitLong", "entryShort", "exitShort"])
      bindRules(bottom.querySelector(`[data-g="${k}"]`));
    bottom.querySelectorAll("[data-add]").forEach((b) => {
      b.onclick = () => {
        bottom
          .querySelector(`[data-g="${b.dataset.add}"]`)
          .insertAdjacentHTML("beforeend", ruleHtml(defaultRule()));
      };
    });
    $("#tPreset").onchange = (e) => {
      const v = e.target.value;
      if (!v) return;
      const s = v.startsWith("ex:")
        ? EXAMPLE_STRATEGIES[v.slice(3)]
        : app.state.strategies[v.slice(3)];
      strategyToUi(s);
      tState.name = v.slice(3);
      for (const k of [
        "initialCapital",
        "positionPct",
        "feePct",
        "slippagePct",
        "spreadPct",
        "intrabar",
      ])
        if (s[k] != null) tState.settings[k] = cleanSetting(k, s[k]);
      renderTester();
    };
    $("#tRun").onclick = runTester;
    let impKind = "bars";
    const pickFile = (kind) => {
      impKind = kind;
      $("#tImpFile").value = "";
      $("#tImpFile").click();
    };
    $("#tImpBars").onclick = () => pickFile("bars");
    $("#tImpSig").onclick = () => pickFile("signal");
    $("#tImpFile").onchange = async (e) => {
      const f = e.target.files[0];
      if (!f) return;
      try {
        app.toast(`Reading ${f.name}…`);
        const res = await fetch(`/api/import/${impKind}?name=${encodeURIComponent(f.name)}`, {
          method: "POST",
          headers: { "x-qt": "1", "Content-Type": "text/csv" },
          body: await f.text(),
        });
        const r = await res.json();
        if (!res.ok) throw new Error(r.error || `HTTP ${res.status}`);
        if (impKind === "bars") {
          const pane = app.active;
          if (pane && parseTf(pane.cfg.tf).seconds < parseTf(r.tf).seconds) pane.cfg.tf = r.tf;
          app.setSymbol(r.symbol);
          app.toast(`Imported ${r.bars.toLocaleString()} ${r.tf} bars as ${r.symbol}${r.skipped ? ` (skipped ${r.skipped} rows with no price)` : ""}. Pick any timeframe from ${r.tf} up.`);
        } else {
          if (!(await app.importCustom(r.file))) return;
          strategyToUi(r.strategy);
          tState.name = `Signal ${r.name}`;
          renderTester();
          app.toast(`Loaded your signal ${r.name}: ${r.changes.toLocaleString()} position changes. Open the bars it was made on, then press Run on chart.`);
        }
      } catch (err) {
        app.toast(err.message, "err");
      }
    };
    $("#tSpread").onclick = async () => {
      const sym = app.active?.cfg.symbol;
      try {
        const r = await api.get(`/api/spread?symbol=${encodeURIComponent(sym)}`);
        bottom.querySelector('[data-s="spreadPct"]').value = Number(r.spreadPct.toPrecision(2));
        app.toast(`${ticker(r.symbol)} on ${r.source}: bid ${fmtPrice(r.bid)}, ask ${fmtPrice(r.ask)}. Spread set to ${Number(r.spreadPct.toPrecision(2))}%.`);
      } catch (e) {
        app.toast(e.message, "err");
      }
    };
    $("#tSave").onclick = () => {
      const name = prompt("Name this strategy:");
      if (!name) return;
      app.state.strategies = {
        ...(app.state.strategies || {}),
        [name]: readTester(),
      };
      app.persist();
      app.toast(`Saved "${name}".`);
    };
    $("#tJson").onclick = () => {
      const card = app.modal(
        "Strategy JSON",
        `<p class="hint-text">The same format your AI agent can write. Operands: numbers, price fields, indicator keys, or key.output.</p><textarea class="in" id="tJ" rows="22">${esc(JSON.stringify(readTester(), null, 2))}</textarea>`,
        {
          foot: '<button class="btn primary" id="tJOk">Apply</button>',
          wide: true,
        },
      );
      card.querySelector("#tJOk").onclick = () => {
        try {
          const s = JSON.parse(card.querySelector("#tJ").value);
          strategyToUi(s);
          for (const k of [
            "initialCapital",
            "positionPct",
            "feePct",
            "slippagePct",
            "spreadPct",
            "intrabar",
          ])
            if (s[k] != null) tState.settings[k] = cleanSetting(k, s[k]);
          app.closeModal();
          renderTester();
        } catch (e) {
          app.toast(`Invalid JSON: ${e.message}`, "err");
        }
      };
    };
    if (lastResult) showResult(lastResult);
  }

  async function runTester() {
    const p = app.active;
    if (!p?.bars.length)
      return app.toast("The active chart has no data yet.", "err");
    let strat;
    try {
      strat = readTester();
    } catch (e) {
      return app.toast(e.message, "err");
    }
    if (!strat.entryLong.length && !strat.entryShort.length)
      return app.toast("Add at least one entry condition.", "err");
    try {
      const bars = p.replay ? p.bars.slice(0, p.replay.index + 1) : p.bars;
      let subBars = null;
      if (strat.intrabar === "magnifier") {
        const sec = parseTf(p.cfg.tf).seconds;
        const m = magnifierTf(sec, bars.at(-1).time - bars[0].time + sec);
        if (!m) app.toast("This chart is already as fine as the bar magnifier goes, so it uses the OHLC path.");
        else {
          app.toast(`Loading ${m.tf} bars for the bar magnifier…`);
          const span = bars.at(-1).time - bars[0].time + sec;
          const r = await api.candles(p.cfg.symbol, m.tf, Math.ceil(span / m.seconds) + 10);
          subBars = r.candles.filter((c) => c.time >= bars[0].time && c.time < bars.at(-1).time + sec);
        }
      }
      const r = backtest(bars, strat, { subBars });
      lastResult = { ...r, symbol: p.cfg.symbol, tf: p.cfg.tf, bars, strat, subBars };
      p.extraMarkers = r.trades.flatMap((t) => [
        {
          time: t.entryTime,
          position: t.side === "long" ? "belowBar" : "aboveBar",
          shape: t.side === "long" ? "arrowUp" : "arrowDown",
          color: t.side === "long" ? "#2962ff" : "#ff6d00",
          text: t.side === "long" ? "Buy" : "Short",
        },
        {
          time: t.exitTime,
          position: t.side === "long" ? "aboveBar" : "belowBar",
          shape: "circle",
          color: t.pnl >= 0 ? "#089981" : "#f23645",
          text: `${t.pnlPct >= 0 ? "+" : ""}${t.pnlPct.toFixed(1)}%`,
        },
      ]);
      p.render(false);
      showResult(lastResult);
    } catch (e) {
      app.toast(e.message, "err");
    }
  }

  function showResult(r) {
    const out = $("#tOut");
    if (!out) return;
    const s = r.stats;
    const stat = (k, v, cls = "") =>
      `<div class="stat"><div class="k">${k}</div><div class="v ${cls}">${v ?? "—"}</div></div>`;
    const pc = (v) => (v == null ? "—" : `${v >= 0 ? "+" : ""}${v}%`);
    out.innerHTML = `<div class="row-flex"><b>${esc(ticker(r.symbol))} ${esc(r.tf)}</b><span class="hint-text">${r.bars.length} bars · ${new Date(r.bars[0].time * 1000).toLocaleDateString()} to ${new Date(r.bars.at(-1).time * 1000).toLocaleDateString()} · ${esc(s.feesAndSlippage)} · ${esc(s.fills)}</span><span class="spacer"></span><button class="btn small" id="tCsv">Export trades (CSV)</button><button class="btn small" id="tClear">Clear chart marks</button></div>
      <div class="stats">${stat("Net profit", pc(s.netProfitPct), s.netProfitPct >= 0 ? "up" : "down")}${stat("Buy and hold", pc(s.buyHoldPct), s.buyHoldPct >= 0 ? "up" : "down")}${stat("Max drawdown", s.maxDrawdownPct == null ? "—" : `-${s.maxDrawdownPct}%`, "down")}${stat("Trades", s.totalTrades)}${stat("Win rate", s.winRatePct == null ? "—" : `${s.winRatePct}%`)}${stat("Profit factor", s.profitFactor)}${stat("Sharpe", s.sharpe)}${stat("Sortino", s.sortino)}${stat("Avg trade", pc(s.avgTradePct))}${stat("Time in market", s.exposurePct == null ? "—" : `${s.exposurePct}%`)}</div>
      <div class="equity" id="tEq"></div>
      <div id="tQuant"></div>
      <div id="tPtq"></div>
      <table class="t"><thead><tr><th>Side</th><th>Entry</th><th>Exit</th><th>Entry price</th><th>Exit price</th><th>P&amp;L %</th><th>Bars</th><th class="l">Exit reason</th></tr></thead><tbody>${r.trades
        .slice()
        .reverse()
        .slice(0, 300)
        .map(
          (t) =>
            `<tr data-t="${t.entryTime}"><td>${t.side}</td><td>${new Date(t.entryTime * 1000).toLocaleString()}</td><td>${new Date(t.exitTime * 1000).toLocaleString()}</td><td>${fmtPrice(t.entryPrice)}</td><td>${fmtPrice(t.exitPrice)}</td><td class="${t.pnl >= 0 ? "up" : "down"}">${t.pnlPct.toFixed(2)}%</td><td>${t.bars}</td><td class="l">${esc(t.exitReason)}</td></tr>`,
        )
        .join("")}</tbody></table>`;
    $("#tCsv").onclick = () =>
      download(`${ticker(r.symbol)}-${r.tf}-trades.csv`, tradesCsv(r.trades));
    $("#tClear").onclick = () => {
      app.active.extraMarkers = [];
      app.active.render(false);
    };
    equityChart?.remove();
    const el = $("#tEq");
    equityChart = LW.createChart(el, {
      autoSize: true,
      layout: {
        background: { type: "solid", color: css("--bg") },
        textColor: css("--text"),
        fontSize: 10,
      },
      grid: {
        vertLines: { visible: false },
        horzLines: { color: css("--grid") },
      },
      rightPriceScale: { borderVisible: false },
      timeScale: { borderVisible: false },
    });
    const eq = equityChart.addSeries(LW.AreaSeries, {
      lineColor: "#2962ff",
      topColor: "rgba(41,98,255,.3)",
      bottomColor: "rgba(41,98,255,0)",
      lineWidth: 2,
      title: "Strategy",
    });
    eq.setData(r.equity.map((e) => ({ time: e.time, value: e.value })));
    const bh = equityChart.addSeries(LW.LineSeries, {
      color: "#787b86",
      lineWidth: 1,
      title: "Buy & hold",
      priceLineVisible: false,
    });
    const c0 = r.bars[0].close;
    bh.setData(
      r.bars.map((b) => ({
        time: b.time,
        value: (r.strat.initialCapital * b.close) / c0,
      })),
    );
    equityChart.timeScale().fitContent();
    mountQuantChecks($("#tQuant"), r);
    mountPtqCheck($("#tPtq"), { strategy: r.strat, symbol: r.symbol, tf: r.tf, name: tState.name || `${ticker(r.symbol)} ${r.tf}` });
  }

  // ======================= SCREENER =======================
  const sc = {
    universe: "us",
    rows: [],
    sort: "volume",
    dir: -1,
    view: "overview",
    preset: "all",
    moreFilters: false,
    filters: {},
    scan: null,
    rule: {
      left: { kind: "ind", id: "rsi", params: { length: 14 }, output: "value" },
      op: "<",
      right: { kind: "value", v: 30 },
    },
    tf: "1D",
  };
  async function loadScreener() {
    $("#scTable").innerHTML = '<div class="pad hint-text">Loading…</div>';
    try {
      sc.rows = await api.get(`/api/screener?universe=${sc.universe}`);
      sc.scan = null;
    } catch (e) {
      sc.rows = [];
      app.toast(e.message, "err");
    }
    if (sc.rows.length) renderScreener();
    else drawScreener();
  }
  const VOL_OPTS = [
    ["", "Any", null],
    ["u100k", "Under 100K", (v) => v < 1e5],
    ["u500k", "Under 500K", (v) => v < 5e5],
    ["u1m", "Under 1M", (v) => v < 1e6],
    ["u10m", "Under 10M", (v) => v < 1e7],
    ["u100m", "Under 100M", (v) => v < 1e8],
    ["o100k", "Over 100K", (v) => v >= 1e5],
    ["o500k", "Over 500K", (v) => v >= 5e5],
    ["o1m", "Over 1M", (v) => v >= 1e6],
    ["o5m", "Over 5M", (v) => v >= 5e6],
    ["o10m", "Over 10M", (v) => v >= 1e7],
    ["o20m", "Over 20M", (v) => v >= 2e7],
    ["o50m", "Over 50M", (v) => v >= 5e7],
    ["o100m", "Over 100M", (v) => v >= 1e8],
  ];
  function filtered() {
    const f = sc.filters;
    const term = (f.q || "").toLowerCase();
    const volFn = VOL_OPTS.find(([k]) => k === (f.vol || ""))?.[2];
    const wlSet = f.watchlist ? new Set(app.state.watchlists[f.watchlist] || []) : null;
    return sc.rows
      .filter(
        (r) =>
          (!term || `${r.ticker} ${r.name}`.toLowerCase().includes(term)) &&
          (!wlSet || wlSet.has(r.symbol)) &&
          (f.minPrice == null || r.price >= f.minPrice) &&
          (f.maxPrice == null || r.price <= f.maxPrice) &&
          (f.minChg == null || r.changePct >= f.minChg) &&
          (f.maxChg == null || r.changePct <= f.maxChg) &&
          (!volFn || volFn(r.volume || 0)) &&
          (f.minDollarVol == null || (r.price || 0) * (r.volume || 0) >= f.minDollarVol * 1e6) &&
          (f.minCap == null || (r.marketCap || 0) >= f.minCap * 1e9) &&
          (f.minRelVol == null || (r.relVol || 0) >= f.minRelVol) &&
          (f.maxPe == null || (r.pe != null && r.pe > 0 && r.pe <= f.maxPe)) &&
          (f.minEpsQQ == null || (r.epsQQ != null && r.epsQQ >= f.minEpsQQ)) &&
          (f.minSalesQQ == null || (r.salesQQ != null && r.salesQQ >= f.minSalesQQ)) &&
          (f.maxPeg == null || (r.peg != null && r.peg > 0 && r.peg <= f.maxPeg)) &&
          (f.minRoe == null || (r.roe != null && r.roe >= f.minRoe)) &&
          (f.minDiv == null || (r.divYield != null && r.divYield >= f.minDiv)) &&
          (f.maxDebt == null || (r.debtEq != null && r.debtEq <= f.maxDebt)) &&
          (f.minPerfM == null || (r.perfM != null && r.perfM >= f.minPerfM)) &&
          (f.maxRsi == null || (r.rsi != null && r.rsi <= f.maxRsi)) &&
          (!f.analyst || (r.analystRecom != null && r.analystRecom <= (f.analyst === "sb" ? 1.5 : 2.5))) &&
          (!f.sector || r.sector === f.sector) &&
          (!sc.scan || sc.scan[r.symbol]?.pass),
      )
      .sort(
        (a, b) =>
          sc.dir *
          (typeof a[sc.sort] === "string"
            ? a[sc.sort].localeCompare(b[sc.sort])
            : (a[sc.sort] || 0) - (b[sc.sort] || 0)),
      );
  }
  function renderScreener() {
    const sectors = [
      ...new Set(sc.rows.map((r) => r.sector).filter(Boolean)),
    ].sort();
    const hasFinviz = sc.rows.some((r) => r.analystRecom != null || r.epsQQ != null || r.perfW != null || r.roe != null);
    const hasRelVol = sc.rows.some((r) => r.relVol != null);
    const hasVal = sc.rows.some((r) => r.pe != null || r.fwdPe != null || r.pb != null);
    const hasTech = sc.rows.some((r) => r.sma50 != null || r.sma200 != null || r.rsi != null);
    const n = (k, label, w = 80) =>
      `<label class="field">${label}<input data-f="${k}" type="number" step="any" style="width:${w}px" value="${sc.filters[k] ?? ""}"></label>`;
    const presets = [
      ["all", "All"],
      ...(sc.universe === "us" ? [["cap", "Most capitalized"]] : []),
      ["gainers", "Top gainers"],
      ...(hasRelVol ? [["relvol", "High rel volume"]] : []),
      ...(hasFinviz ? [["growth", "High EPS growth"], ["oversold", "Oversold (RSI < 30)"], ["strongbuy", "Strong Buy"]] : []),
      ["wl", "My Watchlist"],
    ];
    const chips = [];
    if (sc.filters.minCap != null) chips.push(["minCap", `Mkt cap ≥ $${sc.filters.minCap}B`]);
    if (sc.filters.vol) chips.push(["vol", `Vol: ${VOL_OPTS.find(([k]) => k === sc.filters.vol)?.[1]}`]);
    if (sc.filters.minRelVol != null) chips.push(["minRelVol", `Rel vol ≥ ${sc.filters.minRelVol}x`]);
    if (sc.filters.minDollarVol != null) chips.push(["minDollarVol", `Price × vol ≥ $${sc.filters.minDollarVol}M`]);
    if (sc.filters.maxPe != null) chips.push(["maxPe", `P/E ≤ ${sc.filters.maxPe}`]);
    if (sc.filters.minEpsQQ != null) chips.push(["minEpsQQ", `EPS Q/Q ≥ ${sc.filters.minEpsQQ}%`]);
    if (sc.filters.minSalesQQ != null) chips.push(["minSalesQQ", `Sales Q/Q ≥ ${sc.filters.minSalesQQ}%`]);
    if (sc.filters.maxPeg != null) chips.push(["maxPeg", `PEG ≤ ${sc.filters.maxPeg}`]);
    if (sc.filters.minRoe != null) chips.push(["minRoe", `ROE ≥ ${sc.filters.minRoe}%`]);
    if (sc.filters.minDiv != null) chips.push(["minDiv", `Div ≥ ${sc.filters.minDiv}%`]);
    if (sc.filters.maxDebt != null) chips.push(["maxDebt", `Debt/Eq ≤ ${sc.filters.maxDebt}`]);
    if (sc.filters.minPerfM != null) chips.push(["minPerfM", `1M ≥ ${sc.filters.minPerfM}%`]);
    if (sc.filters.maxRsi != null) chips.push(["maxRsi", `RSI ≤ ${sc.filters.maxRsi}`]);
    if (sc.filters.analyst) chips.push(["analyst", sc.filters.analyst === "sb" ? "Analyst: Strong Buy" : "Analyst: Buy+"]);
    if (sc.filters.watchlist) chips.push(["watchlist", `Watchlist: ${sc.filters.watchlist}`]);

    const views = [
      ["overview", "Overview"],
      ...(hasFinviz ? [["performance", "Performance"]] : []),
      ...(hasTech ? [["technicals", "Technicals"]] : []),
      ...(hasVal ? [["valuation", "Valuation"]] : []),
      ...(hasFinviz ? [["profitability", "Profitability"]] : []),
    ];
    if (!views.some(([k]) => k === sc.view)) sc.view = "overview";

    bottom.innerHTML = `<div class="pad">
      <div class="sc-presets">${presets.map(([k, l]) => `<button class="sc-preset ${sc.preset === k ? "on" : ""}" data-preset="${k}">${l}</button>`).join("")}</div>
      <div class="row-flex">
      <label class="field">Market<select id="scU"><option value="crypto">Crypto (USDT pairs)</option><option value="us">US stocks</option><option value="etf">US ETFs</option><option value="india">India (NSE, 100 largest)</option></select></label>
      <label class="field">Search<input data-f="q" value="${esc(sc.filters.q || "")}" style="width:110px"></label>
      ${n("minPrice", "Price from", 72)}${n("maxPrice", "Price to", 72)}${n("minChg", "Chg % from", 68)}${n("maxChg", "Chg % to", 68)}<label class="field">Volume<select data-f="vol">${VOL_OPTS.map(([k, l]) => `<option value="${k}" ${k === (sc.filters.vol || "") ? "selected" : ""}>${l}</option>`).join("")}</select></label>${["us", "etf"].includes(sc.universe) ? n("minCap", "Mkt cap ($B)", 84) : ""}<label class="field">Price×Vol ($M)<select data-f="minDollarVol"><option value="">Any</option><option value="10" ${sc.filters.minDollarVol === 10 ? "selected" : ""}>&gt; $10M</option><option value="50" ${sc.filters.minDollarVol === 50 ? "selected" : ""}>&gt; $50M</option><option value="200" ${sc.filters.minDollarVol === 200 ? "selected" : ""}>&gt; $200M</option></select></label>${hasRelVol ? `<label class="field">Rel Vol<select data-f="minRelVol"><option value="">Any</option><option value="1.5" ${sc.filters.minRelVol === 1.5 ? "selected" : ""}>&gt; 1.5x</option><option value="2" ${sc.filters.minRelVol === 2 ? "selected" : ""}>&gt; 2x</option><option value="3" ${sc.filters.minRelVol === 3 ? "selected" : ""}>&gt; 3x</option></select></label>` : ""}${hasVal ? `<label class="field">P/E<select data-f="maxPe"><option value="">Any</option><option value="15" ${sc.filters.maxPe === 15 ? "selected" : ""}>&le; 15</option><option value="25" ${sc.filters.maxPe === 25 ? "selected" : ""}>&le; 25</option><option value="40" ${sc.filters.maxPe === 40 ? "selected" : ""}>&le; 40</option></select></label>` : ""}${hasFinviz ? `<label class="field">Analyst<select data-f="analyst"><option value="">Any</option><option value="sb" ${sc.filters.analyst === "sb" ? "selected" : ""}>Strong Buy</option><option value="buy" ${sc.filters.analyst === "buy" ? "selected" : ""}>Buy+</option></select></label>` : ""}
      ${sectors.length > 1 ? `<label class="field">Sector<select data-f="sector"><option value="">All</option>${sectors.map((s) => `<option ${s === sc.filters.sector ? "selected" : ""}>${esc(s)}</option>`).join("")}</select></label>` : ""}
      <label class="field">Watchlist<select data-f="watchlist"><option value="">All</option>${Object.keys(app.state.watchlists).map((w) => `<option value="${esc(w)}" ${sc.filters.watchlist === w ? "selected" : ""}>${esc(w)}</option>`).join("")}</select></label>
      ${hasFinviz ? `<button class="btn" id="scMoreBtn" style="align-self:end">${sc.moreFilters ? "Less filters ▴" : "More filters ▾"}</button>` : ""}
      <button class="btn" id="scRefresh" style="align-self:end">Refresh</button></div>
      ${hasFinviz && sc.moreFilters ? `<div class="row-flex" style="margin-top:8px">${n("minEpsQQ", "EPS Q/Q ≥ %", 78)}${n("minSalesQQ", "Sales Q/Q ≥ %", 82)}${n("maxPeg", "PEG ≤", 64)}${n("minRoe", "ROE ≥ %", 70)}${n("minDiv", "Div ≥ %", 68)}${n("maxDebt", "Debt/Eq ≤", 72)}${n("minPerfM", "1M Perf ≥ %", 80)}${n("maxRsi", "RSI ≤", 64)}</div>` : ""}
      ${chips.length ? `<div class="sc-chips">${chips.map(([k, l]) => `<span class="sc-chip">${esc(l)}<button data-rmchip="${k}" title="Remove">×</button></span>`).join("")}<button class="btn small" id="scClearFilters">Clear all</button></div>` : ""}
      <div class="row-flex" style="margin-top:8px"><span class="hint-text">Technical filter:</span><div class="rules" id="scRule" style="margin:0">${ruleHtml(sc.rule)}</div><span class="hint-text">On</span><select class="in" id="scTf" style="width:auto">${["1h", "4h", "1D", "1W"].map((t) => `<option ${t === sc.tf ? "selected" : ""}>${t}</option>`).join("")}</select><button class="btn primary" id="scScan">Scan top 100</button>${sc.scan ? '<button class="btn" id="scClear">Clear scan</button>' : ""}</div></div>
      ${views.length > 1 ? `<div class="sc-views">${views.map(([k, l]) => `<button class="sc-view ${sc.view === k ? "on" : ""}" data-scview="${k}">${l}</button>`).join("")}</div>` : ""}
      <div id="scTable"></div>`;
    $("#scU").value = sc.universe;
    $("#scU").onchange = (e) => {
      sc.universe = e.target.value;
      sc.filters = {};
      sc.preset = "all";
      renderScreener();
      loadScreener();
    };
    bottom.querySelectorAll("[data-preset]").forEach((b) => {
      b.onclick = () => {
        const p = b.dataset.preset;
        sc.preset = p;
        sc.filters = {};
        if (p === "cap") { sc.sort = "marketCap"; sc.dir = -1; }
        else if (p === "gainers") { sc.filters.minChg = 2; sc.sort = "changePct"; sc.dir = -1; }
        else if (p === "relvol") { sc.filters.minRelVol = 1.5; sc.sort = "relVol"; sc.dir = -1; }
        else if (p === "growth") { sc.filters.minEpsQQ = 20; sc.sort = "epsQQ"; sc.dir = -1; }
        else if (p === "oversold") { sc.filters.maxRsi = 30; sc.sort = "rsi"; sc.dir = 1; }
        else if (p === "strongbuy") { sc.filters.analyst = "sb"; sc.sort = "marketCap"; sc.dir = -1; }
        else if (p === "wl") { sc.filters.watchlist = app.state.activeWatchlist; sc.sort = "changePct"; sc.dir = -1; }
        else { sc.sort = "volume"; sc.dir = -1; }
        renderScreener();
      };
    });
    bottom.querySelectorAll("[data-rmchip]").forEach((b) => {
      b.onclick = () => {
        delete sc.filters[b.dataset.rmchip];
        sc.preset = "all";
        renderScreener();
      };
    });
    const clrAll = $("#scClearFilters");
    if (clrAll) clrAll.onclick = () => { sc.filters = {}; sc.preset = "all"; renderScreener(); };
    bottom.querySelectorAll("[data-scview]").forEach((b) => {
      b.onclick = () => {
        sc.view = b.dataset.scview;
        renderScreener();
      };
    });
    const moreBtn = $("#scMoreBtn");
    if (moreBtn) moreBtn.onclick = () => { sc.moreFilters = !sc.moreFilters; renderScreener(); };
    bottom.querySelectorAll("[data-f]").forEach((el) => {
      el.oninput = () => {
        const v = el.value.trim();
        sc.preset = "all";
        sc.filters[el.dataset.f] =
          v === "" ? null : (el.type === "number" || ["minRelVol", "minDollarVol", "maxPe"].includes(el.dataset.f)) ? Number(v) : v;
        drawScreener();
      };
    });
    bindRules($("#scRule"));
    $("#scRule .x")?.remove();
    $("#scRefresh").onclick = loadScreener;
    $("#scClear") &&
      ($("#scClear").onclick = () => {
        sc.scan = null;
        renderScreener();
      });
    $("#scScan").onclick = async () => {
      const [rule] = readRules($("#scRule"));
      sc.rule = rule;
      sc.tf = $("#scTf").value;
      const c = compileRules({ rules: [rule] });
      const prev = sc.scan;
      sc.scan = null;
      const targets = filtered()
        .sort((a, b) => b.volume - a.volume)
        .slice(0, 100)
        .map((r) => r.symbol);
      sc.scan = prev;
      $("#scScan").textContent = `Scanning ${targets.length}…`;
      try {
        const res = await api.post("/api/scan", {
          symbols: targets,
          tf: sc.tf,
          indicators: c.indicators,
          rules: c.rules,
        });
        sc.scan = Object.fromEntries(res.map((x) => [x.symbol, x]));
        const hits = res.filter((x) => x.pass).length;
        app.toast(`${hits} of ${targets.length} match.`);
      } catch (e) {
        app.toast(e.message, "err");
      }
      renderScreener();
    };
    if (!sc.rows.length) loadScreener();
    else drawScreener();
  }
  function drawScreener() {
    const box = $("#scTable");
    if (!box) return;
    const rows = filtered();
    const hasFinviz = sc.rows.some((r) => r.analystRecom != null || r.epsQQ != null || r.perfW != null || r.roe != null);
    const hasRelVol = sc.rows.some((r) => r.relVol != null);
    const hasVal = sc.rows.some((r) => r.pe != null || r.fwdPe != null || r.pb != null);
    const hasDiv = sc.rows.some((r) => r.divYield != null);
    const pctTd = (v) => v == null ? "<td>—</td>" : `<td class="${v >= 0 ? "up" : "down"}">${fmtPct(v)}</td>`;
    const ratHtml = (v) => {
      if (v == null) return "<td>—</td>";
      if (v <= 1.5) return `<td class="sc-rat-sb">Strong buy</td>`;
      if (v <= 2.5) return `<td class="sc-rat-b">Buy</td>`;
      if (v <= 3.5) return `<td class="sc-rat-n">Neutral</td>`;
      return `<td class="sc-rat-s">Sell</td>`;
    };
    const isUS = ["us", "etf"].includes(sc.universe);
    const colsByView = {
      overview: [
        ["ticker", "Symbol"], ["name", "Name"], ["price", "Price"], ["changePct", "Change %"],
        ["volume", sc.universe === "crypto" ? "Volume (USDT)" : "Volume"],
        ...(hasRelVol ? [["relVol", "Rel Vol"]] : []),
        ...(isUS ? [["marketCap", "Market cap"]] : []),
        ...(hasVal ? [["pe", "P/E"]] : []),
        ...(hasDiv ? [["divYield", "Div %"]] : []),
        ...(sc.universe !== "crypto" ? [["sector", "Sector"]] : []),
        ...(hasFinviz ? [["analystRecom", "Analyst"]] : []),
      ],
      performance: [
        ["ticker", "Symbol"], ["name", "Name"], ["price", "Price"], ["changePct", "Today"],
        ["perfW", "1W %"], ["perfM", "1M %"], ["perfQ", "3M %"], ["perfH", "6M %"], ["perfY", "1Y %"],
      ],
      technicals: [
        ["ticker", "Symbol"], ["price", "Price"], ["changePct", "Change %"], ["volume", "Volume"],
        ...(hasRelVol ? [["relVol", "Rel Vol"]] : []),
        ...(hasFinviz ? [["rsi", "RSI (14)"], ["sma20", "SMA 20"]] : []),
        ["sma50", "SMA 50"], ["sma200", "SMA 200"],
      ],
      valuation: [
        ["ticker", "Symbol"], ["name", "Name"], ["marketCap", "Market cap"], ["pe", "P/E"],
        ["fwdPe", "Fwd P/E"], ...(hasFinviz ? [["peg", "PEG"], ["ps", "P/S"]] : []), ["pb", "P/B"], ["divYield", "Div %"],
      ],
      profitability: [
        ["ticker", "Symbol"], ["name", "Name"], ["marketCap", "Market cap"], ["roe", "ROE %"],
        ["debtEq", "Debt/Eq"], ["epsQQ", "EPS Q/Q"], ["salesQQ", "Sales Q/Q"], ["shortFloat", "Short %"],
      ],
    };
    const cols = colsByView[sc.view] || colsByView.overview;
    const cellFor = (r, k) => {
      switch (k) {
        case "ticker": return `<td><b>${esc(r.ticker)}</b></td>`;
        case "name": return `<td class="l muted">${esc((r.name || "").slice(0, 36))}</td>`;
        case "price": return `<td>${fmtPrice(r.price)}</td>`;
        case "changePct": return pctTd(r.changePct);
        case "volume": return `<td>${fmtNum(r.volume, 0)}</td>`;
        case "marketCap": return `<td>${r.marketCap ? fmtNum(r.marketCap, 0) : "—"}</td>`;
        case "sector": return `<td class="l muted">${esc(r.sector)}</td>`;
        case "relVol": return `<td>${r.relVol != null ? `${r.relVol.toFixed(2)}x` : "—"}</td>`;
        case "pe": return `<td>${r.pe != null ? r.pe.toFixed(1) : "—"}</td>`;
        case "fwdPe": return `<td>${r.fwdPe != null ? r.fwdPe.toFixed(1) : "—"}</td>`;
        case "peg": return `<td>${r.peg != null ? r.peg.toFixed(2) : "—"}</td>`;
        case "ps": return `<td>${r.ps != null ? r.ps.toFixed(2) : "—"}</td>`;
        case "pb": return `<td>${r.pb != null ? r.pb.toFixed(2) : "—"}</td>`;
        case "divYield": return `<td>${r.divYield != null ? `${r.divYield.toFixed(2)}%` : "—"}</td>`;
        case "roe": return pctTd(r.roe);
        case "debtEq": return `<td>${r.debtEq != null ? r.debtEq.toFixed(2) : "—"}</td>`;
        case "epsQQ": return pctTd(r.epsQQ);
        case "salesQQ": return pctTd(r.salesQQ);
        case "shortFloat": return `<td>${r.shortFloat != null ? `${r.shortFloat.toFixed(1)}%` : "—"}</td>`;
        case "rsi": return `<td>${r.rsi != null ? r.rsi.toFixed(1) : "—"}</td>`;
        case "perfW": case "perfM": case "perfQ": case "perfH": case "perfY":
        case "sma20": case "sma50": case "sma200": return pctTd(r[k]);
        case "analystRecom": return ratHtml(r.analystRecom);
        default: return "<td>—</td>";
      }
    };
    box.innerHTML = `<table class="t"><thead><tr>${cols.map(([k, l]) => `<th data-k="${k}" class="${k === "name" || k === "sector" ? "l" : ""}">${l}${sc.sort === k ? (sc.dir < 0 ? " ↓" : " ↑") : ""}</th>`).join("")}</tr></thead><tbody>${rows
      .slice(0, 500)
      .map((r) => `<tr data-s="${esc(r.symbol)}">${cols.map(([k]) => cellFor(r, k)).join("")}</tr>`)
      .join("")}</tbody></table><div class="pad hint-text">${rows.length} match${rows.length === 1 ? "" : "es"}${rows.length > 500 ? " (showing 500)" : ""}. Click a row to open its chart.</div>`;
    box.querySelector("thead").onclick = (e) => {
      const k = e.target.closest("th")?.dataset.k;
      if (!k) return;
      sc.dir = sc.sort === k ? -sc.dir : -1;
      sc.sort = k;
      drawScreener();
    };
    box.querySelector("tbody").onclick = (e) => {
      const s = e.target.closest("tr")?.dataset.s;
      if (s) app.setSymbol(s);
    };
  }

  // ======================= HEATMAP =======================
  const hm = { universe: "us", size: "marketCap", group: "sector" };
  async function renderHeatmap() {
    bottom.innerHTML = `<div class="pad row-flex"><label class="field">Market<select id="hmU"><option value="us">US stocks</option><option value="etf">US ETFs</option><option value="crypto">Crypto</option><option value="all">All (Stocks, ETFs &amp; Crypto)</option></select></label><label class="field">Group by<select id="hmG"><option value="sector">Sector (with stocks)</option><option value="sectorMap">By Sector (summary)</option><option value="assetClass">Asset class (with assets)</option><option value="assetClassMap">By Asset class (summary)</option><option value="none">Flat</option></select></label><label class="field">Size by<select id="hmS"><option value="marketCap">Market cap</option><option value="volume">Volume</option></select></label><span class="hint-text" style="align-self:end">Colour = today's change. Click a tile to open its chart.</span></div><div class="heatmap-wrap" style="height:calc(100% - 64px)"><canvas id="hmC"></canvas></div>`;
    $("#hmU").value = hm.universe;
    $("#hmG").value = hm.group;
    $("#hmS").value = hm.size;
    $("#hmU").onchange = (e) => {
      hm.universe = e.target.value;
      renderHeatmap();
    };
    $("#hmG").onchange = (e) => {
      hm.group = e.target.value;
      drawHeatmap();
    };
    $("#hmS").onchange = (e) => {
      hm.size = e.target.value;
      drawHeatmap();
    };
    try {
      if (hm.universe === "all") {
        const [us, etf, cry] = await Promise.all([
          api.get("/api/screener?universe=us").catch(() => []),
          api.get("/api/screener?universe=etf").catch(() => []),
          api.get("/api/screener?universe=crypto").catch(() => []),
        ]);
        hm.rows = [
          ...us.filter((r) => r.marketCap > 0).sort((a, b) => b.marketCap - a.marketCap).slice(0, 60).map((r) => ({ ...r, assetClass: "US Stocks" })),
          ...etf.slice(0, 30).map((r) => ({ ...r, assetClass: "US ETFs", sector: r.sector || "ETF" })),
          ...cry.sort((a, b) => b.volume - a.volume).slice(0, 35).map((r) => ({ ...r, assetClass: "Crypto", sector: "Crypto" })),
        ];
      } else {
        const rows = await api.get(`/api/screener?universe=${hm.universe}`);
        const ac = hm.universe === "crypto" ? "Crypto" : hm.universe === "etf" ? "US ETFs" : "US Stocks";
        hm.rows = (
          hm.universe === "us"
            ? rows.filter((r) => r.marketCap > 0).sort((a, b) => b.marketCap - a.marketCap).slice(0, 200)
            : rows.sort((a, b) => b.volume - a.volume).slice(0, 100)
        ).map((r) => ({ ...r, assetClass: ac, sector: r.sector || (ac === "Crypto" ? "Crypto" : "Other") }));
      }
      if (!hm.rows.length) {
        $(".heatmap-wrap").innerHTML = '<div class="pad hint-text">No heatmap data available.</div>';
        return;
      }
      requestAnimationFrame(() => {
        drawHeatmap();
        const wrap = $(".heatmap-wrap");
        if (wrap && typeof ResizeObserver !== "undefined")
          new ResizeObserver(() => drawHeatmap()).observe(wrap);
      });
    } catch (e) {
      app.toast(e.message, "err");
    }
  }
  function squarify(items, x, y, w, h) {
    const out = [];
    let rest = items.filter((i) => i.value > 0);
    const total = rest.reduce((a, i) => a + i.value, 0);
    if (!total) return out;
    const scale = (w * h) / total;
    let rx = x,
      ry = y,
      rw = w,
      rh = h;
    while (rest.length) {
      const short = Math.min(rw, rh);
      const row = [];
      let best = Infinity;
      for (const it of rest) {
        const test = [...row, it];
        const s = test.reduce((a, i) => a + i.value * scale, 0);
        const max = Math.max(...test.map((i) => i.value * scale)),
          min = Math.min(...test.map((i) => i.value * scale));
        const worst = Math.max(
          (short * short * max) / (s * s),
          (s * s) / (short * short * min),
        );
        if (worst > best) break;
        best = worst;
        row.push(it);
      }
      const area = row.reduce((a, i) => a + i.value * scale, 0);
      const thick = area / short;
      let off = 0;
      for (const it of row) {
        const len = (it.value * scale) / thick;
        if (rw >= rh) out.push({ ...it, x: rx, y: ry + off, w: thick, h: len });
        else out.push({ ...it, x: rx + off, y: ry, w: len, h: thick });
        off += len;
      }
      if (rw >= rh) {
        rx += thick;
        rw -= thick;
      } else {
        ry += thick;
        rh -= thick;
      }
      rest = rest.slice(row.length);
    }
    return out;
  }
  function drawHeatmap() {
    const c = $("#hmC");
    if (!c || !hm.rows) return;
    const dpr = window.devicePixelRatio || 1,
      W = c.clientWidth,
      H = c.clientHeight;
    c.width = W * dpr;
    c.height = H * dpr;
    const ctx = c.getContext("2d");
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, W, H);
    const cap = hm.universe === "us" ? 3 : 8;
    const color = (ch) => {
      const t = Math.max(-1, Math.min(1, ch / cap));
      const base = [66, 69, 80],
        up = [8, 153, 129],
        dn = [242, 54, 69];
      const tgt = t >= 0 ? up : dn,
        k = Math.abs(t);
      return `rgb(${base.map((b, i) => Math.round(b + (tgt[i] - b) * k)).join(",")})`;
    };
    const val = (r) =>
      Math.max(
        1,
        hm.size === "volume"
          ? r.volume * (r.assetClass === "Crypto" ? 1 : r.price || 1)
          : r.marketCap || r.volume,
      );
    let tiles = [];
    if (hm.group === "sectorMap" || hm.group === "assetClassMap") {
      const byKey = {};
      for (const r of hm.rows) {
        const key = hm.group === "assetClassMap" ? (r.assetClass || "Other") : (r.sector || r.assetClass || "Other");
        (byKey[key] ||= []).push(r);
      }
      const summary = Object.entries(byKey).map(([name, rs]) => {
        let totalW = 0, weightedChg = 0;
        let top = rs[0];
        for (const r of rs) {
          const w = val(r);
          totalW += w;
          weightedChg += (r.changePct || 0) * w;
          if (val(r) > val(top)) top = r;
        }
        return {
          ticker: name,
          name: `${name} (${rs.length})`,
          symbol: top?.symbol,
          price: top?.price,
          changePct: totalW > 0 ? weightedChg / totalW : 0,
          value: totalW,
        };
      }).sort((a, b) => b.value - a.value);
      tiles = squarify(summary, 0, 0, W, H);
    } else if (hm.group !== "none" && (hm.group === "assetClass" || hm.universe !== "crypto")) {
      const byGroup = {};
      for (const r of hm.rows) {
        const key = hm.group === "assetClass" ? (r.assetClass || "Other") : (r.sector || r.assetClass || "Other");
        (byGroup[key] ||= []).push(r);
      }
      const groups = Object.entries(byGroup)
        .map(([name, rs]) => ({
          name,
          value: rs.reduce((a, r) => a + val(r), 0),
          rs,
        }))
        .sort((a, b) => b.value - a.value);
      for (const g of squarify(groups, 0, 0, W, H)) {
        const inner = squarify(
          g.rs
            .map((r) => ({ ...r, value: val(r) }))
            .sort((a, b) => b.value - a.value),
          g.x + 1,
          g.y + 14,
          g.w - 2,
          g.h - 15,
        );
        tiles.push(...inner);
        ctx.fillStyle = css("--panel");
        ctx.fillRect(g.x, g.y, g.w, g.h);
        ctx.fillStyle = css("--muted");
        ctx.font = "600 10px -apple-system, Segoe UI, sans-serif";
        ctx.textBaseline = "top";
        if (g.w > 50)
          ctx.fillText(
            g.name.toUpperCase().slice(0, Math.floor(g.w / 7)),
            g.x + 4,
            g.y + 2,
          );
      }
    } else
      tiles = squarify(
        hm.rows
          .map((r) => ({ ...r, value: val(r) }))
          .sort((a, b) => b.value - a.value),
        0,
        0,
        W,
        H,
      );
    for (const t of tiles) {
      ctx.fillStyle = color(t.changePct);
      ctx.fillRect(t.x + 0.5, t.y + 0.5, t.w - 1, t.h - 1);
      if (t.w > 34 && t.h > 22) {
        const fs = Math.max(10, Math.min(22, Math.sqrt(t.w * t.h) / 5));
        ctx.fillStyle = "#fff";
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.font = `600 ${fs}px -apple-system, Segoe UI, sans-serif`;
        ctx.fillText(
          t.ticker.replace(/USDT$/, ""),
          t.x + t.w / 2,
          t.y + t.h / 2 - (t.h > 40 ? fs * 0.45 : 0),
        );
        if (t.h > 40) {
          ctx.font = `${fs * 0.75}px -apple-system, Segoe UI, sans-serif`;
          ctx.fillText(
            fmtPct(t.changePct),
            t.x + t.w / 2,
            t.y + t.h / 2 + fs * 0.6,
          );
        }
        ctx.textAlign = "left";
      }
    }
    hm.tiles = tiles;
    let tip = document.querySelector(".tip");
    c.onmousemove = (e) => {
      const r = c.getBoundingClientRect(),
        x = e.clientX - r.left,
        y = e.clientY - r.top;
      const t = tiles.find(
        (q) => x >= q.x && x <= q.x + q.w && y >= q.y && y <= q.y + q.h,
      );
      if (!t) {
        tip?.remove();
        tip = null;
        return;
      }
      if (!tip) {
        tip = document.createElement("div");
        tip.className = "tip";
        document.body.appendChild(tip);
      }
      tip.innerHTML = `<b>${esc(t.ticker)}</b> ${esc(t.name || "")}<br>${fmtPrice(t.price)} <span class="${t.changePct >= 0 ? "up" : "down"}">${fmtPct(t.changePct)}</span>${t.marketCap ? `<br>Market cap ${fmtNum(t.marketCap)}` : ""}`;
      tip.style.left = `${e.clientX + 14}px`;
      tip.style.top = `${e.clientY + 14}px`;
    };
    c.onmouseleave = () => {
      tip?.remove();
      tip = null;
    };
    c.onclick = (e) => {
      const r = c.getBoundingClientRect(),
        x = e.clientX - r.left,
        y = e.clientY - r.top;
      const t = tiles.find(
        (q) => x >= q.x && x <= q.x + q.w && y >= q.y && y <= q.y + q.h,
      );
      if (t) app.setSymbol(t.symbol);
    };
  }
  window.addEventListener("resize", () => {
    if (bottomTab === "heatmap") drawHeatmap();
  });

  // ======================= PAPER TRADING =======================
  // While the active chart is in bar replay, paper trading uses a separate practice account that
  // fills at the replayed bar's prices, so replay trades never mix with the live paper account.
  const replayPane = () => (app.active?.replay ? app.active : null);
  const freshAccount = () => ({ initial: 100000, cash: 100000, feePct: 0.05, positions: {}, orders: [], history: [] });
  const paper = () => (replayPane() ? (app.state.replayPaper ||= freshAccount()) : livePaper());
  const livePaper = () =>
    (app.state.paper ||= {
      initial: 100000,
      cash: 100000,
      feePct: 0.05,
      positions: {},
      orders: [],
      history: [],
    });
  const price = (s) => {
    const rp = replayPane();
    if (rp && s === rp.cfg.symbol) return rp.bars[rp.replay.index]?.close;
    return rp ? null : app.prices[s];
  };
  function paperSymbols() {
    const p = app.state.paper;
    return p
      ? [...Object.keys(p.positions), ...p.orders.map((o) => o.symbol)]
      : [];
  }
  function fill(sym, side, qty, px, note = "", acct = null) {
    const p = acct || paper();
    const rp = acct ? null : replayPane();
    const signed = side === "buy" ? qty : -qty;
    const pos = p.positions[sym] || { qty: 0, avg: 0 };
    const fee = Math.abs(qty * px) * (p.feePct / 100);
    let realized = 0;
    if (pos.qty !== 0 && Math.sign(pos.qty) !== Math.sign(signed)) {
      const closing =
        Math.sign(signed) * Math.min(Math.abs(signed), Math.abs(pos.qty));
      realized = -closing * (px - pos.avg);
    }
    const nq = pos.qty + signed;
    if (nq === 0) delete p.positions[sym];
    else if (pos.qty === 0 || Math.sign(nq) !== Math.sign(pos.qty))
      p.positions[sym] = { qty: nq, avg: px };
    else if (Math.sign(signed) === Math.sign(pos.qty))
      p.positions[sym] = {
        qty: nq,
        avg: (pos.qty * pos.avg + signed * px) / nq,
      };
    else p.positions[sym] = { qty: nq, avg: pos.avg };
    p.cash -= signed * px + fee;
    p.history.unshift({
      time: rp ? rp.bars[rp.replay.index].time * 1000 : Date.now(),
      symbol: sym,
      side,
      qty,
      price: px,
      fee,
      realized: realized - fee,
      note,
    });
    p.history = p.history.slice(0, 500);
    syncBrackets(p, sym);
    app.persist();
    app.toast(
      `Paper ${side} ${fmtNum(qty, 4)} ${ticker(sym)} at ${fmtPrice(px)}`,
    );
  }
  function checkOrders(sym, px) {
    const p = app.state.paper;
    if (!p?.orders.length) return;
    let changed = false;
    for (const o of [...p.orders]) {
      if (o.symbol !== sym || !p.orders.includes(o)) continue;
      const hit =
        o.type === "limit"
          ? o.side === "buy"
            ? px <= o.price
            : px >= o.price
          : o.side === "buy"
            ? px >= o.price
            : px <= o.price;
      if (!hit) continue;
      p.orders = p.orders.filter((x) => x !== o && (!o.oco || x.oco !== o.oco));
      fill(
        sym,
        o.side,
        o.qty,
        o.type === "limit" ? o.price : px,
        o.note || `${o.type} order`,
        p,
      );
      changed = true;
    }
    if (changed && bottomTab === "paper") renderPaper();
  }
  app.priceListeners.add((sym, px) => {
    checkOrders(sym, px);
    if (
      bottomTab === "paper" &&
      !bottomEl.classList.contains("collapsed") &&
      app.state.paper?.positions[sym]
    )
      drawPaperNumbers();
  });
  function equity() {
    const p = paper();
    return (
      p.cash +
      Object.entries(p.positions).reduce(
        (a, [s, pos]) => a + pos.qty * (price(s) ?? pos.avg),
        0,
      )
    );
  }
  function drawPaperNumbers() {
    const p = paper();
    const eq = equity();
    const el = $("#ppEq");
    if (el) {
      el.innerHTML = `<div class="stat"><div class="k">Equity</div><div class="v">${fmtPrice(eq)}</div></div><div class="stat"><div class="k">Cash</div><div class="v">${fmtPrice(p.cash)}</div></div><div class="stat"><div class="k">Total P&amp;L</div><div class="v ${eq >= p.initial ? "up" : "down"}">${fmtPrice(eq - p.initial)} (${fmtPct(((eq - p.initial) / p.initial) * 100)})</div></div>`;
    }
    const pos = $("#ppPos");
    if (pos) {
      pos.innerHTML =
        Object.entries(p.positions)
          .map(([s, x]) => {
            const px = price(s) ?? x.avg,
              pnl = x.qty * (px - x.avg);
            return `<tr data-s="${esc(s)}"><td><b>${esc(ticker(s))}</b></td><td>${x.qty > 0 ? "Long" : "Short"}</td><td>${fmtNum(Math.abs(x.qty), 4)}</td><td>${fmtPrice(x.avg)}</td><td>${fmtPrice(px)}</td><td class="${pnl >= 0 ? "up" : "down"}">${fmtPrice(pnl)} (${fmtPct(((px - x.avg) / x.avg) * 100 * Math.sign(x.qty))})</td><td><button class="btn small" data-close="${esc(s)}">Close</button></td></tr>`;
          })
          .join("") ||
        '<tr><td colspan="7" class="l muted">No open positions.</td></tr>';
    }
  }
  function renderPaper() {
    const p = paper();
    const sym = app.active?.cfg.symbol || "";
    const px = price(sym) ?? app.active?.bars.at(-1)?.close;
    bottom.innerHTML = `<div class="tester"><div class="left">
      <h4 style="margin-top:0">Order ticket · ${esc(ticker(sym))} ${px ? `<span class="muted">${fmtPrice(px)}</span>` : ""}</h4>
      <div class="row-flex"><label class="field">Type<select id="ppType"><option value="market">Market</option><option value="limit">Limit</option><option value="stop">Stop</option></select></label><label class="field">Price<input id="ppPrice" type="number" step="any" value="${px ? Number(px.toPrecision(6)) : ""}" style="width:110px"></label><label class="field">Amount ($)<input id="ppAmt" type="number" step="any" value="1000" style="width:100px"></label></div>
      <div class="row-flex" style="margin-top:6px"><label class="field">Stop loss % (optional)<input id="ppSl" type="number" step="any" style="width:90px"></label><label class="field">Take profit % (optional)<input id="ppTp" type="number" step="any" style="width:90px"></label></div>
      <div class="row-flex" style="margin-top:10px"><button class="btn primary" id="ppBuy" style="background:var(--up);border-color:var(--up)">Buy</button><button class="btn primary" id="ppSell" style="background:var(--down);border-color:var(--down)">Sell / short</button></div>
      <h4>Account</h4><div class="row-flex"><label class="field">Starting balance<input id="ppInit" type="number" value="${p.initial}" style="width:110px"></label><label class="field">Fee % per trade<input id="ppFee" type="number" step="any" value="${p.feePct}" style="width:80px"></label><button class="btn danger" id="ppReset" style="align-self:end">Reset account</button></div>
      <p class="hint-text">${replayPane() ? `<b>Replay trading.</b> Orders fill at the replayed bars' prices in a separate practice account. Step or play the replay to fill limit and stop orders. Exit replay to go back to your live paper account.` : "Simulated fills at the live price. No real money, no exchange connection."}</p>
    </div><div class="right"><div class="stats" id="ppEq"></div>
      <h4>Positions</h4><table class="t"><thead><tr><th>Symbol</th><th>Side</th><th>Qty</th><th>Avg price</th><th>Last</th><th>P&amp;L</th><th></th></tr></thead><tbody id="ppPos"></tbody></table>
      <h4>Working orders</h4><table class="t"><thead><tr><th>Symbol</th><th>Side</th><th>Type</th><th>Price</th><th>Qty</th><th></th></tr></thead><tbody>${p.orders.map((o) => `<tr><td><b>${esc(ticker(o.symbol))}</b></td><td>${esc(o.side)}</td><td>${esc(o.type)}${o.oco ? " (bracket)" : ""}</td><td>${fmtPrice(o.price)}</td><td>${fmtNum(o.qty, 4)}</td><td><button class="btn small" data-cancel="${esc(o.id)}">Cancel</button></td></tr>`).join("") || '<tr><td colspan="6" class="l muted">None.</td></tr>'}</tbody></table>
      <h4>History</h4><table class="t"><thead><tr><th>Time</th><th>Symbol</th><th>Side</th><th>Qty</th><th>Price</th><th>Realised</th></tr></thead><tbody>${p.history
        .slice(0, 100)
        .map(
          (h) =>
            `<tr><td>${new Date(h.time).toLocaleString()}</td><td>${esc(ticker(h.symbol))}</td><td>${esc(h.side)}</td><td>${fmtNum(h.qty, 4)}</td><td>${fmtPrice(h.price)}</td><td class="${h.realized >= 0 ? "up" : "down"}">${h.realized ? fmtPrice(h.realized) : ""}</td></tr>`,
        )
        .join("")}</tbody></table>
    </div></div>`;
    drawPaperNumbers();
    const place = async (side) => {
      const type = $("#ppType").value,
        amt = Number($("#ppAmt").value);
      let cur = price(sym) ?? app.active?.bars.at(-1)?.close;
      if (!cur) {
        try {
          cur = (await api.quotes([sym]))[sym]?.price;
        } catch {
          /* none */
        }
      }
      if (!cur || !(amt > 0))
        return app.toast("Need a live price and an amount.", "err");
      const qty = amt / cur;
      const sl = Number($("#ppSl").value),
        tp = Number($("#ppTp").value);
      const entry = type === "market" ? cur : Number($("#ppPrice").value);
      const exitSide = side === "buy" ? "sell" : "buy",
        dir = side === "buy" ? 1 : -1;
      const addBracket = (parent = null) => {
        const oco = sl > 0 && tp > 0 ? `oco${Date.now()}` : null;
        if (sl > 0)
          paper().orders.push({
            id: `o${Date.now()}s`,
            symbol: sym,
            side: exitSide,
            type: "stop",
            price: entry * (1 - (dir * sl) / 100),
            qty,
            oco,
            bracket: true,
            parent,
            note: "stop loss",
          });
        if (tp > 0)
          paper().orders.push({
            id: `o${Date.now()}t`,
            symbol: sym,
            side: exitSide,
            type: "limit",
            price: entry * (1 + (dir * tp) / 100),
            qty,
            oco,
            bracket: true,
            parent,
            note: "take profit",
          });
      };
      if (type === "market") {
        fill(sym, side, qty, cur);
        addBracket();
      } else {
        if (!(entry > 0)) return app.toast("Set a price for the order.", "err");
        const id = `o${Date.now()}`;
        paper().orders.push({
          id,
          symbol: sym,
          side,
          type,
          price: entry,
          qty: amt / entry,
        });
        addBracket(id);
        app.toast(`${type} ${side} order placed.`);
      }
      app.persist();
      renderPaper();
      refreshQuotes();
    };
    $("#ppBuy").onclick = () => place("buy");
    $("#ppSell").onclick = () => place("sell");
    $("#ppReset").onclick = () => {
      if (
        !confirm(
          "Reset the paper account? Positions, orders and history are cleared.",
        )
      )
        return;
      app.state[replayPane() ? "replayPaper" : "paper"] = {
        initial: Number($("#ppInit").value) || 100000,
        cash: Number($("#ppInit").value) || 100000,
        feePct: Number($("#ppFee").value) || 0,
        positions: {},
        orders: [],
        history: [],
      };
      app.persist();
      renderPaper();
    };
    $("#ppFee").onchange = (e) => {
      paper().feePct = Number(e.target.value) || 0;
      app.persist();
    };
    bottom.onclick = (e) => {
      const close = e.target.closest("[data-close]")?.dataset.close;
      if (close) {
        const pos = paper().positions[close];
        const px2 = price(close) ?? pos.avg;
        fill(
          close,
          pos.qty > 0 ? "sell" : "buy",
          Math.abs(pos.qty),
          px2,
          "closed",
        );
        paper().orders = paper().orders.filter((o) => o.symbol !== close);
        app.persist();
        renderPaper();
      }
      const cancel = e.target.closest("[data-cancel]")?.dataset.cancel;
      if (cancel) {
        paper().orders = paper().orders.filter((o) => o.id !== cancel);
        app.persist();
        renderPaper();
      }
    };
  }

  // ======================= INDICATOR EDITOR =======================
  const TEMPLATE = `export default {
  name: 'EMA ribbon squeeze',
  overlay: true, // true = drawn on the price chart, false = its own pane
  inputs: [
    { key: 'fast', label: 'Fast EMA', type: 'int', default: 8 },
    { key: 'slow', label: 'Slow EMA', type: 'int', default: 34 },
  ],
  outputs: [
    { key: 'fast', label: 'Fast', kind: 'line', color: '#26a69a' },
    { key: 'slow', label: 'Slow', kind: 'line', color: '#ef5350' },
  ],
  // bars: [{ time, open, high, low, close, volume }], p: your inputs,
  // ta: sma, ema, rma, wma, hma, rsi, atr, stdev, highest, lowest, crossover, crossunder, source, compute(...)
  calc(bars, p, ta) {
    const close = ta.source(bars, 'close');
    const fast = ta.ema(close, p.fast), slow = ta.ema(close, p.slow);
    const up = ta.crossover(fast, slow);
    return {
      fast,
      slow,
      markers: bars.filter((b, i) => up[i]).map((b) => ({ time: b.time, position: 'belowBar', shape: 'arrowUp', color: '#26a69a', text: 'Cross' })),
    };
  },
};
`;
  let edFile = null;
  const edListHtml = (list) =>
    list.map((c) => `<div class="card" data-file="${esc(c.file)}"><div class="top"><span>${esc(c.file)}</span><span class="row-flex"><button class="btn small" data-act="open">Edit</button><button class="btn small" data-act="add">Add to chart</button><button class="btn small danger" data-act="del">Delete</button></span></div>${c.error ? `<div class="sub down" style="white-space:pre-line">${esc(c.error)}</div>` : ""}</div>`).join("") || '<p class="hint-text">None yet.</p>';
  async function renderEditor() {
    let list = [];
    try {
      list = await api.get("/api/custom");
    } catch {
      /* none */
    }
    bottom.innerHTML = `<div class="tester"><div class="left"><div class="row-flex"><button class="btn primary" id="edNew">New indicator</button></div>
      <h4>Your indicators</h4><div id="edList">${edListHtml(list)}</div>
      <p class="hint-text">Each indicator is a small JavaScript file in the app's <code>custom</code> folder, in the format in <code>docs/custom-indicators.md</code> (start from <code>docs/indicator-template.js</code>). Each one is checked for format before it's saved. An indicator is a program that runs on your computer with the app's access to your files, so only add code you wrote, your agent wrote, or you've read. You can also ask your AI agent: "add an indicator to Quant Terminal that…" and it will write the file for you.</p></div>
      <div class="right"><div class="row-flex"><input class="in" id="edName" placeholder="Indicator name" style="flex:1"><button class="btn" id="edSave">Save</button><button class="btn primary" id="edSaveAdd">Save and add to chart</button></div><textarea class="in" id="edCode" spellcheck="false" style="flex:1;min-height:220px"></textarea><div id="edErr" class="down" style="white-space:pre-line"></div></div></div>`;
    const code = $("#edCode");
    code.value = TEMPLATE;
    $("#edName").value = "EMA ribbon squeeze";
    code.onkeydown = (e) => {
      if (e.key !== "Tab") return;
      e.preventDefault();
      const s = code.selectionStart;
      code.setRangeText("  ", s, code.selectionEnd, "end");
    };
    $("#edNew").onclick = () => {
      edFile = null;
      code.value = TEMPLATE.replace("'EMA ribbon squeeze'", "'My indicator'");
      $("#edName").value = "My indicator";
    };
    const save = async (add) => {
      $("#edErr").textContent = "";
      const name = $("#edName").value.trim() || "indicator";
      let src = code.value;
      try {
        const r = await api.post("/api/custom", { name, code: src });
        const def = await app.importCustom(r.file);
        if (!def)
          throw new Error(
            "Saved, but the browser could not load it. Check the code.",
          );
        app.toast(`Saved ${r.file}`);
        if (add) app.active.addIndicator(def.id);
        else app.panes.forEach((p) => p.render(false));
        edFile = r.file;
        renderEditorList();
      } catch (e) {
        $("#edErr").textContent = e.message;
      }
    };
    $("#edSave").onclick = () => save(false);
    $("#edSaveAdd").onclick = () => save(true);
    $("#edList").onclick = async (e) => {
      const btn = e.target.closest("[data-act]");
      if (!btn) return;
      const file = btn.closest("[data-file]").dataset.file;
      if (btn.dataset.act === "open") {
        code.value = await (
          await fetch(`/custom/${encodeURIComponent(file)}?v=${Date.now()}`)
        ).text();
        $("#edName").value = file.replace(/\.js$/, "").replace(/-/g, " ");
        edFile = file;
      }
      if (btn.dataset.act === "add") {
        const def = await app.importCustom(file);
        if (def) app.active.addIndicator(def.id);
      }
      if (btn.dataset.act === "del" && confirm(`Delete ${file}?`)) {
        await api.del(`/api/custom/${encodeURIComponent(file)}`);
        renderEditor();
      }
    };
  }
  const renderEditorList = async () => {
    const box = $("#edList");
    if (box) box.innerHTML = edListHtml(await api.get("/api/custom").catch(() => []));
  };

  // Limit and stop orders in the replay account fill when a replayed bar's range reaches them.
  function checkReplayOrders(pane, bar) {
    const p = app.state.replayPaper;
    if (!p?.orders.length) return;
    for (const o of [...p.orders]) {
      if (o.symbol !== pane.cfg.symbol) continue;
      let px = null;
      if (o.type === "limit" && o.side === "buy" && bar.low <= o.price) px = Math.min(o.price, bar.open);
      if (o.type === "limit" && o.side === "sell" && bar.high >= o.price) px = Math.max(o.price, bar.open);
      if (o.type === "stop" && o.side === "buy" && bar.high >= o.price) px = Math.max(o.price, bar.open);
      if (o.type === "stop" && o.side === "sell" && bar.low <= o.price) px = Math.min(o.price, bar.open);
      if (px == null) continue;
      p.orders = p.orders.filter((x) => x !== o && (!o.oco || x.oco !== o.oco));
      fill(o.symbol, o.side, o.qty, px, o.note || `${o.type} order`);
    }
  }
  let paperRenderAt = 0;
  P.onReplayBar = (pane, bar) => {
    if (pane !== app.active || !bar) return;
    checkReplayOrders(pane, bar);
    if (bottomTab === "paper" && !bottomEl.classList.contains("collapsed") && Date.now() - paperRenderAt > 250) { paperRenderAt = Date.now(); renderPaper(); }
  };
  P.onReplayChange = () => {
    if (bottomTab === "paper" && !bottomEl.classList.contains("collapsed")) renderPaper();
  };

  async function renderSnapshot(quiet = false) {
    const sym = app.active?.cfg.symbol;
    if (!sym) {
      sideLower.innerHTML = '<div class="pad hint-text">Open a chart to see its snapshot.</div>';
      return;
    }
    if (!quiet || !sideLower.querySelector(".snap-card"))
      sideLower.innerHTML = `<div class="pad hint-text">Loading snapshot for ${esc(ticker(sym))}…</div>`;
    try {
      const s = await api.get(`/api/snapshot?symbol=${encodeURIComponent(sym)}`);
      if (sideLowerTab !== "snapshot" || app.active?.cfg.symbol !== sym) return;
      if (!s) {
        sideLower.innerHTML = '<div class="pad hint-text">Snapshot unavailable offline.</div>';
        return;
      }
      const cls = s.change == null ? "" : s.change >= 0 ? "up" : "down";
      const sign = s.change != null && s.change >= 0 ? "+" : "";
      const chgStr = s.change != null ? `${sign}${fmtPrice(s.change)} ${sign}${(s.changePct ?? 0).toFixed(2)}%` : "";
      const isOpen = s.marketState === "REGULAR";
      const statusText = isOpen ? "Market open" : s.marketState === "PRE" ? "Pre-market" : s.marketState === "POST" ? "Post-market" : "Market closed";
      const timeStr = s.time ? `Last update at ${new Date(s.time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : "";
      const volTotal = (s.volume || 0) + (s.avgVolume || 0);
      const volPct = volTotal > 0 ? Math.max(8, Math.min(92, (s.volume / volTotal) * 100)) : 50;
      const rangePos = (lo, hi, cur) => {
        if (lo == null || hi == null || cur == null || hi <= lo) return null;
        return Math.max(0, Math.min(100, ((cur - lo) / (hi - lo)) * 100));
      };
      const dayPct = rangePos(s.dayLow, s.dayHigh, s.price);
      const w52Pct = rangePos(s.week52Low, s.week52High, s.price);
      const secLine = [s.sector, s.industry].filter(Boolean).join(" • ");
      const exchLine = [s.name, s.exchange].filter(Boolean).join(" • ");
      const initials = esc(s.ticker.slice(0, 2));

      const ks = s.keyStats || {};
      const nextEarnTxt = ks.nextEarningsDays != null ? `In ${ks.nextEarningsDays} day${ks.nextEarningsDays === 1 ? "" : "s"}` : (ks.nextEarningsDate || "—");
      const keyStatsHtml = (ks.marketCap || ks.pe || ks.nextEarningsDate || ks.divYield)
        ? `<div class="snap-section-title">Key stats</div>
           <div class="snap-ks">
             <div><span>Next earnings report</span><b>${esc(nextEarnTxt)}</b></div>
             <div><span>Market capitalization</span><b>${esc(ks.marketCap || "—")}</b></div>
             <div><span>Dividend yield (indicated)</span><b>${esc(ks.divYield || "—")}</b></div>
             <div><span>Price to earnings Ratio (TTM)</span><b>${esc(ks.pe || "—")}</b></div>
           </div>`
        : "";

      let epsHtml = "";
      const ec = (s.epsChart || []).filter((x) => x.actual != null || x.estimate != null);
      if (ec.length) {
        const W = 250, H = 105, padL = 8, padR = 34, padT = 10, padB = 20;
        const plotW = W - padL - padR, plotH = H - padT - padB;
        const allV = ec.flatMap((x) => [x.actual, x.estimate]).filter((v) => v != null);
        const minE = Math.min(0, ...allV);
        const maxE = Math.max(0.5, ...allV) * 1.1;
        const spanE = Math.max(0.1, maxE - minE);
        const yE = (v) => padT + plotH - ((v - minE) / spanE) * plotH;
        const step = plotW / ec.length;
        const gridSvg = [0, 0.33, 0.67, 1].map((f) => {
          const val = minE + spanE * f;
          const y = padT + plotH * (1 - f);
          return `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="rgba(255,255,255,0.08)"/><text x="${W - padR + 4}" y="${y + 3}" fill="#8d929e" font-size="8">${val.toFixed(2)}</text>`;
        }).join("");
        const dotsSvg = ec.map((x, idx) => {
          const cx = padL + step * (idx + 0.5);
          let out = `<text x="${cx}" y="${H - 4}" text-anchor="middle" fill="#8d929e" font-size="8">${esc(x.label)}</text>`;
          if (x.estimate != null) out += `<circle cx="${cx}" cy="${yE(x.estimate)}" r="4.5" fill="none" stroke="#8d929e" stroke-width="1.2"/>`;
          if (x.actual != null) {
            const beat = x.estimate == null || x.actual >= x.estimate;
            out += `<circle cx="${cx}" cy="${yE(x.actual)}" r="4.5" fill="${beat ? "#26a69a" : "#ef5350"}"/>`;
          }
          return out;
        }).join("");
        epsHtml = `<div class="snap-eps-head"><span class="snap-section-title">EPS</span>${ks.nextEarningsDays != null ? `<span class="snap-days-badge" title="${esc(ks.nextEarningsDate)}">${ks.nextEarningsDays}d</span>` : ""}</div>
          <svg class="snap-svg" viewBox="0 0 ${W} ${H}">${gridSvg}${dotsSvg}</svg>
          <div class="snap-legend"><span><i style="background:#26a69a"></i>Actual</span><span><i style="border:1.2px solid #8d929e;background:none"></i>Estimate</span></div>`;
      }

      let incHtml = "";
      const ic = (s.incomeChart || []).filter((x) => x.rev != null || x.ni != null);
      if (ic.length) {
        const W = 250, H = 110, padL = 34, padR = 38, padT = 8, padB = 20;
        const plotW = W - padL - padR, plotH = H - padT - padB;
        const maxVal = Math.max(...ic.flatMap((x) => [Math.abs(x.rev || 0), Math.abs(x.ni || 0)]), 1);
        const margins = ic.map((x) => x.margin).filter((m) => m != null);
        const minM = margins.length ? Math.floor(Math.min(...margins) - 2) : 0;
        const maxM = margins.length ? Math.ceil(Math.max(...margins) + 2) : 100;
        const spanM = Math.max(1, maxM - minM);
        const yBar = (v) => padT + plotH - (Math.max(0, v || 0) / maxVal) * plotH;
        const yMar = (m) => padT + plotH - ((m - minM) / spanM) * plotH;
        const step = plotW / ic.length;
        const gridY = [0, 0.5, 1].map((f) => {
          const y = padT + plotH * (1 - f);
          const rLbl = fmtNum(maxVal * f);
          const mLbl = `${Math.round(minM + spanM * f)}%`;
          return `<text x="${padL - 4}" y="${y + 3}" text-anchor="end" fill="#8d929e" font-size="8">${mLbl}</text><text x="${W - padR + 4}" y="${y + 3}" text-anchor="start" fill="#8d929e" font-size="8">${rLbl}</text>`;
        }).join("");
        const barsSvg = ic.map((x, idx) => {
          const cx = padL + step * (idx + 0.5);
          const ry = yBar(x.rev), ny = yBar(x.ni);
          const rh = padT + plotH - ry, nh = padT + plotH - ny;
          return `<rect x="${cx - 7}" y="${ry}" width="6" height="${Math.max(1, rh)}" rx="1.5" fill="#3b82f6"/><rect x="${cx + 1}" y="${ny}" width="6" height="${Math.max(1, nh)}" rx="1.5" fill="#26a69a"/><text x="${cx}" y="${H - 4}" text-anchor="middle" fill="#8d929e" font-size="8">${esc(x.label)}</text>`;
        }).join("");
        const mPts = ic.map((x, idx) => x.margin != null ? [padL + step * (idx + 0.5), yMar(x.margin)] : null).filter(Boolean);
        const lineSvg = mPts.length > 1 ? `<polyline fill="none" stroke="#ff9800" stroke-width="1.8" points="${mPts.map((p) => p.join(",")).join(" ")}"/>` : "";
        const dotsSvg = mPts.map(([x, y]) => `<circle cx="${x}" cy="${y}" r="2.5" fill="#131722" stroke="#ff9800" stroke-width="1.5"/>`).join("");
        incHtml = `<div class="snap-section-title">Income statement</div>
          <svg class="snap-svg" viewBox="0 0 ${W} ${H}">${gridY}${barsSvg}${lineSvg}${dotsSvg}</svg>
          <div class="snap-legend"><span><i style="background:#3b82f6"></i>Revenue</span><span><i style="background:#26a69a"></i>Net income</span><span><i style="background:#ff9800"></i>Net margin %</span></div>
          <button class="snap-more" id="snapMoreFin">More financials</button>`;
      }

      const perfHtml = (s.perf || []).length
        ? `<div class="snap-section-title">Performance</div>
           <div class="snap-perf">${s.perf.map((p) => {
             const c = p.pct == null ? "" : p.pct >= 0 ? "up" : "down";
             const txt = p.pct == null ? "—" : `${p.pct >= 0 ? "+" : ""}${p.pct.toFixed(2)}%`;
             return `<div class="snap-tile ${c}"><div class="p-val">${txt}</div><div class="p-lbl">${esc(p.label)}</div></div>`;
           }).join("")}</div>`
        : "";

      const analystHtml = s.analyst && (s.analyst.label || s.analyst.target)
        ? `<div class="fin-earn-pill" style="margin:6px 0 8px">${s.analyst.label ? `<b>${esc(s.analyst.label)}</b> (${esc(s.analyst.recom)})` : ""}${s.analyst.target ? `${s.analyst.label ? " · " : ""}Target <b>${fmtPrice(s.analyst.target)}</b>${s.analyst.upsidePct != null ? ` <span class="${s.analyst.upsidePct >= 0 ? "up" : "down"}">(${s.analyst.upsidePct >= 0 ? "+" : ""}${s.analyst.upsidePct.toFixed(1)}%)</span>` : ""}` : ""}</div>`
        : "";
      const techHtml = (s.technicals || []).length
        ? `<div class="snap-section-title">Technicals (Finviz)</div>
           <div class="snap-fv">${s.technicals.map((x) => `<div><span>${esc(x.label)}</span><b>${esc(x.value)}</b></div>`).join("")}</div>`
        : "";
      const fvHtml = (s.finvizStats || []).length
        ? `<div class="snap-section-title">Fundamentals (Finviz)</div>
           <div class="snap-fv">${s.finvizStats.map((x) => `<div><span>${esc(x.label)}</span><b>${esc(x.value)}</b></div>`).join("")}</div>`
        : "";

      const ext = s.extended;
      const extCls = ext && (ext.change ?? 0) >= 0 ? "up" : "down";
      const extSign = ext && (ext.change ?? 0) >= 0 ? "+" : "";
      const extChgStr = ext && ext.change != null
        ? `${extSign}${ext.change.toFixed(2)} ${ext.changePct != null ? `(${extSign}${ext.changePct.toFixed(2)}%)` : ""}`
        : "";
      const extTime = ext?.time ? new Date(ext.time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "";
      const extHtml = ext && ext.price != null
        ? `<div class="snap-ext">
            <div class="snap-price-row">
              <span class="snap-ext-price">${fmtPrice(ext.price)}</span>
              <span class="snap-cur">${esc(s.currency)}</span>
              ${extChgStr ? `<span class="snap-chg ${extCls}">${esc(extChgStr)}</span>` : ""}
            </div>
            <div class="snap-ext-status"><span class="snap-ext-badge ${ext.session}">${ext.session === "pre" ? "☀ Pre-market" : "☾ Post-market"}</span>${extTime ? `<span>Last update at ${esc(extTime)}</span>` : ""}</div>
          </div>`
        : "";

      sideLower.innerHTML = `<div class="snap-card">
        <div class="snap-head"><span class="snap-badge">${initials}</span><span class="snap-sym">${esc(s.ticker)}</span></div>
        <div class="snap-sub">${esc(exchLine)}</div>
        ${secLine ? `<div class="snap-sec">${esc(secLine)}</div>` : '<div class="snap-sec"></div>'}
        <div class="snap-price-row">
          <span class="snap-price">${fmtPrice(s.price)}</span>
          <span class="snap-cur">${esc(s.currency)}</span>
          ${chgStr ? `<span class="snap-chg ${cls}">${esc(chgStr)}</span>` : ""}
        </div>
        <div class="snap-status"><span class="snap-dot ${isOpen ? "open" : ""}"></span><span>${esc(statusText)}${timeStr ? ` · ${esc(timeStr)}` : ""}</span></div>
        ${extHtml}
        ${analystHtml}
        ${s.volume != null || s.avgVolume != null ? `<div class="snap-block">
          <div class="snap-labels"><span>Volume${s.relVol ? ` · Rel ${esc(s.relVol)}x` : ""}</span><span>${s.gap ? `Gap ${esc(s.gap)} · ` : ""}Avg. (30D)</span></div>
          <div class="snap-vals"><span>${fmtNum(s.volume)}</span><span>${fmtNum(s.avgVolume)}</span></div>
          <div class="snap-vol-bar"><div class="snap-vol-a" style="width:${volPct.toFixed(1)}%"></div><div class="snap-vol-b"></div></div>
        </div>` : ""}
        ${dayPct != null ? `<div class="snap-block">
          <div class="snap-vals"><span>${fmtPrice(s.dayLow)}</span><span style="font-size:11px;font-weight:400;color:var(--muted)">Day's range</span><span>${fmtPrice(s.dayHigh)}</span></div>
          <div class="snap-range-wrap"><div class="snap-range-track"><div class="snap-range-fill" style="left:0;width:${dayPct.toFixed(1)}%"></div></div><div class="snap-tri" style="left:${dayPct.toFixed(1)}%"></div></div>
        </div>` : ""}
        ${w52Pct != null ? `<div class="snap-block">
          <div class="snap-vals"><span>${fmtPrice(s.week52Low)}</span><span style="font-size:11px;font-weight:400;color:var(--muted)">52wk range</span><span>${fmtPrice(s.week52High)}</span></div>
          <div class="snap-range-wrap"><div class="snap-range-track"><div class="snap-range-fill" style="left:0;width:${w52Pct.toFixed(1)}%"></div></div><div class="snap-tri" style="left:${w52Pct.toFixed(1)}%"></div></div>
        </div>` : ""}
        ${keyStatsHtml}
        ${epsHtml}
        ${incHtml}
        ${perfHtml}
        ${techHtml}
        ${fvHtml}
      </div>`;
      const moreBtn = $("#snapMoreFin");
      if (moreBtn) moreBtn.onclick = () => showBottom("financials");
    } catch (e) {
      if (sideLowerTab !== "snapshot") return;
      if (quiet && sideLower.querySelector(".snap-card")) return;
      sideLower.innerHTML = `<div class="pad hint-text">${esc(e.message)}</div>`;
    }
  }
  setInterval(() => {
    if (sideLowerTab !== "snapshot") return;
    if (sideEl?.classList.contains("hidden")) return;
    renderSnapshot(true);
  }, 15000);

  // ---------- hooks for the app ----------
  P.showBottom = showBottom;
  P.openAlertDialog = openAlertDialog;
  P.onObjectsChange = () => {
    if (sideTab === "objects") renderObjects();
  };
  let lastSymbol = null;
  P.onActiveChange = () => {
    if (sideTab === "watchlist") drawRows();
    if (sideTab === "objects") renderObjects();
    const sym = app.active?.cfg.symbol;
    if (sym !== lastSymbol) {
      lastSymbol = sym;
      if (sideLowerTab === "news") renderNews(sideLower, app);
      if (sideLowerTab === "snapshot") renderSnapshot();
      if (!bottomEl.classList.contains("collapsed") && bottomTab === "seasonals") renderSeasonals(bottom, app);
      if (!bottomEl.classList.contains("collapsed") && bottomTab === "financials") renderFinancials(bottom, app);
    }
    if (bottomTab === "paper" && !bottomEl.classList.contains("collapsed"))
      renderPaper();
  };
  P.refreshLower = () => {
    lastSymbol = null;
    P.onActiveChange();
  };
  P.onAlertFired = () => {
    if (sideTab === "alerts") renderAlerts();
  };
  P.onAlertDelivery = () => {
    if (sideTab !== "alerts" || alertTab !== "log") return;
    // Keep the search field focused while delivery status updates arrive.
    const focused = document.activeElement?.id === "alSearchInput";
    const pos = focused ? document.activeElement.selectionStart : null;
    renderAlerts().then(() => {
      const input = $("#alSearchInput");
      if (focused && input) {
        input.focus();
        input.setSelectionRange(pos, pos);
      }
    });
  };
  P.onTheme = () => {
    renderBottom();
  };
  showSide("watchlist");
  showSideLower("snapshot");
  return P;
}
