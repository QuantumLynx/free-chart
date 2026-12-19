export default {
  name: 'Trend signals',
  overlay: true,
  inputs: [
    { key: 'fast', label: 'Fast EMA', type: 'int', default: 9, min: 1 },
    { key: 'slow', label: 'Slow EMA', type: 'int', default: 21, min: 2 },
    { key: 'impulse', label: 'Impulse bar (x ATR)', type: 'float', default: 1.5, min: 0 },
    { key: 'gap', label: 'Smallest gap (x ATR)', type: 'float', default: 0.1, min: 0 },
  ],
  outputs: [
    { key: 'fast', label: 'Fast EMA', kind: 'line', color: '#fdd835' },
    { key: 'slow', label: 'Slow EMA', kind: 'line', color: '#ab47bc' },
    { key: 'ema50', label: 'EMA 50', kind: 'line', color: '#26a69a' },
    { key: 'ema100', label: 'EMA 100', kind: 'line', color: '#2962ff' },
    { key: 'ema200', label: 'EMA 200', kind: 'line', color: '#ef5350' },
  ],
  // B (yellow) when the fast EMA crosses above the slow one, S (purple) when it crosses below.
  // Either turns white when its bar is an impulse: high to low at least `impulse` x the ATR before it.
  // L marks a fair value gap (a three-bar imbalance): yellow above the bar for a gap down, purple below for a gap up.
  calc(bars, p, ta) {
    const close = ta.source(bars, 'close');
    const fast = ta.ema(close, p.fast), slow = ta.ema(close, p.slow);
    const up = ta.crossover(fast, slow), down = ta.crossunder(fast, slow);
    const atr = ta.atr(bars, 14);
    const markers = [];
    for (let i = 2; i < bars.length; i++) {
      const b = bars[i], a = atr[i - 1];
      const wide = a > 0 && b.high - b.low >= p.impulse * a;
      if (up[i]) markers.push({ time: b.time, position: 'belowBar', shape: 'arrowUp', color: wide ? '#ffffff' : '#fdd835', text: 'B' });
      if (down[i]) markers.push({ time: b.time, position: 'aboveBar', shape: 'arrowDown', color: wide ? '#ffffff' : '#ab47bc', text: 'S' });
      const min = (a > 0 ? a : 0) * p.gap;
      if (b.high < bars[i - 2].low && bars[i - 2].low - b.high > min) markers.push({ time: b.time, position: 'aboveBar', shape: 'square', color: '#fdd835', text: 'L' });
      if (b.low > bars[i - 2].high && b.low - bars[i - 2].high > min) markers.push({ time: b.time, position: 'belowBar', shape: 'square', color: '#ab47bc', text: 'L' });
    }
    return { fast, slow, ema50: ta.ema(close, 50), ema100: ta.ema(close, 100), ema200: ta.ema(close, 200), markers };
  },
};
