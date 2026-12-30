// Support Rebound 150: long-only daily strategy.
// Signals are decided on the close. The algo engine fills them at the next open
// when this module's execution.fill is "nextOpen".

const SMA_LEN = 150;
const ATR_LEN = 14;
const VOL_LEN = 20;
const SWING = 10;
const LEVEL_LOOKBACK = 252;
const TRAIL_LOOKBACK = 60;
const VOL_MULT = 1.25;
const NEAR_ATR = 0.5;
const STOP_ATR = 2;

const dayKey = (time) => new Date(Number(time) * 1000).toISOString().slice(0, 10);

function sma(bars, i, len) {
  if (i + 1 < len) return null;
  let sum = 0;
  for (let k = i - len + 1; k <= i; k++) sum += bars[k].close;
  return sum / len;
}

function trueRange(bars, i) {
  const bar = bars[i];
  if (i === 0) return bar.high - bar.low;
  const prev = bars[i - 1].close;
  return Math.max(bar.high - bar.low, Math.abs(bar.high - prev), Math.abs(bar.low - prev));
}

function atr(bars, i, len = ATR_LEN) {
  if (i + 1 < len) return null;
  let sum = 0;
  for (let k = i - len + 1; k <= i; k++) sum += trueRange(bars, k);
  return sum / len;
}

function avgVolBefore(bars, i, len = VOL_LEN) {
  if (i < len) return null;
  let sum = 0;
  for (let k = i - len; k < i; k++) sum += bars[k].volume;
  return sum / len;
}

export function confirmedSwings(bars, end = bars.length) {
  const lows = [];
  const highs = [];
  const last = end - 1;
  for (let i = SWING; i <= last - SWING; i++) {
    let isLow = true;
    let isHigh = true;
    for (let j = i - SWING; j <= i + SWING; j++) {
      if (bars[j].low < bars[i].low) isLow = false;
      if (bars[j].high > bars[i].high) isHigh = false;
    }
    if (isLow) lows.push({ index: i, price: bars[i].low });
    if (isHigh) highs.push({ index: i, price: bars[i].high });
  }
  return { lows, highs };
}

function levelsAt(bars, i) {
  const { lows, highs } = confirmedSwings(bars, i + 1);
  const from = Math.max(0, i - (LEVEL_LOOKBACK - 1));
  return {
    lows: lows.filter((s) => s.index >= from),
    highs: highs.filter((s) => s.index >= from),
  };
}

function supportBelow(lows, close) {
  let best = null;
  for (const s of lows) {
    if (s.price < close && (best == null || s.price > best)) best = s.price;
  }
  return best;
}

function resistanceTarget(highs, close, atrNow) {
  let best = null;
  for (const s of highs) {
    const target = s.price - NEAR_ATR * atrNow;
    if (target > close && (best == null || s.price < best)) best = s.price;
  }
  return best == null ? null : best - NEAR_ATR * atrNow;
}

function trailStop(bars, i, stop, atrNow) {
  const { lows } = confirmedSwings(bars, i + 1);
  const from = Math.max(0, i - (TRAIL_LOOKBACK - 1));
  const close = bars[i].close;
  let best = null;
  for (const s of lows) {
    if (s.index >= from && s.price < close && (best == null || s.price > best)) best = s.price;
  }
  if (best == null) return stop;
  const raised = best - STOP_ATR * atrNow;
  return raised > stop ? raised : stop;
}

function inWindow(bar, params) {
  const day = dayKey(bar.time);
  if (params?.testStart && day < params.testStart) return false;
  if (params?.testEnd && day > params.testEnd) return false;
  return true;
}

export function signalAt(bars, i, state, params = {}) {
  if (!Array.isArray(bars) || i < 1 || i >= bars.length) {
    return { action: "HOLD", reason: "Warming up SR150" };
  }
  const bar = bars[i];
  const atrNow = atr(bars, i);
  const smaNow = sma(bars, i, SMA_LEN);
  const volAvg = avgVolBefore(bars, i);
  if (atrNow == null || smaNow == null || volAvg == null) {
    return { action: "HOLD", reason: "Warming up SR150" };
  }

  if (state?.side === "long") {
    const hitStop = bar.close < state.stop;
    const hitTarget = state.target != null && bar.close >= state.target;
    if (hitStop || hitTarget) {
      return {
        action: "CLOSE",
        reason: hitStop ? `Close below stop ${state.stop}` : `Close reached target ${state.target}`,
        stop: state.stop,
        target: state.target,
      };
    }
    return { action: "HOLD", reason: "In trade", stop: state.stop, target: state.target };
  }

  if (!inWindow(bar, params)) return { action: "HOLD", reason: "Outside test window" };

  const prev = bars[i - 1];
  const { lows, highs } = levelsAt(bars, i);
  const support = supportBelow(lows, bar.close);
  const nearSupport = support != null && bar.low <= support + NEAR_ATR * atrNow;
  const upClose = bar.close > prev.close;
  const trend = bar.close > smaNow;
  const volumeOk = bar.volume > VOL_MULT * volAvg;
  if (!(trend && volumeOk && upClose && nearSupport)) {
    return { action: "HOLD", reason: "No support rebound" };
  }

  const stop = support - STOP_ATR * atrNow;
  const target = resistanceTarget(highs, bar.close, atrNow);
  return {
    action: "BUY",
    size: "equity",
    reason: `Rebound from ${support}`,
    stop,
    target,
    support,
  };
}

function applyPending(state, pending) {
  if (!pending) return state;
  if (pending.action === "BUY") {
    return {
      side: "long",
      stop: pending.stop,
      target: pending.target ?? null,
      entryIndex: pending.index,
    };
  }
  if (pending.action === "CLOSE") {
    return { side: "flat", stop: null, target: null, entryIndex: null };
  }
  return state;
}

function step(bars, i, state, params) {
  const sig = signalAt(bars, i, state, params);
  let next = state;
  if (state.side === "long" && sig.action !== "CLOSE" && state.target == null) {
    const atrNow = atr(bars, i);
    if (atrNow != null) next = { ...state, stop: trailStop(bars, i, state.stop, atrNow) };
  }
  const pending = sig.action === "BUY" || sig.action === "CLOSE" ? { ...sig, index: i } : null;
  return { state: next, pending, sig };
}

export function stateBefore(bars, i, params = {}) {
  let state = { side: "flat", stop: null, target: null, entryIndex: null };
  let pending = null;
  for (let k = 0; k < i; k++) {
    state = applyPending(state, pending);
    const stepped = step(bars, k, state, params);
    state = stepped.state;
    pending = stepped.pending;
  }
  return applyPending(state, pending);
}

export default {
  id: "sr150",
  name: "Support Rebound 150",
  timeframe: "1D",
  barsNeeded: 1600,
  adjusted: true,
  params: {},
  execution: {
    fill: "nextOpen",
    size: "equity",
    initialCapital: 10_000,
    feePct: 0,
    slippagePct: 0.05,
  },
  backtest: {
    start: "2024-12-23",
    end: "2026-12-21",
    warmupBars: 309,
  },
  onBar(ctx) {
    const bars = ctx?.bars;
    if (!Array.isArray(bars) || bars.length < 2) {
      return { action: "HOLD", reason: "Warming up SR150" };
    }
    const i = bars.length - 1;
    const params = {
      testStart: ctx.params?.testStart || "",
      testEnd: ctx.params?.testEnd || "",
    };
    let state = stateBefore(bars, i, params);
    const qty = Number(ctx.position?.qty) || 0;
    if (qty <= 0) state = { side: "flat", stop: null, target: null, entryIndex: null };
    else if (state.side !== "long") return { action: "HOLD", reason: "Open position has no SR150 stop" };
    return signalAt(bars, i, state, params);
  },
};
