import { api, esc } from "./api.js";

export async function openTelegramSettings(app, onChange = () => {}) {
  let initial;
  let loadError = "";
  try {
    initial = await api.get("/api/telegram");
  } catch (e) {
    loadError = e.message || "Could not load Telegram settings.";
    initial = { enabled: false, channel: "", hasToken: false };
  }

  const card = app.modal(
    "Telegram notifications",
    `<form class="tg-form" id="tgForm" autocomplete="off">
      <label class="tg-enable"><input type="checkbox" id="tgEnabled" ${initial.enabled ? "checked" : ""}> Send all triggered alerts to Telegram</label>
      <p class="hint-text">Create a bot with @BotFather in Telegram. Then add the bot to your channel as an administrator with permission to post messages.</p>
      <label class="field" for="tgToken">Bot token
        <input class="in" id="tgToken" type="password" autocomplete="new-password" spellcheck="false" maxlength="221" placeholder="${initial.hasToken ? "Saved — leave blank to keep it" : "Paste the token from BotFather"}">
      </label>
      <p class="hint-text" id="tgTokenHint">${initial.hasToken ? "A bot token is saved on the server. Enter a new token to replace it." : "The bot token is saved only on the server."}</p>
      <label class="field" for="tgChannel">Channel
        <input class="in" id="tgChannel" type="text" autocomplete="off" spellcheck="false" value="${esc(initial.channel)}" placeholder="@my_alerts or -1001234567890">
      </label>
      <p class="hint-text">Use @channelname for a public channel, or the numeric ID (starting with -100) for a private channel.</p>
      <div class="row-flex">
        <button type="button" class="btn" id="tgTest">Send test message</button>
        <span class="hint-text">Tests the values above without saving them.</span>
      </div>
      <div id="tgStatus" class="tg-status" role="status" aria-live="polite"></div>
    </form>`,
    {
      foot: `<button type="button" class="btn danger tg-remove ${initial.hasToken || loadError ? "" : "hidden"}" id="tgRemove">Remove settings</button><button type="button" class="btn" id="tgCancel">Close</button><button type="button" class="btn primary" id="tgSave">Save</button>`,
    },
  );

  const $ = (s) => card.querySelector(s);
  const enabled = $("#tgEnabled");
  const token = $("#tgToken");
  const channel = $("#tgChannel");
  const status = $("#tgStatus");
  const controls = [...card.querySelectorAll("#tgForm input, #tgForm button, .modal-foot button")];
  let busy = false;

  const show = (text, kind = "") => {
    status.textContent = text;
    status.className = `tg-status ${kind}`;
  };
  if (loadError) show(loadError, "err");

  const values = () => {
    const body = { channel: channel.value.trim() };
    if (token.value.trim()) body.botToken = token.value.trim();
    return body;
  };

  async function run(progress, fn) {
    if (busy) return;
    busy = true;
    controls.forEach((el) => (el.disabled = true));
    show(progress);
    try {
      await fn();
    } catch (e) {
      show(e.message || "Something went wrong.", "err");
    } finally {
      busy = false;
      controls.forEach((el) => (el.disabled = false));
    }
  }

  function apply(c) {
    enabled.checked = c.enabled;
    channel.value = c.channel;
    token.value = "";
    token.placeholder = c.hasToken ? "Saved — leave blank to keep it" : "Paste the token from BotFather";
    $("#tgTokenHint").textContent = c.hasToken
      ? "A bot token is saved on the server. Enter a new token to replace it."
      : "The bot token is saved only on the server.";
    $("#tgRemove").classList.toggle("hidden", !c.hasToken);
    onChange();
  }

  $("#tgForm").onsubmit = (e) => {
    e.preventDefault();
    $("#tgSave").click();
  };
  $("#tgSave").onclick = () =>
    run("Saving…", async () => {
      const c = await api.put("/api/telegram", { ...values(), enabled: enabled.checked });
      apply(c);
      show(c.enabled ? "Settings saved. Triggered alerts will be sent to Telegram." : "Settings saved. Telegram notifications are off.");
    });
  $("#tgTest").onclick = () =>
    run("Sending test message…", async () => {
      await api.post("/api/telegram/test", values());
      show("Test message sent to Telegram.", "ok");
    });
  $("#tgRemove").onclick = () =>
    run("Removing…", async () => {
      apply(await api.del("/api/telegram"));
      show("Telegram settings and saved bot token removed.");
    });
  $("#tgCancel").onclick = () => app.closeModal();
}
