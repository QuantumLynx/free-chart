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
