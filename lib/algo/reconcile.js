// Position reconciliation & Feed-Quality Guard (Phase 2B).
// Blocks ALPACA_PAPER / ALPACA_LIVE entries when a symbol overflows past the 80 real-time WS slots
// onto delayed Yahoo fallback or when bar.time is stale by > 2 * timeframe.

import { parseTf } from "../../public/lib/series.js";

/**
 * Verify feed quality before allowing broker orders (ALPACA_PAPER / ALPACA_LIVE).
 */
export function checkFeedQuality({
  symbol,
  timeframe = "15m",
  barTime = null,
  route = null,
  nowSec = Math.floor(Date.now() / 1000),
} = {}) {
  const src = route?.source || "Yahoo";
  const slot = route?.slot ?? null;

  if (src === "Yahoo" || (slot != null && slot > 80)) {
    return {
      ok: false,
      code: "FEED_DEGRADED_GUARD",
      reason: `FEED_DEGRADED_GUARD: ${symbol} is on ${src}${slot ? ` (slot ${slot})` : ""}, outside the 80 real-time WS slots`,
    };
  }

  if (barTime != null) {
    const tfSec = parseTf(timeframe)?.seconds || 900;
    const age = nowSec - barTime;
    if (age > 2 * tfSec) {
      return {
        ok: false,
        code: "FEED_DEGRADED_GUARD",
        reason: `FEED_DEGRADED_GUARD: ${symbol} bar is stale (${age}s > ${2 * tfSec}s)`,
      };
    }
  }

  return { ok: true };
}

/**
 * Reconcile local bot positions against broker getPositions().
 */
export async function reconcilePositions({
  broker,
  getLocalPositions = () => ({}),
  onSync = () => {},
  onLog = () => {},
}) {
  const brokerRows = await broker.getPositions();
  const brokerMap = {};
  for (const row of brokerRows || []) {
    const t = String(row.symbol || "").trim().toUpperCase();
    if (!t) continue;
    const sym = t.includes(":") ? t : `US:${t}`;
    const qty = Number(row.qty) || 0;
    if (Math.abs(qty) > 0) {
      brokerMap[sym] = {
        qty,
        avg: Number(row.avg_entry_price) || 0,
      };
    }
  }

  const localMap = getLocalPositions() || {};
  const diffs = [];
  const allSyms = new Set([...Object.keys(localMap), ...Object.keys(brokerMap)]);
  for (const sym of allSyms) {
    const lq = localMap[sym]?.qty || 0;
    const bq = brokerMap[sym]?.qty || 0;
    if (Math.abs(lq - bq) > 1e-6) {
      diffs.push({ symbol: sym, localQty: lq, brokerQty: bq });
    }
  }

  if (diffs.length) {
    onLog({
      type: "RECONCILE_DRIFT",
      diffs,
      mode: broker.mode,
    });
    onSync(brokerMap);
  }
  return { inSync: diffs.length === 0, diffs, positions: brokerMap };
}

export function startReconciler({
  broker,
  getLocalPositions,
  onSync,
  onLog,
  intervalMs = 60_000,
}) {
  const run = () =>
    reconcilePositions({ broker, getLocalPositions, onSync, onLog }).catch((e) =>
      onLog?.({ type: "RECONCILE_ERROR", reason: e.message, mode: broker.mode }),
    );
  run();
  const timer = setInterval(run, intervalMs);
  if (typeof timer.unref === "function") timer.unref();
  return {
    stop() {
      clearInterval(timer);
    },
  };
}
