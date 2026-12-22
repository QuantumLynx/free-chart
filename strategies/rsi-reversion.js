// RSI Mean Reversion strategy: buys when RSI crosses back above oversold, exits/sells when crossing below overbought.

export default {
  id: "rsi-reversion",
  name: "RSI Mean Reversion",
  timeframe: "15m",
  params: {
    length: 14,
    oversold: 30,
    overbought: 70,
    qty: 1,
  },
  onBar(ctx) {
    const { bars, params, position, ta } = ctx;
    const len = Math.max(2, Number(params?.length) || 14);
    const oversold = Number(params?.oversold) ?? 30;
    const overbought = Number(params?.overbought) ?? 70;
    const qty = Math.max(0.0001, Number(params?.qty) || 1);

    if (!Array.isArray(bars) || bars.length < len + 2) {
      return { action: "HOLD", reason: "Warming up RSI" };
    }

    const closes = bars.map((b) => b.close);
    const rsi = ta.rsiOf(closes, len);
    const i = bars.length - 1;
    const rNow = rsi[i], rPrev = rsi[i - 1];

    if (!Number.isFinite(rNow) || !Number.isFinite(rPrev)) {
      return { action: "HOLD", reason: "Insufficient RSI values" };
    }

    if (rNow > oversold && rPrev <= oversold) {
      return { action: "BUY", qty, reason: `RSI(${len}) crossed above ${oversold}` };
    }
    if (rNow < overbought && rPrev >= overbought) {
      if (position?.qty > 0) {
        return { action: "CLOSE", qty: position.qty, reason: `RSI(${len}) crossed below ${overbought}` };
      }
      return { action: "SELL", qty, reason: `RSI(${len}) crossed below ${overbought}` };
    }
    return { action: "HOLD", reason: "No RSI cross" };
  },
};
