// MACD Momentum strategy: buys when MACD line crosses above signal line, exits/sells on bearish cross.

export default {
  id: "macd-momentum",
  name: "MACD Momentum",
  timeframe: "15m",
  params: {
    fast: 12,
    slow: 26,
    signal: 9,
    qty: 1,
  },
  onBar(ctx) {
    const { bars, params, position, ta } = ctx;
    const fast = Math.max(2, Number(params?.fast) || 12);
    const slow = Math.max(fast + 1, Number(params?.slow) || 26);
    const signal = Math.max(2, Number(params?.signal) || 9);
    const qty = Math.max(0.0001, Number(params?.qty) || 1);

    if (!Array.isArray(bars) || bars.length < slow + signal + 1) {
      return { action: "HOLD", reason: "Warming up MACD" };
    }

    const res = ta.compute("macd", bars, { fast, slow, signal });
    const m = res?.macd || [];
    const s = res?.signal || [];
    const i = bars.length - 1;
    const mNow = m[i], sNow = s[i], mPrev = m[i - 1], sPrev = s[i - 1];

    if (![mNow, sNow, mPrev, sPrev].every(Number.isFinite)) {
      return { action: "HOLD", reason: "Insufficient MACD values" };
    }

    if (mNow > sNow && mPrev <= sPrev) {
      return { action: "BUY", qty, reason: `MACD(${fast},${slow},${signal}) bullish cross` };
    }
    if (mNow < sNow && mPrev >= sPrev) {
      if (position?.qty > 0) {
        return { action: "CLOSE", qty: position.qty, reason: `MACD(${fast},${slow},${signal}) bearish cross` };
      }
      return { action: "SELL", qty, reason: `MACD(${fast},${slow},${signal}) bearish cross` };
    }
    return { action: "HOLD", reason: "No MACD cross" };
  },
};
