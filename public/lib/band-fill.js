// Shaded area between two indicator lines (Pine's fill()): Bollinger Bands and the Ichimoku cloud.
// fillPolygons splits the two lines into closed shapes, cutting at gaps and at crossings so each
// shape takes the colour of whichever line is on top (the cloud turns green or red).
export function fillPolygons(a, b, upColor, downColor = upColor) {
  const out = [];
  let cur = null;
  const close = () => {
    if (cur && cur.top.length > 1) out.push(cur);
    cur = null;
  };
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const x = a[i], y = b[i];
    if (!Number.isFinite(x) || !Number.isFinite(y)) { close(); continue; }
    const color = x >= y ? upColor : downColor;
    if (cur && cur.color !== color) {
      // the lines crossed between i-1 and i: end this shape and start the next at the crossing
      const pa = a[i - 1], pb = b[i - 1];
      const t = (pa - pb) / ((pa - pb) - (x - y));
      const cx = i - 1 + t, cv = pa + t * (x - pa);
      cur.top.push([cx, cv]);
      cur.bottom.push([cx, cv]);
      close();
      cur = { color, top: [[cx, cv]], bottom: [[cx, cv]] };
    }
    cur ||= { color, top: [], bottom: [] };
    cur.top.push([i, x]);
    cur.bottom.push([i, y]);
  }
  close();
  return out;
}

// Series primitive that paints those shapes under the indicator's lines.
export class BandFill {
  constructor(xOf, a, b, upColor, downColor) {
    this.xOf = xOf;
    this.shapes = fillPolygons(a, b, upColor, downColor);
    this._view = {
      zOrder: () => "bottom",
      renderer: () => ({
        draw: (target) => target.useMediaCoordinateSpace(({ context }) => this.draw(context)),
      }),
    };
  }
  attached({ series }) { this.series = series; }
  detached() { this.series = null; }
  updateAllViews() {}
  paneViews() { return [this._view]; }
  draw(ctx) {
    const s = this.series;
    if (!s) return;
    for (const shape of this.shapes) {
      const pts = [...shape.top, ...shape.bottom.slice().reverse()]
        .map(([i, v]) => [this.xOf(i), s.priceToCoordinate(v)]);
      if (pts.some(([x, y]) => x == null || y == null)) continue;
      ctx.beginPath();
      pts.forEach(([x, y], k) => (k ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
      ctx.closePath();
      ctx.fillStyle = shape.color;
      ctx.fill();
    }
  }
}
