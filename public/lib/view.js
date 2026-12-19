// Visible logical range for a chart of n bars.
// centre > 0 keeps the last `centre` candles in the middle of the screen.
export function viewRange(n, { reset = false, width = 160, centre = 0 } = {}) {
  if (centre > 0) {
    const w = reset ? centre * 3 : Math.max(20, width);
    const mid = n - centre / 2;
    return { from: mid - w / 2, to: mid + w / 2 };
  }
  if (reset) return { from: Math.max(0, n - 160), to: n + 8 };
  const w = Math.max(20, width);
  return { from: n - w + 8, to: n + 8 };
}
