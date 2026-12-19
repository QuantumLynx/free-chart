export default {
  name: "Watermark",
  overlay: true,
  inputs: [
    { key: "position", label: "Position", type: "select", default: "Middle", options: ["Left", "Middle", "Right"] },
    { key: "maPeriod", label: "Daily MA Period", type: "int", default: 150, min: 1, max: 500 },
    { key: "showMA", label: "Show Daily MA Status", type: "select", default: "Yes", options: ["Yes", "No"] },
    { key: "showATR", label: "Show Daily ATR (14)", type: "select", default: "Yes", options: ["Yes", "No"] },
    { key: "atrRed", label: "ATR Red Threshold (%)", type: "float", default: 6.0, min: 0, max: 100 },
    { key: "atrYellow", label: "ATR Yellow Threshold (%)", type: "float", default: 3.0, min: 0, max: 100 },
  ],
  outputs: [{ key: "watermark", label: "Watermark", color: "#a4a7b4" }],
  calc(bars) {
    return { watermark: bars.map(() => NaN) };
  },
};
