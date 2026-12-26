// Telegram notifications for triggered alerts. The bot token stays on the server in the
// git-ignored data directory and is never returned to the browser.
import fs from "node:fs";
import path from "node:path";
import * as store from "./store.js";

const FILE = path.join(store.DATA_DIR, "telegram.json");
const TOKEN = /^\d{3,20}:[A-Za-z0-9_-]{10,200}$/;
const fail = (status, message) => Object.assign(new Error(message), { status });

function load() {
  let raw;
  try {
    raw = fs.readFileSync(FILE, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return { enabled: false, channel: "", botToken: "" };
    throw fail(500, "Could not read the Telegram settings on the server");
  }
  try {
    const c = JSON.parse(raw);
    if (!c || typeof c !== "object" || Array.isArray(c)) throw new Error();
    return {
      enabled: c.enabled === true,
      channel: typeof c.channel === "string" ? c.channel : "",
      botToken: typeof c.botToken === "string" ? c.botToken : "",
    };
  } catch {
    throw fail(500, "The saved Telegram settings could not be read. Remove them and configure Telegram again.");
  }
}

function persist(c) {
  try {
    store.write("telegram", c);
    fs.chmodSync(FILE, 0o600);
  } catch {
    throw fail(500, "Could not save the Telegram settings on the server");
  }
}

const publicView = (c) => ({ enabled: c.enabled, channel: c.channel, hasToken: Boolean(c.botToken) });

export const settings = () => publicView(load());

function normalizeChannel(value) {
  if (typeof value !== "string") throw fail(400, "Enter a Telegram channel as @channelname or a numeric channel ID");
  let channel = value.trim();
  if (!channel) return "";
  const link = /^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/([A-Za-z][A-Za-z0-9_]*)\/?$/i.exec(channel);
  if (link) channel = `@${link[1]}`;
  if (/^@[A-Za-z][A-Za-z0-9_]{2,63}$/.test(channel)) return channel;
  if (/^-[1-9]\d{0,19}$/.test(channel)) return channel;
  throw fail(400, "Enter a public Telegram channel as @channelname, or a private channel's numeric ID (for example -1001234567890)");
}

function resolve(input, current) {
  let botToken = current.botToken;
  if (input.botToken !== undefined) {
    if (typeof input.botToken !== "string") throw fail(400, "Enter a valid bot token from BotFather");
    const next = input.botToken.trim();
    if (next) {
      if (!TOKEN.test(next)) throw fail(400, "Enter a valid bot token from BotFather");
      botToken = next;
    }
  }
  const channel = input.channel === undefined ? current.channel : normalizeChannel(input.channel);
  return { enabled: current.enabled, channel, botToken };
}

function requireComplete(c) {
  if (!c.botToken) throw fail(400, "Enter a bot token from BotFather");
  if (!c.channel) throw fail(400, "Enter a Telegram channel");
}

export function save(input) {
  if (typeof input.enabled !== "boolean") throw fail(400, "enabled must be true or false");
  const c = resolve(input, load());
  c.enabled = input.enabled;
  if (c.enabled) requireComplete(c);
  persist(c);
  return publicView(c);
}

export function remove() {
  try {
    fs.rmSync(FILE, { force: true });
  } catch {
    throw fail(500, "Could not remove the Telegram settings on the server");
  }
  return settings();
}

function limitText(text) {
  if (text.length <= 4096) return text;
  let cut = text.slice(0, 4095);
  const last = cut.charCodeAt(cut.length - 1);
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  return `${cut}…`;
}

function describeError(code, data) {
  if (code === 401 || code === 404)
    return "Telegram rejected the bot token. Check the token from BotFather.";
  if (code === 403)
    return "Telegram denied access to the channel. Add the bot as a channel administrator with permission to post messages.";
  if (code === 400)
    return "Telegram rejected the message. Check the channel and make sure the bot is a channel administrator.";
  if (code === 429) {
    const retry = Number(data?.parameters?.retry_after);
    return Number.isFinite(retry) && retry > 0
      ? `Telegram rate limit reached. Try again in ${Math.ceil(retry)} seconds.`
      : "Telegram rate limit reached. Try again later.";
  }
  if (Number.isInteger(code) && code >= 100 && code <= 599) return `Telegram returned an error (HTTP ${code}).`;
  return "Telegram returned an unexpected response.";
}

async function sendOnce(c, text) {
  let res, data;
  try {
    res = await fetch(`https://api.telegram.org/bot${c.botToken}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: c.channel,
        text: limitText(text),
        link_preview_options: { is_disabled: true },
      }),
      redirect: "error",
      signal: AbortSignal.timeout(10000),
    });
    try {
      data = await res.json();
    } catch (e) {
      if (e?.name === "TimeoutError" || e?.name === "AbortError") throw e;
      data = null;
    }
  } catch (e) {
    // Network errors can contain the request URL, which includes the bot token.
    const timeout = e?.name === "TimeoutError" || e?.name === "AbortError";
    throw fail(502, timeout ? "The request to Telegram timed out." : "Could not connect to Telegram.");
  }
  if (res.ok && data?.ok === true) return;
  if (!res.ok || data?.ok === false) {
    const code = !res.ok ? res.status : Number(data.error_code);
    const error = fail(502, describeError(code, data));
    if (code === 429) error.retryAfter = Number(data?.parameters?.retry_after);
    throw error;
  }
  throw fail(502, "Telegram returned an unexpected response.");
}

export async function test(input = {}) {
  const c = resolve(input, load());
  requireComplete(c);
  await sendOnce(c, "Free Chart test message. Telegram notifications are connected to this channel.");
  return { ok: true };
}

export function capture() {
  const c = load();
  return c.enabled && c.botToken && c.channel ? c : null;
}

let queue = Promise.resolve();
let queued = 0;

function stillEnabled() {
  try {
    return Boolean(capture());
  } catch {
    return false;
  }
}

// Deliver in order without holding up alert evaluation or the browser notification.
export function notify(c, event, onResult) {
  const finish = (result) => {
    try {
      onResult(result);
    } catch {
      /* A notification status must not interrupt later alerts. */
    }
  };
  if (queued >= 500) {
    finish("failed: Too many Telegram notifications are waiting to be sent.");
    return;
  }
  queued++;
  const text = `Free Chart — ${event.symbol} (${event.tf})\n${event.text}\n${event.at}`;
  queue = queue
    .then(async () => {
      for (let attempt = 0; ; attempt++) {
        // Respect disabling or removing Telegram while a notification is queued.
        const current = stillEnabled() ? capture() : null;
        if (!current) {
          finish("cancelled");
          return;
        }
        const target = current.botToken === c.botToken ? c : current;
        try {
          await sendOnce(target, text);
          finish("sent");
          return;
        } catch (e) {
          const retry = e?.retryAfter;
          if (attempt < 2 && Number.isFinite(retry) && retry > 0 && retry <= 60) {
            await new Promise((r) => setTimeout(r, retry * 1000));
            continue;
          }
          finish(`failed: ${e?.status ? e.message : "Could not send the Telegram notification."}`);
          return;
        }
      }
    })
    .catch(() => finish("failed: Could not send the Telegram notification."))
    .finally(() => {
      queued--;
    });
}
