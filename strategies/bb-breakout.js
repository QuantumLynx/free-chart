// Bollinger Bands Breakout strategy: buys on upper band breakout, closes when price drops below basis SMA.

export default {
  id: "bb-breakout",
  name: "Bollinger Breakout",
  timeframe: "15m",
  params: {
    length: 20,
    mult: 2,
    qty: 1,
  },
  onBar(ctx) {
    const { bars, params, position, ta } = ctx;
    const len = Math.max(5, Number(params?.length) || 20);
    const mult = Math.max(0.5, Number(params?.mult) || 2);
    const qty = Math.max(0.0001, Number(params?.qty) || 1);

    if (!Array.isArray(bars) || bars.length < len + 1) {
      return { action: "HOLD", reason: "Warming up Bollinger Bands" };
    }

    const closes = bars.map((b) => b.close);
    const basis = ta.sma(closes, len);
    const dev = ta.stdev(closes, len);
    const i = bars.length - 1;

    const uNow = basis[i] + mult * dev[i];
    const uPrev = basis[i - 1] + mult * dev[i - 1];
    const bNow = basis[i], bPrev = basis[i - 1];
    const cNow = closes[i], cPrev = closes[i - 1];

    if (![uNow, uPrev, bNow, bPrev].every(Number.isFinite)) {
      return { action: "HOLD", reason: "Insufficient BB values" };
    }

    if (cNow > uNow && cPrev <= uPrev) {
      return { action: "BUY", qty, reason: `Close broke above upper BB(${len},${mult})` };
    }
    if (position?.qty > 0 && cNow < bNow && cPrev >= bPrev) {
      return { action: "CLOSE", qty: position.qty, reason: `Close crossed below BB(${len}) basis` };
    }
    return { action: "HOLD", reason: "Inside bands" };
  },
};
