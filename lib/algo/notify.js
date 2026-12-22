// Outbound webhook notifications for Algo Bot events (FILL, RISK_BLOCK, FEED_DEGRADED_GUARD, KILL_SWITCH).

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

export async function sendAlgoWebhook(url, event, { fetchFn = globalThis.fetch } = {}) {
  const raw = String(url || "").trim();
  if (!raw || !/^https?:\/\/\S+$/i.test(raw)) return { skipped: true };

  const text = formatAlgoWebhookText(event);
  let body;
  try {
    const host = new URL(raw).host;
    if (host.includes("discord")) body = { content: text };
    else if (host.includes("slack.com") || host.includes("telegram.org")) body = { text };
    else body = { text, content: text, event };
  } catch {
    return { ok: false, error: "Invalid webhook URL" };
  }

  try {
    const res = await fetchFn(raw, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { ok: false, status: res.status };
    return { ok: true, status: res.status };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}
