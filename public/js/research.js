// News (side tab), Seasonals and Financials (bottom tabs) for the active chart's symbol.
import { api, esc, safeUrl, fmtPct, fmtPrice, ticker, exchange } from "./api.js";
import { seasonals } from "../lib/seasonals.js";

const LW = window.LightweightCharts;
const css = (n) =>
  getComputedStyle(document.documentElement).getPropertyValue(n).trim();
const ago = (t) => {
  if (!t) return "";
  const m = Math.round((Date.now() - t) / 60000);
  return m < 60
    ? `${m}m ago`
    : m < 1440
      ? `${Math.round(m / 60)}h ago`
      : new Date(t).toLocaleDateString();
};

// ---------- news ----------
export async function renderNews(el, app) {
  const sym = app.active?.cfg.symbol;
  el.innerHTML = `<div class="pad row-flex"><b>${esc(ticker(sym))}</b><span class="spacer"></span><button class="btn small" data-refresh>Refresh</button></div><div class="pad hint-text" data-note>Loading headlines…</div><div data-list></div>`;
  el.querySelector("[data-refresh]").onclick = () => renderNews(el, app);
  try {
    const r = await api.get(`/api/news?symbol=${encodeURIComponent(sym)}`);
    if (app.active?.cfg.symbol !== sym) return;
    el.querySelector("[data-note]").textContent = r.note;
    el.querySelector("[data-list]").innerHTML = r.items
      .map(
        (n) =>
          `<a class="card news" href="${esc(safeUrl(n.url))}" target="_blank" rel="noopener"><div class="news-title">${esc(n.title)}</div><div class="sub">${esc(n.source || "")}${n.time || n.ago ? ` · ${esc(n.ago || ago(n.time))}` : ""}</div>${n.summary ? `<div class="sub news-sum">${esc(n.summary)}</div>` : ""}</a>`,
      )
      .join("");
  } catch (e) {
    el.querySelector("[data-note]").textContent =
      `Headlines unavailable: ${e.message}`;
  }
}

// ---------- seasonals ----------
let seasChart = null;
const PALETTE = [
  "#2962ff",
  "#ff9800",
  "#e91e63",
  "#00bcd4",
  "#8bc34a",
  "#9c27b0",
  "#795548",
  "#607d8b",
  "#cddc39",
  "#3f51b5",
];
const MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
];

export async function renderSeasonals(el, app, opts = {}) {
  const sym = app.active?.cfg.symbol;
  const showYears = opts.years || 6;
  el.innerHTML = `<div class="seas"><div class="seas-left"><div class="row-flex pad" style="padding-bottom:4px"><b>${esc(ticker(sym))} by calendar year</b><label class="field" style="flex-direction:row;align-items:center;gap:6px">Years<select data-years>${[3, 6, 10, 20].map((n) => `<option ${n === showYears ? "selected" : ""}>${n}</option>`).join("")}</select></label><span class="hint-text" data-note>Loading daily history…</span></div><div class="seas-chart" data-chart></div><div class="seas-legend" data-legend></div></div><div class="seas-right" data-table></div></div>`;
  el.querySelector("[data-years]").onchange = (e) =>
    renderSeasonals(el, app, { years: Number(e.target.value) });
  let bars;
  try {
    bars = (await api.candles(sym, "1D", 8000)).candles;
  } catch (e) {
    el.querySelector("[data-note]").textContent = e.message;
    return;
  }
  if (app.active?.cfg.symbol !== sym || !el.isConnected) return;
  const s = seasonals(bars);
  el.querySelector("[data-note]").textContent =
    `${s.years.length} years of daily bars · average of ${s.completeYears} complete years`;
  seasChart?.remove();
  const box = el.querySelector("[data-chart]");
  const T0 = Date.UTC(2000, 0, 1) / 1000; // a leap year, so 29 February has a slot
  const md = (t) =>
    new Date(t * 1000).toLocaleDateString(undefined, {
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    });
  seasChart = LW.createChart(box, {
    autoSize: true,
    layout: {
      background: { type: "solid", color: css("--bg") },
      textColor: css("--text"),
      fontSize: 10,
    },
    grid: {
      vertLines: { color: css("--grid") },
      horzLines: { color: css("--grid") },
    },
    rightPriceScale: { borderColor: css("--border") },
    timeScale: {
      borderColor: css("--border"),
      tickMarkFormatter: (t) => md(t),
    },
    localization: {
      timeFormatter: (t) => md(t),
      priceFormatter: (p) => `${p >= 0 ? "+" : ""}${p.toFixed(1)}%`,
    },
  });
  const recent = s.years.slice(-showYears);
  const legend = [];
  recent.forEach((y, k) => {
    const current = y.year === new Date().getUTCFullYear();
    const color = current ? css("--text") : PALETTE[k % PALETTE.length];
    const line = seasChart.addSeries(LW.LineSeries, {
      color,
      lineWidth: current ? 3 : 1,
      priceLineVisible: false,
      lastValueVisible: false,
      crosshairMarkerVisible: false,
    });
    const seen = new Set();
    line.setData(
      y.points
        .filter((p) => !seen.has(p.doy) && seen.add(p.doy))
        .map((p) => ({ time: T0 + (p.doy - 1) * 86400, value: p.pct })),
    );
    legend.push(
      `<span><i style="background:${color}"></i>${y.year} <b class="${(y.total ?? 0) >= 0 ? "up" : "down"}">${fmtPct(y.total)}</b></span>`,
    );
  });
  if (s.average.length) {
    const avg = seasChart.addSeries(LW.LineSeries, {
      color: "#9598a1",
      lineWidth: 2,
      lineStyle: LW.LineStyle.Dashed,
      priceLineVisible: false,
      lastValueVisible: false,
    });
    avg.setData(
      s.average.map((p) => ({ time: T0 + (p.doy - 1) * 86400, value: p.pct })),
    );
    legend.push(
      `<span><i style="background:#9598a1"></i>Average of ${s.completeYears} years</span>`,
    );
  }
  seasChart.timeScale().fitContent();
  el.querySelector("[data-legend]").innerHTML = legend.join("");
  const cell = (v) => {
    if (v == null) return '<td class="muted">·</td>';
    const a = Math.min(1, Math.abs(v) / 15);
    const bg =
      v >= 0
        ? `rgba(8,153,129,${0.12 + a * 0.55})`
        : `rgba(242,54,69,${0.12 + a * 0.55})`;
    return `<td style="background:${bg}">${v >= 0 ? "+" : ""}${v.toFixed(1)}</td>`;
  };
  el.querySelector("[data-table]").innerHTML =
    `<table class="t seas-table"><thead><tr><th>Year</th>${MONTHS.map((m) => `<th>${m}</th>`).join("")}<th>Year</th></tr></thead><tbody>
    ${[...s.monthly]
      .reverse()
      .map(
        (r) =>
          `<tr><td class="l"><b>${r.year}</b></td>${r.months.map(cell).join("")}${cell(r.total)}</tr>`,
      )
      .join("")}
    <tr class="seas-sum"><td class="l">Average</td>${s.monthAvg.map((m) => cell(m?.avg ?? null)).join("")}<td></td></tr>
    <tr class="seas-sum"><td class="l">% of years up</td>${s.monthAvg.map((m) => `<td>${m ? `${Math.round(m.upPct)}%` : "·"}</td>`).join("")}<td></td></tr>
  </tbody></table><p class="hint-text pad">Monthly moves in %. Past seasonality doesn't make next year's move.</p>`;
}

// ---------- financials ----------
export async function renderFinancials(el, app, opts = {}) {
  const sym = app.active?.cfg.symbol;
  const freq = opts.freq || "annual",
    tab = opts.tab || "income";
  const crypto = ["BINANCE", "COINBASE", "KRAKEN", "BYBIT", "BLOFIN"].includes(exchange(sym));
  if (exchange(sym) !== "US" && !crypto) {
    el.innerHTML = `<div class="pad hint-text">Financials are for US-listed stocks and crypto. Open a stock (AAPL, NVDA, JPM…) for its income statement, balance sheet, cash flow and key stats, or a coin (BTCUSDT, SOLUSDT…) for its market cap, supply and all-time high.</div>`;
    return;
  }
  el.innerHTML = '<div class="pad hint-text">Loading financials…</div>';
  let f;
  try {
    f = await api.get(
      `/api/financials?symbol=${encodeURIComponent(sym)}&frequency=${freq}`,
    );
  } catch (e) {
    el.innerHTML = `<div class="pad hint-text">${esc(e.message)}</div>`;
    return;
  }
  if (app.active?.cfg.symbol !== sym || !el.isConnected) return;
  if (f.kind === "crypto") {
    el.innerHTML = `<div class="pad">
      <h4 style="margin-top:0">${esc(f.coin)} key stats</h4>
      <div class="fin-stats">${f.stats.map((x) => `<div><span class="muted">${esc(x.label)}</span><b>${esc(x.value)}</b></div>`).join("")}</div>
      <p class="hint-text">${esc(f.note)} Source: ${esc(f.source)}.</p>
    </div>`;
    return;
  }
  const tables = {
    income: ["Income statement", f.income],
    balance: ["Balance sheet", f.balance],
    cashflow: ["Cash flow", f.cashflow],
    ratios: ["Ratios", f.ratios],
  };
  const t = tables[tab][1];
  // revenue and net income bars, oldest first
  const toNum = (v) => {
    const str = String(v ?? "").trim(),
      n = parseFloat(str.replace(/[$,()]/g, ""));
    return Number.isFinite(n) ? (str.startsWith("(") ? -Math.abs(n) : n) : null;
  };
  const money = (v, d = 1) => {
    if (v == null || !Number.isFinite(v)) return "—";
    const a = Math.abs(v);
    const sign = v < 0 ? "-" : "";
    if (a >= 1e6) return `${sign}$${(a / 1e6).toFixed(d)}B`;
    if (a >= 1e3) return `${sign}$${(a / 1e3).toFixed(d === 2 ? 1 : 0)}M`;
    return `${sign}$${a.toFixed(0)}K`;
  };
  const fmtCell = (v) => {
    if (tab === "ratios" || v === "—") return esc(v);
    const n = toNum(v);
    return n == null ? esc(v) : esc(money(n, 2));
  };
  const findRow = (tbl, re) => tbl?.rows?.find((r) => re.test(r.label));
  const buildMiniChart = (title, tbl, specs) => {
    if (!tbl?.periods?.length) return "";
    const rows = specs.map(([re, label, color]) => ({ row: findRow(tbl, re), label, color })).filter((x) => x.row);
    if (!rows.length) return "";
    const periods = tbl.periods.map((p, k) => ({
      p: p.slice(0, 7),
      vals: rows.map((x) => toNum(x.row.values[k])),
    })).reverse();
    const max = Math.max(...periods.flatMap((x) => x.vals.map((v) => Math.abs(v || 0))), 1);
    const colsHtml = periods.map((x) => {
      const barsHtml = x.vals.map((v, idx) => {
        const h = Math.max(2, (Math.abs(v || 0) / max) * 100);
        const col = v != null && v < 0 ? "#ef5350" : rows[idx].color;
        return `<div class="fin-bar" style="height:${h}%;background:${col}" title="${esc(rows[idx].label)} ${money(v)}"></div>`;
      }).join("");
      const subVals = x.vals.slice(0, 2).map(money).join(" · ");
      return `<div class="fin-col"><div class="fin-stack">${barsHtml}</div><div class="sub">${esc(x.p)}</div><div class="sub">${subVals}</div></div>`;
    }).join("");
    const leg = rows.map((x) => `<span><i style="background:${x.color}"></i>${esc(x.label)}</span>`).join("");
    return `<div class="fin-chart-box"><div class="fin-chart-head"><b>${esc(title)}</b><div class="fin-leg">${leg}</div></div><div class="fin-bars">${colsHtml}</div></div>`;
  };

  const chartsHtml = [
    buildMiniChart("Revenue, Gross Profit & Net Income", f.income, [
      [/^total revenue/i, "Revenue", "#3b82f6"],
      [/^gross profit/i, "Gross Profit", "#06b6d4"],
      [/^net income/i, "Net Income", "#26a69a"],
    ]),
    buildMiniChart("Cash Flow & Free Cash Flow", f.cashflow, [
      [/^operating cash flow/i, "Operating CF", "#3b82f6"],
      [/^capital expenditures/i, "CapEx", "#ef5350"],
      [/^free cash flow/i, "Free CF", "#26a69a"],
    ]),
    buildMiniChart("Balance Sheet (Assets vs. Liabilities & Equity)", f.balance, [
      [/^total assets/i, "Assets", "#3b82f6"],
      [/^total liabilities/i, "Liabilities", "#f59e0b"],
      [/equity/i, "Equity", "#26a69a"],
    ]),
  ].filter(Boolean).join("");

  const ALIAS = {
    "P/E (Trailing)": "P/E Ratio",
    "P/E (Forward)": "Forward P/E",
    "Price / Sales": "P/S",
    "Price / Book": "P/B",
    "Return on Equity": "ROE",
    "Return on Assets": "ROA",
    "Debt / Equity": "Debt/Eq",
  };
  const allStats = new Map();
  for (const x of f.stats || []) {
    const k = ALIAS[x.label] || x.label;
    if (!allStats.has(k)) allStats.set(k, x.value);
  }
  for (const r of f.ratios?.rows || []) {
    const k = ALIAS[r.label] || r.label;
    if (!allStats.has(k) && r.values?.[0]) allStats.set(k, r.values[0]);
  }

  const groups = [
    ["Valuation", "fin-grp-val", ["Market Cap", "P/E Ratio", "Forward P/E", "PEG", "P/S", "P/B", "Target Price"]],
    ["Profitability", "fin-grp-prof", ["Gross Margin", "Operating Margin", "Profit Margin", "ROE", "ROA", "ROIC"]],
    ["Growth & Ownership", "fin-grp-grow", ["Revenue (TTM)", "EPS (TTM)", "EPS Q/Q", "Sales Q/Q", "EPS Next Y", "Insider Own", "Inst Own", "Short Float"]],
    ["Risk & Technicals", "fin-grp-risk", ["Beta", "Debt/Eq", "Current Ratio", "52W High", "52W Low", "Dividend Yield", "ATR (14)", "RSI (14)"]],
  ];
  const valClass = (label, val) => {
    const s = String(val || "").trim();
    if (label === "Target Price") return "accent";
    if (s.startsWith("-")) return "down";
    if (["Gross Margin", "Operating Margin", "Profit Margin", "ROE", "ROA", "ROIC", "EPS Q/Q", "Sales Q/Q", "EPS Next Y"].includes(label) && parseFloat(s) > 0) return "up";
    if (label === "PEG" && parseFloat(s) > 0 && parseFloat(s) < 1) return "up";
    return "";
  };
  const used = new Set();
  const groupHtml = groups.map(([title, cls, keys]) => {
    const items = [];
    for (const k of keys) {
      if (allStats.has(k) && !used.has(k)) {
        used.add(k);
        items.push([k, allStats.get(k)]);
      }
    }
    if (!items.length) return "";
    return `<div class="fin-grp ${cls}"><div class="fin-grp-title">${esc(title)}</div><div class="fin-stats">${items.map(([l, v]) => `<div><span class="muted">${esc(l)}</span><b class="${valClass(l, v)}">${esc(v)}</b></div>`).join("")}</div></div>`;
  }).filter(Boolean).join("");

  const rest = [...allStats.entries()].filter(([k]) => !used.has(k) && k !== "Sector" && k !== "Industry");
  const companyMeta = [allStats.get("Sector"), allStats.get("Industry")].filter(Boolean).join(" • ");

  el.innerHTML = `<div class="tester"><div class="left">
      <h4 style="margin-top:0;margin-bottom:4px">${esc(ticker(sym))} fundamentals</h4>
      ${companyMeta ? `<p class="hint-text" style="margin:0 0 8px">${esc(companyMeta)}</p>` : ""}
      ${f.nextEarnings ? `<div class="fin-earn-pill">Next earnings: <b>${esc(f.nextEarnings)}</b></div>` : ""}
      ${groupHtml || `<div class="fin-stats">${f.stats.map((x) => `<div><span class="muted">${esc(x.label)}</span><b>${esc(x.value)}</b></div>`).join("")}</div>`}
      ${rest.length ? `<div class="fin-grp"><div class="fin-grp-title">Other</div><div class="fin-stats">${rest.map(([l, v]) => `<div><span class="muted">${esc(l)}</span><b>${esc(v)}</b></div>`).join("")}</div></div>` : ""}
    </div><div class="right">
      ${chartsHtml ? `<div class="fin-charts-grid">${chartsHtml}</div>` : ""}
      <div class="row-flex">${Object.entries(tables)
        .map(
          ([k, [label, tb]]) =>
            `<button class="btn small ${k === tab ? "primary" : ""}" data-tab="${k}" ${tb ? "" : "disabled"}>${label}</button>`,
        )
        .join(
          "",
        )}<span class="spacer"></span><select class="in" data-freq><option value="annual">Annual</option><option value="quarterly">Quarterly</option></select></div>
      ${t ? `<table class="t"><thead><tr><th class="l"></th>${t.periods.map((p) => `<th>${esc(p)}</th>`).join("")}</tr></thead><tbody>${t.rows.map((r) => `<tr><td class="l">${esc(r.label)}</td>${r.values.map((v) => `<td>${fmtCell(v)}</td>`).join("")}</tr>`).join("")}</tbody></table>` : '<p class="hint-text">Not available for this company.</p>'}
      <p class="hint-text">${esc(f.note)} Source: ${esc(f.source || "Nasdaq")}.</p>
    </div></div>`;
  el.querySelector("[data-freq]").value = freq;
  el.querySelector("[data-freq]").onchange = (e) =>
    renderFinancials(el, app, { freq: e.target.value, tab });
  el.querySelectorAll("[data-tab]").forEach(
    (b) =>
      (b.onclick = () =>
        renderFinancials(el, app, { freq, tab: b.dataset.tab })),
  );
}
