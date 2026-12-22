// Standard JS strategy module contract:
//   { id, name, timeframe, params, onBar(ctx) -> { action: 'BUY'|'SELL'|'CLOSE'|'HOLD', qty?, reason? } }

export default {
  id: "ema-cross",
  name: "EMA Crossover",
  timeframe: "15m",
  params: {
    fast: 9,
    slow: 21,
    qty: 1,
  },
  onBar(ctx) {
    const { bars, params, position, ta } = ctx;
    const fastLen = Math.max(2, Number(params?.fast) || 9);
    const slowLen = Math.max(fastLen + 1, Number(params?.slow) || 21);
    const qty = Math.max(0.0001, Number(params?.qty) || 1);

    if (!Array.isArray(bars) || bars.length < slowLen + 1) {
      return { action: "HOLD", reason: "Warming up EMA" };
    }

    const closes = bars.map((b) => b.close);
    const fast = ta.ema(closes, fastLen);
    const slow = ta.ema(closes, slowLen);
    const i = bars.length - 1;
    const fNow = fast[i], sNow = slow[i];
    const fPrev = fast[i - 1], sPrev = slow[i - 1];

    if (!Number.isFinite(fNow) || !Number.isFinite(sNow) || !Number.isFinite(fPrev) || !Number.isFinite(sPrev)) {
      return { action: "HOLD", reason: "Insufficient EMA values" };
    }

    if (fNow > sNow && fPrev <= sPrev) {
      return { action: "BUY", qty, reason: `EMA(${fastLen}) crossed above EMA(${slowLen})` };
    }
    if (fNow < sNow && fPrev >= sPrev) {
      if (position?.qty > 0) {
        return { action: "CLOSE", qty: position.qty, reason: `EMA(${fastLen}) crossed below EMA(${slowLen})` };
      }
      return { action: "SELL", qty, reason: `EMA(${fastLen}) crossed below EMA(${slowLen})` };
    }
    return { action: "HOLD", reason: "No cross" };
  },
};
