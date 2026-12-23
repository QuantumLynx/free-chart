// Pre-trade risk guardrails for algorithmic trading.

export const DEFAULT_LIMITS = {
  maxPositionNotional: 25_000,
  maxOpenPositions: 5,
  dailyLossLimit: 1_000,
  maxTotalExposure: 50_000,
};

export function makeIdempotencyKey(strategyId, symbol, timeframe, barTime) {
  return `${strategyId}:${symbol}:${timeframe}:${barTime}`;
}

export function computeDailyRealizedPnl(history = [], nowMs = Date.now()) {
  const dayStart = new Date(nowMs);
  dayStart.setUTCHours(0, 0, 0, 0);
  const cutoff = dayStart.getTime();
  let sum = 0;
  for (const h of history) {
    if (h.time >= cutoff && typeof h.realized === "number") {
      sum += h.realized;
    }
  }
  return sum;
}

/**
 * Evaluate pre-trade risk limits before routing an order.
 * Returns `{ allowed: true, idempotencyKey }` or `{ allowed: false, reason, pauseBot }`.
 */
export function checkRisk({
  signal,
  symbol,
  timeframe,
  barTime,
  price,
  strategyId,
  account = {},
  limits = DEFAULT_LIMITS,
  seenKeys = null,
  dailyPnlOverride = null,
}) {
  const pos = (v, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : fallback;
  };
  const lim = {
    maxPositionNotional: pos(limits?.maxPositionNotional, DEFAULT_LIMITS.maxPositionNotional),
    maxOpenPositions: pos(limits?.maxOpenPositions, DEFAULT_LIMITS.maxOpenPositions),
    dailyLossLimit: pos(limits?.dailyLossLimit, DEFAULT_LIMITS.dailyLossLimit),
    maxTotalExposure: pos(limits?.maxTotalExposure, DEFAULT_LIMITS.maxTotalExposure),
  };
  const key = makeIdempotencyKey(strategyId, symbol, timeframe, barTime);

  if (seenKeys && seenKeys.has(key)) {
    return { allowed: false, reason: "DUPLICATE_IDEMPOTENCY_KEY", pauseBot: false, idempotencyKey: key };
  }

  const dailyPnl =
    dailyPnlOverride != null ? dailyPnlOverride : computeDailyRealizedPnl(account.history || []);
  if (lim.dailyLossLimit > 0 && dailyPnl <= -Math.abs(lim.dailyLossLimit)) {
    return {
      allowed: false,
      reason: `DAILY_LOSS_LIMIT (${dailyPnl.toFixed(2)} <= -${Math.abs(lim.dailyLossLimit)})`,
      pauseBot: true,
      idempotencyKey: key,
    };
  }

  const positions = account.positions || {};
  const curPos = positions[symbol];
  const curQty = curPos?.qty || 0;
  const action = String(signal?.action || "").toUpperCase();
  const qty = action === "CLOSE" ? Math.abs(curQty) : Math.max(0, Number(signal?.qty) || 1);

  if (action === "CLOSE" && Math.abs(curQty) <= 0) {
    return { allowed: false, reason: "NO_POSITION_TO_CLOSE", pauseBot: false, idempotencyKey: key };
  }

  const isClosing =
    action === "CLOSE" ||
    (action === "BUY" && curQty < 0) ||
    (action === "SELL" && curQty > 0);

  if (!isClosing) {
    const openCount = Object.keys(positions).filter((s) => Math.abs(positions[s]?.qty || 0) > 0).length;
    if (!curPos && openCount >= lim.maxOpenPositions) {
      return {
        allowed: false,
        reason: `MAX_OPEN_POSITIONS (${openCount} >= ${lim.maxOpenPositions})`,
        pauseBot: false,
        idempotencyKey: key,
      };
    }

    const nextQty = action === "BUY" ? curQty + qty : curQty - qty;
    const nextNotional = Math.abs(nextQty) * price;
    if (lim.maxPositionNotional > 0 && nextNotional > lim.maxPositionNotional) {
      return {
        allowed: false,
        reason: `MAX_POSITION_NOTIONAL (${nextNotional.toFixed(2)} > ${lim.maxPositionNotional})`,
        pauseBot: false,
        idempotencyKey: key,
      };
    }

    if (lim.maxTotalExposure > 0) {
      let existingExposure = 0;
      for (const [sym, p] of Object.entries(positions)) {
        if (!p || !p.qty) continue;
        existingExposure += Math.abs(p.qty) * (sym === symbol ? price : (p.avg || price));
      }
      const addedExposure = qty * price;
      if (existingExposure + addedExposure > lim.maxTotalExposure) {
        return {
          allowed: false,
          reason: `MAX_TOTAL_EXPOSURE (${(existingExposure + addedExposure).toFixed(2)} > ${lim.maxTotalExposure})`,
          pauseBot: false,
          idempotencyKey: key,
        };
      }
    }
  }

  return { allowed: true, idempotencyKey: key };
}
