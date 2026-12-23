// Smart scale refits the price axis to the bars on screen.
// A manual price-axis drag stays until the user zooms or pans the time axis.
const EPS = 0.05;

function finiteRange(range) {
  return !!range && Number.isFinite(range.from) && Number.isFinite(range.to);
}

export function shouldRestoreSmartScale(prev, next, { draggingPriceAxis = false, barsChanged = false } = {}) {
  if (draggingPriceAxis || !finiteRange(prev) || !finiteRange(next)) return false;
  const prevWidth = prev.to - prev.from;
  const nextWidth = next.to - next.from;
  if (Math.abs(nextWidth - prevWidth) > EPS) return true;
  return !barsChanged && Math.abs(next.from - prev.from) > EPS;
}
