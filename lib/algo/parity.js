// Unified Strategy Engine (Phase 3A): executes `strategies/*.js` modules identically
// in historical backtests (with configurable slippage & commission) and live AlgoRunner.

import * as ta from "../../public/lib/indicators.js";

/**
 * Run a JS strategy module `{ id, name, timeframe, params, onBar(ctx) }` over historical `bars`.
 * Evaluates on each closed bar `i`, producing deterministic signals & trades matching AlgoRunner.
 */
export function backtestStrategy(
  bars,
  strategy,
  {
    symbol = "US:AMZN",
    timeframe = strategy?.timeframe || "15m",
    params = {},
    initialCapital = 100_000,
    feePct = 0.05,
    slippagePct = 0.02,
  } = {},
) {
  if (!strategy || typeof strategy.onBar !== "function") {
    throw new Error("Invalid strategy module");
  }
  const mergedParams = { ...(strategy.params || {}), ...(params || {}) };
  const feeRate = (Number(feePct) || 0) / 100;
  const slipRate = (Number(slippagePct) || 0) / 100;

  let cash = initialCapital;
  let position = null; // { side: 'long'|'short', qty, avg, entryTime }
  const trades = [];
  const signals = [];
  const equity = [];
  let peak = initialCapital;
  let maxDd = 0;

  for (let i = 0; i < bars.length; i++) {
    const bar = bars[i];
    const slice = bars.slice(0, i + 1);
    const sig = strategy.onBar({
      symbol,
      timeframe,
      bars: slice,
      bar,
      index: i,
      params: mergedParams,
      position: position ? { qty: position.side === "long" ? position.qty : -position.qty, avg: position.avg } : null,
      ta,
      feedSource: "Backtest",
    }) || { action: "HOLD" };

    const act = String(sig.action || "HOLD").toUpperCase();
    if (act !== "HOLD") {
      signals.push({
        time: bar.time,
        action: act,
        qty: sig.qty ?? mergedParams.qty ?? 1,
        price: bar.close,
        reason: sig.reason || "",
      });

      const qty = Math.max(0.0001, Number(sig.qty) || Number(mergedParams.qty) || 1);
      if (act === "BUY") {
        if (position?.side === "short") {
          const fillPx = bar.close * (1 + slipRate);
          const fee = position.qty * fillPx * feeRate;
          const pnl = (position.avg - fillPx) * position.qty - fee;
          cash += position.qty * position.avg + pnl;
          trades.push({
            side: "short",
            qty: position.qty,
            entryTime: position.entryTime,
            exitTime: bar.time,
            entryPrice: position.avg,
            exitPrice: fillPx,
            fee,
            pnl,
          });
          position = null;
        }
        if (!position) {
          const fillPx = bar.close * (1 + slipRate);
          const fee = qty * fillPx * feeRate;
          cash -= qty * fillPx + fee;
          position = { side: "long", qty, avg: fillPx, entryTime: bar.time };
        }
      } else if (act === "SELL") {
        if (position?.side === "long") {
          const fillPx = bar.close * (1 - slipRate);
          const fee = position.qty * fillPx * feeRate;
          const pnl = (fillPx - position.avg) * position.qty - fee;
          cash += position.qty * fillPx - fee;
          trades.push({
            side: "long",
            qty: position.qty,
            entryTime: position.entryTime,
            exitTime: bar.time,
            entryPrice: position.avg,
            exitPrice: fillPx,
            fee,
            pnl,
          });
          position = null;
        } else if (!position) {
          const fillPx = bar.close * (1 - slipRate);
          const fee = qty * fillPx * feeRate;
          cash -= fee;
          position = { side: "short", qty, avg: fillPx, entryTime: bar.time };
        }
      } else if (act === "CLOSE" && position) {
        const isLong = position.side === "long";
        const fillPx = bar.close * (isLong ? 1 - slipRate : 1 + slipRate);
        const fee = position.qty * fillPx * feeRate;
        const pnl = isLong
          ? (fillPx - position.avg) * position.qty - fee
          : (position.avg - fillPx) * position.qty - fee;
        if (isLong) cash += position.qty * fillPx - fee;
        else cash += pnl;
        trades.push({
          side: position.side,
          qty: position.qty,
          entryTime: position.entryTime,
          exitTime: bar.time,
          entryPrice: position.avg,
          exitPrice: fillPx,
          fee,
          pnl,
        });
        position = null;
      }
    }

    const mtm = position
      ? position.side === "long"
        ? position.qty * bar.close
        : (position.avg - bar.close) * position.qty
      : 0;
    const eq = cash + mtm;
    equity.push({ time: bar.time, value: eq });
    if (eq > peak) peak = eq;
    const dd = peak > 0 ? ((peak - eq) / peak) * 100 : 0;
    if (dd > maxDd) maxDd = dd;
  }

  const finalEq = equity.at(-1)?.value ?? initialCapital;
  const wins = trades.filter((t) => t.pnl > 0).length;
  return {
    strategyId: strategy.id,
    symbol,
    timeframe,
    signals,
    trades,
    stats: {
      trades: trades.length,
      wins,
      winRate: trades.length ? (wins / trades.length) * 100 : 0,
      netPnl: finalEq - initialCapital,
      returnPct: ((finalEq - initialCapital) / initialCapital) * 100,
      maxDrawdownPct: maxDd,
      finalEquity: finalEq,
    },
  };
}
