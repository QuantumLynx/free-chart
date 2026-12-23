// Chart appearance from Settings: candle colours, background, grid, borders, wicks, last-price line, bar close countdown,
// plus Symbol (prev-close colouring, body/border/wick colours, precision, timezone) and Status line options.
// An empty colour means "follow the theme", so the light/dark switch still works.
export const LOOK_DEFAULTS = {
  up: "",
  down: "",
  body: true,
  colorBasedOnPrevClose: false,
  bg: "",
  grid: "both",
  borders: false,
  borderUp: "",
  borderDown: "",
  wicks: true,
  wickUp: "",
  wickDown: "",
  precision: "default",
  timezone: "local",
  priceLine: true,
  countdown: true,
  // Status line
  statusTitle: true,
  statusTitleMode: "ticker",
  statusOhlc: true,
  statusBarChange: true,
  statusVolume: false,
  statusLastDayChange: false,
  statusIndTitles: true,
  statusIndInputs: true,
  statusIndValues: true,
  statusBg: false,
  statusBgOpacity: 50,
  quickTrade: false,
};

const HEX = /^#[0-9a-f]{6}$/i;
const GRIDS = ["both", "vert", "horz", "none"];
const PRECISIONS = ["default", "0", "1", "2", "3", "4", "5", "6", "7", "8"];

export function chartLook(look = {}, theme = {}) {
  const l = { ...LOOK_DEFAULTS, ...look };
  const colour = (v, fallback) => (HEX.test(v || "") ? v : fallback);
  const grid = GRIDS.includes(l.grid) ? l.grid : "both";
  const up = colour(l.up, theme.up);
  const down = colour(l.down, theme.down);
  const precision = PRECISIONS.includes(String(l.precision ?? "default")) ? String(l.precision ?? "default") : "default";
  const bgOpacity = Math.max(0, Math.min(100, Number(l.statusBgOpacity ?? 50) || 0));
  return {
    up,
    down,
    body: l.body !== false,
    colorBasedOnPrevClose: !!l.colorBasedOnPrevClose,
    bg: colour(l.bg, theme.bg),
    vertGrid: grid === "both" || grid === "vert",
    horzGrid: grid === "both" || grid === "horz",
    borders: !!l.borders,
    borderUp: colour(l.borderUp, up),
    borderDown: colour(l.borderDown, down),
    wicks: l.wicks !== false,
    wickUp: colour(l.wickUp, up),
    wickDown: colour(l.wickDown, down),
    precision,
    timezone: typeof l.timezone === "string" && l.timezone ? l.timezone : "local",
    priceLine: l.priceLine !== false,
    countdown: l.countdown !== false,
    statusTitle: l.statusTitle !== false,
    statusTitleMode: l.statusTitleMode === "full" ? "full" : "ticker",
    statusOhlc: l.statusOhlc !== false,
    statusBarChange: l.statusBarChange !== false,
    statusVolume: !!l.statusVolume,
    statusLastDayChange: !!l.statusLastDayChange,
    statusIndTitles: l.statusIndTitles !== false,
    statusIndInputs: l.statusIndInputs !== false,
    statusIndValues: l.statusIndValues !== false,
    statusBg: !!l.statusBg,
    statusBgOpacity: bgOpacity,
    quickTrade: !!l.quickTrade,
  };
}
