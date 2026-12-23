// Watchlist ordering, kept free of the DOM so it can be tested in Node.

// Move `sym` from list `from` to list `to`, placed before `beforeSym` (or at the end when it's
// missing). Moving onto a list that already has the symbol just reorders it there.
export function moveSymbol(lists, from, sym, to, beforeSym) {
  if (!lists[from] || !lists[to] || sym === beforeSym) return false;
  lists[from] = lists[from].filter((s) => s !== sym);
  const dest = lists[to].filter((s) => s !== sym);
  const at = dest.indexOf(beforeSym);
  dest.splice(at < 0 ? dest.length : at, 0, sym);
  lists[to] = dest;
  return true;
}

// The lists on screen: one, or every list in order when "All lists" is picked.
export function shownLists(lists, active, showAll) {
  const names = Object.keys(lists);
  return showAll ? names : names.includes(active) ? [active] : names.slice(0, 1);
}

// The order rows are shown in. "own" keeps the list's own (dragged) order; the others sort a copy
// by symbol, change % or price, leaving the saved list alone. Symbols without a quote go last.
export const SORTS = {
  own: "My order",
  az: "Name (A–Z)",
  za: "Name (Z–A)",
  chgDown: "Top gainers",
  chgUp: "Top losers",
  priceDown: "Highest price",
  priceUp: "Lowest price",
  volDown: "Highest volume",
  volUp: "Lowest volume",
  preDown: "Pre-market gainers",
  preUp: "Pre-market losers",
};
export function sortSymbols(list, by, quotes, name = (s) => s) {
  if (!SORTS[by] || by === "own") return list;
  if (by === "az") return [...list].sort((a, b) => name(a).localeCompare(name(b)));
  if (by === "za") return [...list].sort((a, b) => name(b).localeCompare(name(a)));
  const key =
    by === "priceDown" || by === "priceUp"
      ? "price"
      : by === "volDown" || by === "volUp"
        ? "volume"
        : by === "preDown" || by === "preUp"
          ? "preChangePct"
          : "changePct";
  const sign = by.endsWith("Up") ? 1 : -1;
  const v = (s) => quotes[s]?.[key];
  return [...list].sort((a, b) => (v(a) == null) - (v(b) == null) || sign * ((v(a) ?? 0) - (v(b) ?? 0)));
}

// PRE / PRE% stay on the table only while Yahoo says the US cash session is still pre-market.
// Once any quote reports the regular session (or later), those columns come off.
export function watchlistShowsPreColumns(quotes) {
  const sessions = Object.values(quotes || {})
    .map((q) => q?.marketSession)
    .filter(Boolean);
  if (sessions.some((s) => s === "regular" || s === "post" || s === "closed")) return false;
  return sessions.includes("pre");
}

// Section-aware watchlist ordering: keeps `###Section` headers in place, respects collapsed
// sections, and sorts symbols within each section without mutating the saved list.
export function sortSectionedSymbols(list, by, quotes, name = (s) => s, collapsed = {}, listName = "") {
  const isSec = (s) => String(s).startsWith("###");
  const out = [];
  let curSec = null;
  let bucket = [];
  const flush = () => {
    if (curSec != null) {
      out.push(curSec);
      if (collapsed[`${listName}:${curSec}`]) {
        bucket = [];
        return;
      }
    }
    if (bucket.length) out.push(...sortSymbols(bucket, by, quotes, name));
    bucket = [];
  };
  for (const item of list) {
    if (isSec(item)) {
      flush();
      curSec = item;
    } else {
      bucket.push(item);
    }
  }
  flush();
  return out;
}
