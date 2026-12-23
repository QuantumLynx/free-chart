// Outbound webhook notifications for Algo Bot events (FILL, RISK_BLOCK, FEED_DEGRADED_GUARD, KILL_SWITCH).

import dns from "node:dns/promises";
import net from "node:net";

const BLOCKED_HOSTS = new Set(["localhost", "metadata.google.internal", "metadata"]);

export function isPrivateIp(ip) {
  const raw = String(ip || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  const clean = raw.startsWith("::ffff:") ? raw.slice(7) : raw;
  if (net.isIPv4(clean)) {
    const [a, b] = clean.split(".").map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) ||
      a >= 224
    );
  }
  if (net.isIPv6(clean)) {
    return (
      clean === "::" ||
      clean === "::1" ||
      clean.startsWith("fc") ||
      clean.startsWith("fd") ||
      clean.startsWith("fe80:") ||
      clean.startsWith("fe9") ||
      clean.startsWith("fea") ||
      clean.startsWith("feb") ||
      clean.startsWith("ff")
    );
  }
  return false;
}

export function validateWebhookUrlSync(raw) {
  const str = String(raw || "").trim();
  let u;
  try {
    u = new URL(str);
  } catch {
    throw Object.assign(new Error("Webhook must be a valid https:// URL"), { status: 400 });
  }
  if (u.protocol !== "https:") {
    throw Object.assign(new Error("Webhook must use https://"), { status: 400 });
  }
  if (u.username || u.password) {
    throw Object.assign(new Error("Webhook URL must not contain embedded credentials"), { status: 400 });
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    !host ||
    BLOCKED_HOSTS.has(host) ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    isPrivateIp(host)
  ) {
    throw Object.assign(new Error("Webhook URL cannot target localhost or private networks"), { status: 400 });
  }
  return u;
}

export async function assertSafeWebhookUrl(raw, { lookupFn = dns.lookup, skipDns = false } = {}) {
  const u = validateWebhookUrlSync(raw);
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!skipDns && !net.isIP(host)) {
    let addrs;
    try {
      addrs = await lookupFn(host, { all: true });
    } catch {
      throw Object.assign(new Error("Webhook hostname could not be resolved"), { status: 400 });
    }
    if (!Array.isArray(addrs) || !addrs.length || addrs.some((a) => isPrivateIp(a.address || a))) {
      throw Object.assign(new Error("Webhook URL resolves to a private or loopback address"), { status: 400 });
    }
  }
  return u;
}

export function formatAlgoWebhookText(event) {
  const head = `[free-chart Algo] ${event.type || "EVENT"}`;
  const sym = event.symbol ? ` ${event.symbol}` : "";
  const side = event.side ? ` ${String(event.side).toUpperCase()}` : event.action ? ` ${event.action}` : "";
  const qty = event.qty != null ? ` ${event.qty}` : "";
  const px = event.price != null ? ` @ ${event.price}` : "";
  const mode = event.mode ? ` [${event.mode}]` : "";
  const reason = event.reason ? ` — ${event.reason}` : "";
  return `${head}${mode}:${sym}${side}${qty}${px}${reason}`;
}

export async function sendAlgoWebhook(url, event, { fetchFn = globalThis.fetch, lookupFn = null } = {}) {
  const raw = String(url || "").trim();
  if (!raw) return { skipped: true };

  const text = formatAlgoWebhookText(event);
  let u;
  try {
    const skipDns = !lookupFn && fetchFn !== globalThis.fetch;
    u = await assertSafeWebhookUrl(raw, { lookupFn: lookupFn || dns.lookup, skipDns });
  } catch (e) {
    return { ok: false, error: e.message };
  }

  const host = u.hostname.toLowerCase();
  let body;
  if (/(^|\.)discord(app)?\.com$/.test(host)) body = { content: text };
  else if (/(^|\.)slack\.com$/.test(host) || /(^|\.)telegram\.org$/.test(host)) body = { text };
  else body = { text, content: text, event };

  try {
    const res = await fetchFn(u.toString(), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { ok: false, status: res.status };
    return { ok: true, status: res.status };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
