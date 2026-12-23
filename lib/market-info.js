// Earnings and dividend calendars, news, financial statements and key stats. Nasdaq's public API
// for US stocks; CoinGecko's public API for coin stats; Cointelegraph's and Decrypt's RSS feeds
// for crypto headlines.
import { getJson, cached, NQ, resolve, kindOf } from "./providers.js";
import { hasFinviz, finvizQuote, finvizNews, finvizEarnings } from "./feeds.js";
import { read as readStore } from "./store.js";

const FV_FIELDS = [
  ["PEG", "PEG"],
  ["P/S", "P/S"],
  ["P/B", "P/B"],
  ["Analyst Recom", "Analyst Recom"],
  ["Target Price", "Target Price"],
  ["Beta", "Beta"],
  ["Short Float", "Short Float"],
  ["Insider Ownership", "Insider Own"],
  ["Institutional Ownership", "Inst Own"],
  ["Return on Equity", "ROE"],
  ["Return on Assets", "ROA"],
  ["Return on Invested Capital", "ROIC"],
  ["Total Debt/Equity", "Debt/Eq"],
  ["EPS Growth Quarter Over Quarter", "EPS Q/Q"],
  ["Sales Growth Quarter Over Quarter", "Sales Q/Q"],
  ["EPS Growth Next Year", "EPS Next Y"],
  ["Average True Range", "ATR (14)"],
  ["Relative Strength Index (14)", "RSI (14)"],
];
function extractFinvizStats(fv) {
  if (!fv) return [];
  return FV_FIELDS
    .map(([k, label]) => ({ label, value: fv[k] }))
    .filter((x) => x.value && x.value !== "-");
}

const OFFLINE = process.env.QT_OFFLINE === "1";
const num = (s) => {
  const v = parseFloat(String(s ?? "").replace(/[$,%\s]/g, ""));
  return Number.isFinite(v) ? v : null;
};
const ymd = (d) => d.toISOString().slice(0, 10);

// The next n weekdays starting today (UTC).
function weekdays(n) {
  const out = [];
  const d = new Date();
  while (out.length < n) {
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6) out.push(ymd(d));
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out;
}

export async function earnings(days = 5) {
  if (OFFLINE) return [];
  if (hasFinviz()) {
    try {
      const fvRows = await cached("fv:earnings:upcoming", 30 * 60e3, () => finvizEarnings());
      if (fvRows?.length) {
        const today = ymd(new Date());
        const seen = new Set();
        return fvRows
          .map((r) => {
            const rawDt = r["Earnings Date"] || "";
            const m = rawDt.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+.*?(AM|PM))?/i);
            const date = m ? `${m[3]}-${m[1].padStart(2, "0")}-${m[2].padStart(2, "0")}` : "";
            const when = m?.[4]?.toUpperCase() === "PM" ? "AMC" : m?.[4]?.toUpperCase() === "AM" ? "BMO" : "";
            const capM = num(r["Market Cap"]);
            return {
              date,
              symbol: `US:${r.Ticker}`,
              ticker: r.Ticker,
              name: r.Company || r.Ticker,
              when,
              epsForecast: "",
              lastYearEps: "",
              marketCap: capM ? capM * 1e6 : null,
            };
          })
          .filter((x) => {
            const key = `${x.ticker}:${x.date}`;
            return x.ticker && x.date >= today && !seen.has(key) && seen.add(key);
          });
      }
    } catch { /* fall back to Nasdaq */ }
  }
  const dates = weekdays(Math.min(10, Math.max(1, days)));
  const perDay = await Promise.all(
    dates.map((date) =>
      cached(`earnings:${date}`, 30 * 60e3, async () => {
        const j = await getJson(
          `https://api.nasdaq.com/api/calendar/earnings?date=${date}`,
          NQ,
        );
        return (j?.data?.rows || []).map((r) => ({
          date,
          symbol: `US:${r.symbol}`,
          ticker: r.symbol,
          name: r.name,
          when:
            r.time === "time-pre-market"
              ? "Before the open"
              : r.time === "time-after-hours"
                ? "After the close"
                : "Time not given",
          marketCap: num(r.marketCap),
          epsForecast: r.epsForecast || "",
          quarter: r.fiscalQuarterEnding || "",
          lastYearEps: r.lastYearEPS || "",
        }));
      }).catch(() => []),
    ),
  );
  return perDay.flat();
}

export async function dividends(days = 5) {
  if (OFFLINE) return [];
  const dates = weekdays(Math.min(10, Math.max(1, days)));
  const perDay = await Promise.all(
    dates.map((date) =>
      cached(`dividends:${date}`, 30 * 60e3, async () => {
        const j = await getJson(
          `https://api.nasdaq.com/api/calendar/dividends?date=${date}`,
          NQ,
        );
        return (j?.data?.calendar?.rows || []).map((r) => ({
          date,
          symbol: `US:${r.symbol}`,
          ticker: r.symbol,
          name: r.companyName,
          exDate: r.dividend_Ex_Date,
          payDate: r.payment_Date,
          recordDate: r.record_Date,
          amount: r.dividend_Rate,
          annual: r.indicated_Annual_Dividend,
        }));
      }).catch(() => []),
    ),
  );
  return perDay.flat();
}

// ---------- news ----------
const COIN_NAMES = {
  BTC: ["bitcoin", "btc"],
  ETH: ["ethereum", "ether", "eth"],
  SOL: ["solana", "sol"],
  XRP: ["xrp", "ripple"],
  BNB: ["bnb", "binance coin"],
  DOGE: ["dogecoin", "doge"],
  ADA: ["cardano", "ada"],
  AVAX: ["avalanche", "avax"],
  LINK: ["chainlink", "link"],
  DOT: ["polkadot"],
  LTC: ["litecoin", "ltc"],
  TRX: ["tron", "trx"],
  TON: ["toncoin", "ton"],
  SHIB: ["shiba inu", "shib"],
  PEPE: ["pepe"],
  SUI: ["sui"],
  NEAR: ["near protocol", "near"],
  ZEC: ["zcash", "zec"],
};
const decode = (s) =>
  s
    .replace(/<!\[CDATA\[|\]\]>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/<[^>]+>/g, "")
    .trim();

export function parseRss(xml, source) {
  const items = [];
  for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
    const block = m[1];
    const pick = (tag) =>
      decode(
        (new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`).exec(block) ||
          [])[1] || "",
      );
    const title = pick("title");
    if (!title) continue;
    items.push({
      title,
      url: pick("link"),
      source,
      time: Date.parse(pick("pubDate")) || null,
      summary: pick("description").slice(0, 280),
    });
  }
  return items;
}

async function cryptoNews() {
  return cached("news:crypto", 10 * 60e3, async () => {
    const feeds = [
      ["https://cointelegraph.com/rss", "Cointelegraph"],
      ["https://decrypt.co/feed", "Decrypt"],
    ];
    const lists = await Promise.all(
      feeds.map(async ([url, name]) => {
        try {
          const res = await fetch(url, {
            headers: { "User-Agent": "Mozilla/5.0 QuantTerminal" },
            signal: AbortSignal.timeout(10000),
          });
          return res.ok ? parseRss(await res.text(), name) : [];
        } catch {
          return [];
        }
      }),
    );
    return lists.flat().sort((a, b) => (b.time || 0) - (a.time || 0));
  });
}

export async function news(symbol) {
  if (OFFLINE) return { items: [], note: "" };
  const sym = await resolve(symbol);
  if (["BINANCE", "COINBASE", "KRAKEN", "BYBIT", "BLOFIN"].includes(sym.exchange)) {
    const base =
      sym.ticker
        .replace(/-|\.P$/g, "")
        .replace(/(USDT|USDC|FDUSD|USD|BTC|ETH|EUR)$/, "")
        .replace(/^XBT$/, "BTC") || "BTC";
    const all = await cryptoNews();
    const words = COIN_NAMES[base] || [base.toLowerCase()];
    const re = new RegExp(
      `\\b(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\b`,
      "i",
    );
    const hits = all.filter((n) => re.test(`${n.title} ${n.summary}`));
    return hits.length >= 3
      ? { items: hits.slice(0, 30), note: `Headlines mentioning ${base}` }
      : {
          items: all.slice(0, 30),
          note: `Few headlines mention ${base} right now, so these are the latest crypto headlines`,
        };
  }
  if (sym.exchange === "US") {
    const items = await cached(`news:${sym.ticker}:${hasFinviz() ? "fv" : "pub"}`, 10 * 60e3, async () => {
      if (hasFinviz()) {
        try {
          const fv = await finvizNews(sym.ticker);
          if (fv?.length) {
            return fv.slice(0, 30).map((r) => ({
              title: r.Title,
              url: r.Url,
              source: r.Source || "Finviz",
              time: Date.parse(r.Date) || null,
              ago: "",
              summary: r.Category || "",
            }));
          }
        } catch { /* fall back to Nasdaq / Yahoo */ }
      }
      for (const cls of ["stocks", "etf", "index"]) {
        const j = await getJson(
          `https://api.nasdaq.com/api/news/topic/articlebysymbol?q=${encodeURIComponent(`${sym.ticker.toLowerCase()}|${cls}`)}&offset=0&limit=30&fallback=true`,
          NQ,
        ).catch(() => null);
        const rows = j?.data?.rows || [];
        if (rows.length)
          return rows.map((r) => ({
            title: r.title,
            url: r.url?.startsWith("http")
              ? r.url
              : `https://www.nasdaq.com${r.url}`,
            source: r.publisher,
            time: Date.parse(r.created) || null,
            ago: r.ago,
            summary: r.description || "",
          }));
      }
      try {
        const res = await fetch(
          `https://feeds.finance.yahoo.com/rss/2.0/headline?s=${encodeURIComponent(sym.ticker)}&region=US&lang=en-US`,
          {
            headers: { "User-Agent": "Mozilla/5.0 QuantTerminal" },
            signal: AbortSignal.timeout(10000),
          },
        );
        if (res.ok) return parseRss(await res.text(), "Yahoo Finance");
      } catch { /* fall through */ }
      return [];
    });
    return {
      items,
      note: items.length
        ? `Headlines for ${sym.ticker}`
        : `No headlines found for ${sym.ticker}`,
    };
  }
  return {
    items: [],
    note: "Headlines are available for crypto and US stocks.",
  };
}

// ---------- fundamentals ----------
function table(t) {
  if (!t?.headers || !t?.rows) return null;
  const keys = Object.keys(t.headers).filter((k) => k !== "value1");
  return {
    periods: keys.map((k) => t.headers[k]),
    rows: t.rows.map((r) => ({
      label: r.value1,
      values: keys.map((k) => r[k] ?? ""),
    })),
  };
}

// The coin behind a crypto pair: SOLUSDT, SOL-USD, SOLUSD, SOLUSDT.P -> SOL.
export const coinOf = (ticker) =>
  String(ticker)
    .toUpperCase()
    .replace(/\.P$/, "")
    .replace(/[-/]/g, "")
    .replace(/^(.+?)(USDT|USDC|FDUSD|BUSD|TUSD|USD|EUR|GBP|BTC|ETH)$/, "$1") || null;

const big = (v) =>
  v == null
    ? null
    : v >= 1e12
      ? `$${(v / 1e12).toFixed(2)}T`
      : v >= 1e9
        ? `$${(v / 1e9).toFixed(2)}B`
        : v >= 1e6
          ? `$${(v / 1e6).toFixed(2)}M`
          : `$${Math.round(v).toLocaleString("en-US")}`;
const count = (v) =>
  v == null ? null : Math.round(v).toLocaleString("en-US");
const usd = (v) =>
  v == null
    ? null
    : `$${v.toLocaleString("en-US", { maximumSignificantDigits: 6 })}`;

// Coin stats in place of company statements: market cap, supply, volume, all-time high.
async function coinFinancials(sym, frequency) {
  const coin = coinOf(sym.ticker);
  return cached(`fin:coin:${coin}`, 10 * 60e3, async () => {
    const rows = await getJson(
      `https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&symbols=${encodeURIComponent(coin.toLowerCase())}`,
    );
    const c = (Array.isArray(rows) ? rows : []).sort(
      (a, b) => (b.market_cap || 0) - (a.market_cap || 0),
    )[0];
    if (!c)
      throw Object.assign(new Error(`CoinGecko has no stats for ${coin}.`), {
        status: 404,
      });
    const pct = (v) => (v == null ? null : `${v.toFixed(1)}%`);
    const day = (d) => (d ? String(d).slice(0, 10) : "");
    const stats = [
      ["Name", c.name],
      ["Market cap rank", c.market_cap_rank && `#${c.market_cap_rank}`],
      ["Market cap", big(c.market_cap)],
      ["Fully diluted value", big(c.fully_diluted_valuation)],
      ["24h volume", big(c.total_volume)],
      ["Price", usd(c.current_price)],
      ["24h change", pct(c.price_change_percentage_24h)],
      ["Circulating supply", count(c.circulating_supply)],
      ["Total supply", count(c.total_supply)],
      ["Max supply", c.max_supply ? count(c.max_supply) : "No cap"],
      ["All-time high", c.ath && `${usd(c.ath)} (${day(c.ath_date)})`],
      ["From all-time high", pct(c.ath_change_percentage)],
      ["All-time low", c.atl && `${usd(c.atl)} (${day(c.atl_date)})`],
    ]
      .filter(([, v]) => v)
      .map(([label, value]) => ({ label, value }));
    return {
      symbol: sym.id,
      frequency,
      kind: "crypto",
      coin,
      stats,
      nextEarnings: "",
      income: null,
      balance: null,
      cashflow: null,
      ratios: null,
      note: "Coins don't file income statements or balance sheets, so these are the coin's market stats in US dollars.",
      source: "CoinGecko",
    };
  });
}

let yahooAuth = { at: 0, cookie: "", crumb: "" };
async function getYahooAuth() {
  if (yahooAuth.crumb && Date.now() - yahooAuth.at < 30 * 60e3) return yahooAuth;
  const r1 = await fetch("https://fc.yahoo.com", {
    headers: { "User-Agent": "Mozilla/5.0" },
    signal: AbortSignal.timeout(8000),
  });
  const cookie = (r1.headers.get("set-cookie") || "").split(";")[0];
  if (!cookie) throw new Error("No Yahoo cookie");
  const r2 = await fetch("https://query1.finance.yahoo.com/v1/test/getcrumb", {
    headers: { "User-Agent": "Mozilla/5.0", Cookie: cookie },
    signal: AbortSignal.timeout(8000),
  });
  if (!r2.ok) throw new Error(`Yahoo crumb HTTP ${r2.status}`);
  const crumb = (await r2.text()).trim();
  if (!crumb) throw new Error("Empty Yahoo crumb");
  yahooAuth = { at: Date.now(), cookie, crumb };
  return yahooAuth;
}

function yahooTable(stmts, fields) {
  if (!Array.isArray(stmts) || !stmts.length) return null;
  const periods = stmts.map((s) => s.endDate?.fmt || "");
  const fmtK = (v) => {
    const raw = v?.raw;
    if (raw == null || !Number.isFinite(raw)) return "—";
    const k = Math.round(raw / 1000);
    return k < 0 ? `(${Math.abs(k).toLocaleString()})` : k.toLocaleString();
  };
  const rows = fields
    .map(([key, label]) => ({ label, values: stmts.map((s) => fmtK(s[key])) }))
    .filter((r) => r.values.some((v) => v !== "—"));
  return rows.length ? { periods, rows } : null;
}

async function yahooTimeseriesTable(symTicker, prefix, fields) {
  const types = fields.map(([k]) => `${prefix}${k}`).join(",");
  const url = `https://query1.finance.yahoo.com/ws/fundamentals-timeseries/v1/finance/timeseries/${encodeURIComponent(symTicker)}?type=${types}&period1=1550000000&period2=2000000000`;
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0" },
    signal: AbortSignal.timeout(10000),
  }).catch(() => null);
  if (!res?.ok) return null;
  const j = await res.json().catch(() => null);
  const results = j?.timeseries?.result || [];
  const byType = new Map();
  const dateSet = new Set();
  for (const r of results) {
    const typeName = r.meta?.type?.[0];
    const items = r[typeName];
    if (!typeName || !Array.isArray(items)) continue;
    const map = new Map();
    for (const item of items) {
      if (item?.asOfDate && item.reportedValue?.raw != null) {
        dateSet.add(item.asOfDate);
        map.set(item.asOfDate, item.reportedValue.raw);
      }
    }
    byType.set(typeName, map);
  }
  const periods = [...dateSet].sort().reverse().slice(0, 4);
  if (!periods.length) return null;
  const fmtK = (raw) => {
    if (raw == null || !Number.isFinite(raw)) return "—";
    const k = Math.round(raw / 1000);
    return k < 0 ? `(${Math.abs(k).toLocaleString()})` : k.toLocaleString();
  };
  const rows = fields
    .map(([k, label]) => {
      const m = byType.get(`${prefix}${k}`);
      return { label, values: periods.map((d) => fmtK(m?.get(d))) };
    })
    .filter((r) => r.values.some((v) => v !== "—"));
  return rows.length ? { periods, rows } : null;
}

async function yahooFinancials(symTicker, frequency) {
  const { cookie, crumb } = await getYahooAuth();
  const q = frequency === "quarterly";
  const prefix = q ? "quarterly" : "annual";
  const mods = [
    "price",
    "summaryDetail",
    "financialData",
    "defaultKeyStatistics",
    "assetProfile",
    "calendarEvents",
  ].join(",");
  const url = `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(symTicker)}?modules=${mods}&crumb=${encodeURIComponent(crumb)}`;
  const [res, income, balance, cashflow] = await Promise.all([
    fetch(url, {
      headers: { "User-Agent": "Mozilla/5.0", Cookie: cookie },
      signal: AbortSignal.timeout(10000),
    }),
    yahooTimeseriesTable(symTicker, prefix, [
      ["TotalRevenue", "Total Revenue"],
      ["CostOfRevenue", "Cost of Revenue"],
      ["GrossProfit", "Gross Profit"],
      ["OperatingIncome", "Operating Income"],
      ["NetIncome", "Net Income"],
      ["EBITDA", "EBITDA"],
    ]),
    yahooTimeseriesTable(symTicker, prefix, [
      ["TotalAssets", "Total Assets"],
      ["CurrentAssets", "Current Assets"],
      ["CashAndCashEquivalents", "Cash & Equivalents"],
      ["TotalLiabilitiesNetMinorityInterest", "Total Liabilities"],
      ["CurrentLiabilities", "Current Liabilities"],
      ["TotalDebt", "Total Debt"],
      ["StockholdersEquity", "Stockholders' Equity"],
    ]),
    yahooTimeseriesTable(symTicker, prefix, [
      ["OperatingCashFlow", "Operating Cash Flow"],
      ["CapitalExpenditure", "Capital Expenditures"],
      ["FreeCashFlow", "Free Cash Flow"],
      ["InvestingCashFlow", "Investing Cash Flow"],
      ["FinancingCashFlow", "Financing Cash Flow"],
    ]),
  ]);
  if (!res.ok) return null;
  const j = await res.json();
  const r = j?.quoteSummary?.result?.[0];
  if (!r) return null;
  const p = r.price || {}, sd = r.summaryDetail || {}, fd = r.financialData || {}, ks = r.defaultKeyStatistics || {}, ap = r.assetProfile || {};
  const stats = [
    ["Market Cap", p.marketCap?.fmt],
    ["Sector", ap.sector],
    ["Industry", ap.industry],
    ["P/E Ratio", sd.trailingPE?.fmt],
    ["Forward P/E", sd.forwardPE?.fmt],
    ["EPS (TTM)", ks.trailingEps?.fmt],
    ["Revenue (TTM)", fd.totalRevenue?.fmt],
    ["Profit Margin", fd.profitMargins?.fmt],
    ["52W High", sd.fiftyTwoWeekHigh?.fmt],
    ["52W Low", sd.fiftyTwoWeekLow?.fmt],
    ["Dividend Yield", sd.dividendYield?.fmt],
  ]
    .filter(([, value]) => value && value !== "N/A")
    .map(([label, value]) => ({ label, value }));
  const ratioRows = [
    ["P/E (Trailing)", sd.trailingPE?.fmt],
    ["P/E (Forward)", sd.forwardPE?.fmt],
    ["Price / Book", ks.priceToBook?.fmt],
    ["Price / Sales", sd.priceToSalesTrailing12Months?.fmt],
    ["Gross Margin", fd.grossMargins?.fmt],
    ["Operating Margin", fd.operatingMargins?.fmt],
    ["Profit Margin", fd.profitMargins?.fmt],
    ["Return on Equity", fd.returnOnEquity?.fmt],
    ["Return on Assets", fd.returnOnAssets?.fmt],
    ["Current Ratio", fd.currentRatio?.fmt],
    ["Debt / Equity", fd.debtToEquity?.fmt],
  ]
    .filter(([, v]) => v && v !== "N/A")
    .map(([label, v]) => ({ label, values: [v] }));
  const ratios = ratioRows.length ? { periods: ["Current"], rows: ratioRows } : null;
  const nextEarnings = r.calendarEvents?.earnings?.earningsDate?.[0]?.fmt || "";
  return {
    symbol: `US:${symTicker}`,
    frequency,
    stats,
    nextEarnings,
    income,
    balance,
    cashflow,
    ratios,
    note: "Statement figures are in thousands of US dollars, from Yahoo Finance.",
    source: "Yahoo Finance",
  };
}

export async function snapshot(symbol) {
  if (OFFLINE) return null;
  const sym = await resolve(symbol);
  const yfSym = sym.ticker;
  const useAdj = !!readStore("state", {})?.settings?.adjPerf;
  return cached(`snap:${sym.id}:${hasFinviz() ? "fv" : "pub"}:${useAdj ? "adj" : "raw"}`, 15e3, async () => {
    const { cookie, crumb } = await getYahooAuth();
    const url = `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(yfSym)}?modules=price,summaryDetail,assetProfile,incomeStatementHistoryQuarterly,earnings,calendarEvents&crumb=${encodeURIComponent(crumb)}`;
    const chartUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(yfSym)}?range=2y&interval=1d`;
    const [res, chartRes, fv] = await Promise.all([
      fetch(url, {
        headers: { "User-Agent": "Mozilla/5.0", Cookie: cookie },
        signal: AbortSignal.timeout(10000),
      }),
      fetch(chartUrl, {
        headers: { "User-Agent": "Mozilla/5.0" },
        signal: AbortSignal.timeout(10000),
      }).catch(() => null),
      hasFinviz() && sym.exchange === "US" ? finvizQuote(yfSym).catch(() => null) : Promise.resolve(null),
    ]);
    if (!res.ok) throw new Error(`Snapshot unavailable (HTTP ${res.status})`);
    const j = await res.json();
    const r = j?.quoteSummary?.result?.[0];
    if (!r) throw new Error(`No snapshot data for ${sym.ticker}`);
    const p = r.price || {}, sd = r.summaryDetail || {}, ap = r.assetProfile || {};
    const curPrice = p.regularMarketPrice?.raw ?? null;

    const stmts = (r.incomeStatementHistoryQuarterly?.incomeStatementHistory || []).slice(0, 4).reverse();
    const incomeChart = stmts.map((s) => {
      const dt = s.endDate?.fmt || "";
      const [yr, mo] = dt.split("-");
      const qtr = mo ? `Q${Math.ceil(Number(mo) / 3)} '${String(yr).slice(2)}` : dt;
      const rev = s.totalRevenue?.raw ?? null;
      const ni = s.netIncome?.raw ?? null;
      const margin = rev > 0 && ni != null ? (ni / rev) * 100 : null;
      return { label: qtr, rev, ni, margin };
    });

    const perf = [];
    const fvPerf = !useAdj && fv && fv["Performance (Week)"] && fv["Performance (Week)"] !== "-"
      ? [
          ["1W", num(fv["Performance (Week)"])],
          ["1M", num(fv["Performance (Month)"])],
          ["3M", num(fv["Performance (Quarter)"])],
          ["6M", num(fv["Performance (Half Year)"])],
          ["YTD", num(fv["Performance (YTD)"])],
          ["1Y", num(fv["Performance (Year)"])],
        ]
      : null;
    if (fvPerf) {
      for (const [label, pct] of fvPerf) perf.push({ label, pct });
    } else if (chartRes?.ok) {
      const cj = await chartRes.json().catch(() => null);
      const cr = cj?.chart?.result?.[0];
      const ts = cr?.timestamp || [];
      const rawCls = cr?.indicators?.quote?.[0]?.close || [];
      const adjCls = cr?.indicators?.adjclose?.[0]?.adjclose || [];
      const cls = useAdj && adjCls.length ? adjCls : rawCls;
      const pts = ts.map((t, i) => ({ t: t * 1000, c: cls[i] })).filter((x) => Number.isFinite(x.c));
      const latest = useAdj && adjCls.length ? pts.at(-1)?.c : (curPrice ?? pts.at(-1)?.c);
      const lastTs = pts.at(-1)?.t || Date.now();
      if (pts.length && Number.isFinite(latest)) {
        const pctBars = (n) => {
          const base = pts[Math.max(0, pts.length - 1 - n)];
          return base?.c ? ((latest - base.c) / base.c) * 100 : null;
        };
        const yrStart = Date.UTC(new Date(lastTs).getUTCFullYear(), 0, 1);
        const ytdBase = [...pts].reverse().find((x) => x.t < yrStart) || pts[0];
        perf.push(
          { label: "1W", pct: pctBars(5) },
          { label: "1M", pct: pctBars(21) },
          { label: "3M", pct: pctBars(63) },
          { label: "6M", pct: pctBars(126) },
          { label: "YTD", pct: ytdBase?.c ? ((latest - ytdBase.c) / ytdBase.c) * 100 : null },
          { label: "1Y", pct: pctBars(252) },
        );
      }
    }

    const recomNum = fv ? parseFloat(fv["Analyst Recom"]) : NaN;
    const tgtNum = fv ? parseFloat(fv["Target Price"]) : NaN;
    const analyst = fv && (Number.isFinite(recomNum) || Number.isFinite(tgtNum))
      ? {
          recom: Number.isFinite(recomNum) ? recomNum.toFixed(2) : "",
          label: !Number.isFinite(recomNum) ? "" : recomNum <= 1.5 ? "Strong Buy" : recomNum <= 2.5 ? "Buy" : recomNum <= 3.5 ? "Hold" : "Sell",
          target: Number.isFinite(tgtNum) ? tgtNum : null,
          upsidePct: Number.isFinite(tgtNum) && curPrice > 0 ? ((tgtNum - curPrice) / curPrice) * 100 : null,
        }
      : null;
    const technicals = fv
      ? [
          ["SMA 20", fv["20-Day Simple Moving Average"]],
          ["SMA 50", fv["50-Day Simple Moving Average"]],
          ["SMA 200", fv["200-Day Simple Moving Average"]],
          ["52W High", fv["52-Week High"]],
          ["52W Low", fv["52-Week Low"]],
          ["Vol (W / M)", fv["Volatility (Week)"] && fv["Volatility (Month)"] ? `${fv["Volatility (Week)"]} / ${fv["Volatility (Month)"]}` : ""],
        ]
          .filter(([, value]) => value && value !== "-")
          .map(([label, value]) => ({ label, value }))
      : [];

    const ec = r.earnings?.earningsChart || {};
    const fmtQ = (s) => {
      const m = String(s || "").match(/^([1-4])Q(\d{4})$/);
      return m ? `Q${m[1]} '${m[2].slice(2)}` : s;
    };
    const epsChart = (ec.quarterly || []).map((q) => ({
      label: fmtQ(q.date),
      actual: q.actual?.raw ?? null,
      estimate: q.estimate?.raw ?? null,
    }));
    if (ec.currentQuarterEstimate?.raw != null && ec.currentCalendarQuarter) {
      epsChart.push({
        label: fmtQ(ec.currentCalendarQuarter),
        actual: null,
        estimate: ec.currentQuarterEstimate.raw,
      });
    }
    const earnRaw = r.calendarEvents?.earnings?.earningsDate?.[0]?.raw ?? ec.earningsDate?.[0]?.raw ?? null;
    const nextEarningsDays = earnRaw && earnRaw * 1000 > Date.now() - 86400e3
      ? Math.max(0, Math.round((earnRaw * 1000 - Date.now()) / 86400e3))
      : null;
    const keyStats = {
      nextEarningsDays,
      nextEarningsDate: r.calendarEvents?.earnings?.earningsDate?.[0]?.fmt || ec.earningsDate?.[0]?.fmt || "",
      marketCap: p.marketCap?.fmt || "",
      divYield: sd.dividendYield?.fmt || (fv?.["Dividend Yield"] && fv["Dividend Yield"] !== "-" ? fv["Dividend Yield"] : ""),
      pe: sd.trailingPE?.fmt || (fv?.["P/E"] && fv["P/E"] !== "-" ? fv["P/E"] : ""),
    };

    const prePrice = p.preMarketPrice?.raw ?? null;
    const postPrice = p.postMarketPrice?.raw ?? null;
    const preObj = prePrice != null ? {
      session: "pre",
      label: "Pre-market",
      price: prePrice,
      change: p.preMarketChange?.raw ?? null,
      changePct: p.preMarketChangePercent?.raw != null ? p.preMarketChangePercent.raw * 100 : null,
      time: p.preMarketTime ? p.preMarketTime * 1000 : null,
    } : null;
    const postObj = postPrice != null ? {
      session: "post",
      label: "Post-market",
      price: postPrice,
      change: p.postMarketChange?.raw ?? null,
      changePct: p.postMarketChangePercent?.raw != null ? p.postMarketChangePercent.raw * 100 : null,
      time: p.postMarketTime ? p.postMarketTime * 1000 : null,
    } : null;
    let extended = null;
    if (p.marketState !== "REGULAR") {
      if ((p.marketState === "PRE" || p.marketState === "PREPRE") && preObj) extended = preObj;
      else if ((p.marketState === "POST" || p.marketState === "POSTPOST") && postObj) extended = postObj;
      else if (preObj && postObj) extended = (postObj.time || 0) >= (preObj.time || 0) ? postObj : preObj;
      else extended = preObj || postObj;
    }

    return {
      symbol: sym.id,
      ticker: sym.ticker,
      name: p.longName || p.shortName || sym.ticker,
      exchange: p.exchangeName || sym.exchange || "",
      sector: ap.sector || fv?.Sector || "",
      industry: ap.industry || fv?.Industry || "",
      currency: p.currency || "USD",
      price: curPrice,
      change: p.regularMarketChange?.raw ?? null,
      changePct: p.regularMarketChangePercent?.raw != null ? p.regularMarketChangePercent.raw * 100 : null,
      marketState: p.marketState || "",
      time: p.regularMarketTime ? p.regularMarketTime * 1000 : null,
      extended,
      volume: p.regularMarketVolume?.raw ?? null,
      avgVolume: sd.averageVolume?.raw ?? p.averageDailyVolume10Day?.raw ?? null,
      dayLow: sd.dayLow?.raw ?? p.regularMarketDayLow?.raw ?? null,
      dayHigh: sd.dayHigh?.raw ?? p.regularMarketDayHigh?.raw ?? null,
      week52Low: sd.fiftyTwoWeekLow?.raw ?? null,
      week52High: sd.fiftyTwoWeekHigh?.raw ?? null,
      keyStats,
      epsChart,
      incomeChart,
      perf,
      analyst,
      relVol: fv?.["Relative Volume"] && fv["Relative Volume"] !== "-" ? fv["Relative Volume"] : null,
      gap: fv?.Gap && fv.Gap !== "-" ? fv.Gap : null,
      technicals,
      finvizStats: extractFinvizStats(fv),
    };
  });
}

export async function financials(symbol, frequency = "annual") {
  if (OFFLINE) return null;
  const sym = await resolve(symbol);
  if (kindOf(sym.id) === "crypto" && coinOf(sym.ticker))
    return coinFinancials(sym, frequency);
  if (sym.exchange !== "US")
    throw Object.assign(
      new Error("Financial statements are for US-listed stocks."),
      { status: 422 },
    );
  const f = frequency === "quarterly" ? 2 : 1;
  return cached(`fin:${sym.ticker}:${f}:${hasFinviz() ? "fv" : "pub"}`, 6 * 3600e3, async () => {
    if (hasFinviz()) {
      const [fv, yf] = await Promise.all([
        finvizQuote(sym.ticker).catch(() => null),
        yahooFinancials(sym.ticker, frequency).catch(() => null),
      ]);
      const fvStats = extractFinvizStats(fv);
      if (fvStats.length && yf) {
        const seen = new Set(fvStats.map((s) => s.label));
        const mergedStats = [...fvStats, ...yf.stats.filter((s) => !seen.has(s.label))];
        const rRows = [...fvStats.map((s) => ({ label: s.label, values: [s.value] }))];
        const rSeen = new Set(fvStats.map((s) => s.label));
        for (const r of yf.ratios?.rows || []) if (!rSeen.has(r.label)) rRows.push(r);
        return {
          ...yf,
          stats: mergedStats,
          ratios: { periods: ["Current"], rows: rRows },
          source: "Finviz + Yahoo Finance",
        };
      }
      if (fvStats.length) {
        return {
          symbol: `US:${sym.ticker}`,
          frequency,
          stats: fvStats,
          nextEarnings: "",
          income: null,
          balance: null,
          cashflow: null,
          ratios: { periods: ["Current"], rows: fvStats.map((s) => ({ label: s.label, values: [s.value] })) },
          note: "Fundamentals from your Finviz Elite key.",
          source: "Finviz",
        };
      }
    }
    const [fin, sum, ed] = await Promise.all([
      getJson(
        `https://api.nasdaq.com/api/company/${encodeURIComponent(sym.ticker)}/financials?frequency=${f}`,
        NQ,
      ).catch(() => null),
      getJson(
        `https://api.nasdaq.com/api/quote/${encodeURIComponent(sym.ticker)}/summary?assetclass=stocks`,
        NQ,
      ).catch(() => null),
      getJson(
        `https://api.nasdaq.com/api/analyst/${encodeURIComponent(sym.ticker)}/earnings-date`,
        NQ,
      ).catch(() => null),
    ]);
    const d = fin?.data || {};
    const stats = Object.values(sum?.data?.summaryData || {})
      .map((x) => ({ label: x.label, value: x.value }))
      .filter((x) => x.value && x.value !== "N/A");
    const out = {
      symbol: sym.id,
      frequency,
      stats,
      nextEarnings: (ed?.data?.reportText || "").replace(/\s+/g, " ").trim(),
      income: table(d.incomeStatementTable),
      balance: table(d.balanceSheetTable),
      cashflow: table(d.cashFlowTable),
      ratios: table(d.financialRatiosTable),
      note: "Statement figures are in thousands of US dollars, as Nasdaq reports them.",
      source: "Nasdaq",
    };
    if (!out.income && !stats.length) {
      const [yf, fv] = await Promise.all([
        yahooFinancials(sym.ticker, frequency).catch(() => null),
        hasFinviz() && sym.exchange === "US" ? finvizQuote(sym.ticker).catch(() => null) : Promise.resolve(null),
      ]);
      const fvStats = extractFinvizStats(fv);
      if (yf && (yf.income || yf.stats.length)) {
        if (fvStats.length) {
          const seen = new Set(yf.stats.map((s) => s.label));
          for (const s of fvStats) if (!seen.has(s.label)) yf.stats.push(s);
          if (yf.ratios) {
            const rSeen = new Set(yf.ratios.rows.map((r) => r.label));
            for (const s of fvStats) if (!rSeen.has(s.label)) yf.ratios.rows.push({ label: s.label, values: [s.value] });
          } else {
            yf.ratios = { periods: ["Current"], rows: fvStats.map((s) => ({ label: s.label, values: [s.value] })) };
          }
          yf.source = "Yahoo Finance + Finviz";
        }
        return yf;
      }
      if (fvStats.length) {
        return {
          symbol: `US:${sym.ticker}`,
          frequency,
          stats: fvStats,
          nextEarnings: "",
          income: null,
          balance: null,
          cashflow: null,
          ratios: { periods: ["Current"], rows: fvStats.map((s) => ({ label: s.label, values: [s.value] })) },
          note: "Fundamentals from your Finviz Elite key.",
          source: "Finviz",
        };
      }
      throw Object.assign(
        new Error(
          `No financials found for ${sym.ticker} (ETFs and funds don't file them).`,
        ),
        { status: 404 },
      );
    }
    return out;
  });
}
