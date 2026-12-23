// Time-zone helpers for the chart's clock and "Go to" date picker. Pure functions, no DOM.
// A zone is "local" (the browser's zone), "UTC", or an IANA name such as "America/New_York".

// Offset of `zone` from UTC, in seconds, at the instant `utcSec`.
export function tzOffsetSec(zone, utcSec) {
  if (zone === "UTC") return 0;
  if (zone === "local" || !zone) return -new Date(utcSec * 1000).getTimezoneOffset() * 60;
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    }).formatToParts(new Date(utcSec * 1000));
    const v = Object.fromEntries(parts.map((p) => [p.type, p.value]));
    const asUtc = Date.UTC(+v.year, +v.month - 1, +v.day, +v.hour, +v.minute, +v.second) / 1000;
    return Math.round(asUtc - Math.floor(utcSec));
  } catch {
    return -new Date(utcSec * 1000).getTimezoneOffset() * 60;
  }
}

// Turn a wall-clock date ("YYYY-MM-DD") and time ("HH:MM") in `zone` into a UTC unix second.
export function zonedToUtc(dateStr, timeStr, zone) {
  const wall = Date.parse(`${dateStr}T${timeStr || "00:00"}:00Z`) / 1000;
  if (!Number.isFinite(wall)) return null;
  let utc = wall - tzOffsetSec(zone, wall);
  const second = wall - tzOffsetSec(zone, utc);
  if (second !== utc) utc = second;
  return utc;
}

// The clock text for `utcSec` in `zone`, e.g. "14:05:09".
export function formatClock(utcSec, zone) {
  const opts = { hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit" };
  if (zone && zone !== "local") opts.timeZone = zone;
  try {
    return new Intl.DateTimeFormat("en-GB", opts).format(new Date(utcSec * 1000));
  } catch {
    return new Intl.DateTimeFormat("en-GB", { hourCycle: "h23", hour: "2-digit", minute: "2-digit", second: "2-digit" }).format(new Date(utcSec * 1000));
  }
}

// A short label for the zone shown next to the clock.
export function zoneLabel(zone) {
  if (!zone || zone === "local") return "Local";
  if (zone === "UTC") return "UTC";
  return zone.split("/").pop().replace(/_/g, " ");
}
