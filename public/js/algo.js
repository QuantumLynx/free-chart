// Algo Bot UI tab (Phase 1 MVP: Strategy selector, Feed & Mode badges, Start/Stop, Kill-Switch, live log tail).

const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );

export function initAlgoUI({ app, api }) {
  let pollTimer = null;

  async function render(container) {
    clearInterval(pollTimer);
    let st, logs;
    try {
      [st, logs] = await Promise.all([
        api.get("/api/algo/status"),
        api.get("/api/algo/logs?limit=80"),
      ]);
    } catch (e) {
      container.innerHTML = `<div class="pad down">Failed to load Algo Bot: ${esc(e.message)}</div>`;
      return;
    }

    const activeSym = app.active?.cfg.symbol || st.symbol || "US:AMZN";
    const curSym = st.running ? st.symbol : (st.symbol || activeSym);
    const curTf = st.timeframe || app.active?.cfg.tf || "15m";
    const strats = st.strategies?.length ? st.strategies : [{ id: "ema-cross", name: "EMA Crossover", params: { fast: 9, slow: 21, qty: 1 } }];
    const selStrat = strats.find((s) => s.id === st.strategyId) || strats[0];
    const p = { ...(selStrat.params || {}), ...(st.params || {}) };
    const lim = st.limits || { maxPositionNotional: 25000, maxOpenPositions: 5, dailyLossLimit: 1000 };
    const feedSrc = app.feedMeta?.[curSym]?.source || st.feedSource || "Yahoo";
    const feedMode = app.feedMeta?.[curSym]?.mode || "REST";

    container.innerHTML = `<div class="algo-wrap">
      <div class="algo-head">
        <div class="algo-badges">
          <span class="algo-title">Algo Bot</span>
          <span class="algo-status-pill ${st.running ? "on" : "off"}">${st.running ? "● Running" : "○ Stopped"}</span>
          <span class="feed-badge ${feedMode === "WS" ? "ws" : "rest"}"><span class="feed-dot"></span>${esc(feedSrc)} · ${esc(feedMode)}</span>
          <span class="algo-mode-badge">${esc(st.mode || "INTERNAL_PAPER")}</span>
          ${st.pausedReason ? `<span class="algo-warn">${esc(st.pausedReason)}</span>` : ""}
        </div>
        <div class="algo-actions">
          <button class="btn" id="alBotBt" title="Backtest strategy on historical bars">Backtest</button>
          <button class="btn ${st.running ? "" : "primary"}" id="alBotToggle">${st.running ? "Stop Bot" : "Start Bot"}</button>
          <button class="btn" id="alBotAdd" title="Add/Start as concurrent multi-bot instance">+ Add Bot</button>
          <button class="btn danger" id="alBotKill" title="Stop all bots and close all open positions">Kill Switch</button>
        </div>
      </div>

      <div class="algo-grid">
        <label class="field">Execution Mode
          <select id="alBotMode" ${st.running ? "disabled" : ""}>
            <option value="INTERNAL_PAPER" ${(st.mode || "INTERNAL_PAPER") === "INTERNAL_PAPER" ? "selected" : ""}>INTERNAL_PAPER (Local Sim)</option>
            <option value="ALPACA_PAPER" ${st.mode === "ALPACA_PAPER" ? "selected" : ""}>ALPACA_PAPER (Alpaca Paper)</option>
            <option value="ALPACA_LIVE" ${st.mode === "ALPACA_LIVE" ? "selected" : ""}>ALPACA_LIVE (Real Money)</option>
            <option value="OANDA_PRACTICE" ${st.mode === "OANDA_PRACTICE" ? "selected" : ""}>OANDA_PRACTICE (Forex/Metals)</option>
            <option value="OANDA_LIVE" ${st.mode === "OANDA_LIVE" ? "selected" : ""}>OANDA_LIVE (Real Money FX)</option>
          </select>
        </label>
        <label class="field">Strategy
          <select id="alBotStrat" ${st.running ? "disabled" : ""}>
            ${strats.map((s) => `<option value="${esc(s.id)}" ${s.id === selStrat.id ? "selected" : ""}>${esc(s.name)} (${esc(s.id)})</option>`).join("")}
          </select>
        </label>
        <label class="field">Symbol<input id="alBotSym" value="${esc(curSym)}" ${st.running ? "disabled" : ""}></label>
        <label class="field">Timeframe
          <select id="alBotTf" ${st.running ? "disabled" : ""}>
            ${["1m", "5m", "15m", "1h", "1D"].map((t) => `<option value="${t}" ${t === curTf ? "selected" : ""}>${t}</option>`).join("")}
          </select>
        </label>
        <div id="alBotParams" style="display:contents"></div>
        <label class="field">Max Notional ($)<input id="alBotMaxNot" type="number" min="1" value="${lim.maxPositionNotional}" ${st.running ? "disabled" : ""}></label>
        <label class="field">Max Positions<input id="alBotMaxPos" type="number" min="1" value="${lim.maxOpenPositions}" ${st.running ? "disabled" : ""}></label>
        <label class="field">Daily Loss Limit ($)<input id="alBotDailyLoss" type="number" min="1" value="${lim.dailyLossLimit}" ${st.running ? "disabled" : ""}></label>
        <label class="field">Max Total Exposure ($)<input id="alBotMaxExp" type="number" min="1" value="${st.maxTotalExposure || 50000}"></label>
        <label class="field">Webhook URL (optional)<input id="alBotHook" placeholder="Discord, Slack or Telegram URL" value="${esc(st.webhookUrl || "")}" ${st.running ? "disabled" : ""}></label>
      </div>
      <div id="alBotBtRes"></div>
      ${(st.bots || []).length ? `<div class="algo-bots">
        <div class="algo-log-head"><span>Concurrent Bots (${st.bots.length})</span><span class="muted">Priority WS slots 1–80</span></div>
        ${st.bots.map((b) => `<div class="algo-bot-row">
          <span><b>${esc(b.symbol)}</b> <span class="muted">${esc(b.strategyId)} · ${esc(b.timeframe)} · ${esc(b.mode)}</span></span>
          <span class="algo-status-pill ${b.running ? "on" : "off"}">${b.running ? "Running" : "Stopped"}</span>
          <span class="row-flex" style="gap:4px">
            <button class="btn small" data-btog="${esc(b.id)}" data-brun="${b.running ? "1" : "0"}">${b.running ? "Stop" : "Start"}</button>
            <button class="btn small danger" data-bdel="${esc(b.id)}">×</button>
          </span>
        </div>`).join("")}
      </div>` : ""}

      <div class="algo-log-head">
        <span>Execution Log (<code>data/algo-log.jsonl</code>)</span>
        <span class="muted">Paper Cash: $${Number(st.paper?.cash ?? 100000).toLocaleString(undefined, { maximumFractionDigits: 2 })} · Open Positions: ${Object.keys(st.paper?.positions || {}).length}</span>
      </div>
      <div class="algo-logs" id="alBotLogs">
        ${(logs || []).length
          ? logs.map((l) => `<div class="algo-log-row ${esc(String(l.type || "").toLowerCase())}">
              <span class="algo-log-ts">${esc(new Date(l.ts).toLocaleTimeString())}</span>
              <span class="algo-log-tag">${esc(l.type)}</span>
              <span class="algo-log-msg">${esc(l.symbol || "")} ${l.side ? esc(l.side.toUpperCase()) : l.action ? esc(l.action) : ""} ${l.qty != null ? esc(l.qty) : ""} ${l.price != null ? `@ ${esc(l.price)}` : ""} ${l.reason ? `— ${esc(l.reason)}` : ""}</span>
              ${l.feedSource ? `<span class="muted">${esc(l.feedSource)}</span>` : ""}
            </div>`).join("")
          : '<div class="pad hint-text">No algo events yet. Click <b>Start Bot</b> to evaluate closed bars in INTERNAL_PAPER mode.</div>'}
      </div>
    </div>`;

    const renderParamInputs = (stratId) => {
      const sObj = strats.find((s) => s.id === stratId) || strats[0];
      const sp = sObj?.params || { qty: 1 };
      const box = container.querySelector("#alBotParams");
      if (!box) return;
      box.innerHTML = Object.entries(sp)
        .map(([k, defVal]) => {
          const val = st.strategyId === stratId && st.params?.[k] != null ? st.params[k] : defVal;
          const lbl = k.replace(/([A-Z])/g, " $1").replace(/^./, (c) => c.toUpperCase());
          return `<label class="field">${esc(lbl)}<input data-aparam="${esc(k)}" type="number" step="any" value="${esc(val)}" ${st.running ? "disabled" : ""}></label>`;
        })
        .join("");
    };
    renderParamInputs(selStrat.id);
    container.querySelector("#alBotStrat").onchange = (ev) => {
      renderParamInputs(ev.target.value);
      const picked = strats.find((s) => s.id === ev.target.value);
      if (picked?.timeframe) container.querySelector("#alBotTf").value = picked.timeframe;
    };

    const readFormCfg = () => {
      const params = {};
      container.querySelectorAll("[data-aparam]").forEach((el) => {
        params[el.dataset.aparam] = Number(el.value);
      });
      return {
        mode: container.querySelector("#alBotMode").value,
        strategyId: container.querySelector("#alBotStrat").value,
        symbol: container.querySelector("#alBotSym").value.trim(),
        timeframe: container.querySelector("#alBotTf").value,
        webhookUrl: container.querySelector("#alBotHook").value.trim(),
        maxTotalExposure: Number(container.querySelector("#alBotMaxExp").value) || 50000,
        params,
        limits: {
          maxPositionNotional: Number(container.querySelector("#alBotMaxNot").value) || 25000,
          maxOpenPositions: Number(container.querySelector("#alBotMaxPos").value) || 5,
          dailyLossLimit: Number(container.querySelector("#alBotDailyLoss").value) || 1000,
          maxTotalExposure: Number(container.querySelector("#alBotMaxExp").value) || 50000,
        },
      };
    };

    container.querySelector("#alBotBt").onclick = async () => {
      const cfg = readFormCfg();
      const box = container.querySelector("#alBotBtRes");
      box.innerHTML = `<div class="muted" style="font-size:11px">Running backtest…</div>`;
      try {
        const res = await api.post("/api/algo/backtest", cfg);
        const s = res.stats;
        box.innerHTML = `<div class="algo-bt-bar">
          <span><b>Backtest (${esc(res.strategyId)} · ${esc(res.symbol)} ${esc(res.timeframe)})</b></span>
          <span>Trades: <b>${s.trades}</b></span>
          <span>Win Rate: <b>${s.winRate.toFixed(1)}%</b></span>
          <span class="${s.netPnl >= 0 ? "up" : "down"}">Net PnL: <b>${s.netPnl >= 0 ? "+" : ""}$${s.netPnl.toFixed(2)} (${s.returnPct.toFixed(2)}%)</b></span>
          <span>Max DD: <b>${s.maxDrawdownPct.toFixed(2)}%</b></span>
          ${s.sharpe != null ? `<span>Sharpe: <b>${Number(s.sharpe).toFixed(2)}</b></span>` : ""}
          ${s.buyHoldPct != null ? `<span>Buy & hold: <b>${Number(s.buyHoldPct).toFixed(2)}%</b></span>` : ""}
        </div>`;
      } catch (e) {
        box.innerHTML = `<div class="down" style="font-size:11px">${esc(e.message)}</div>`;
      }
    };

    container.querySelector("#alBotAdd").onclick = async () => {
      const cfg = readFormCfg();
      const isLive = cfg.mode === "ALPACA_LIVE" || cfg.mode === "OANDA_LIVE";
      if (isLive) {
        if (!confirm(`Start concurrent bot in ${cfg.mode} (REAL MONEY)?`)) return;
        cfg.confirmLive = true;
      }
      try {
        await api.post("/api/algo/bots/start", cfg);
        app.toast(`Started bot for ${cfg.symbol} (${cfg.timeframe}).`);
        render(container);
      } catch (e) {
        app.toast(e.message, "err");
      }
    };

    container.querySelectorAll("[data-btog]").forEach((b) => {
      b.onclick = async () => {
        const id = b.dataset.btog;
        if (b.dataset.brun === "1") {
          await api.post("/api/algo/bots/stop", { id });
        } else {
          const bot = (st.bots || []).find((x) => x.id === id);
          const isLive = bot?.mode === "ALPACA_LIVE" || bot?.mode === "OANDA_LIVE";
          if (isLive && !confirm(`Start bot ${bot.symbol} in ${bot.mode} (REAL MONEY)?`)) return;
          await api.post("/api/algo/bots/start", { id, ...(isLive ? { confirmLive: true } : {}) });
        }
        render(container);
      };
    });
    container.querySelectorAll("[data-bdel]").forEach((b) => {
      b.onclick = async () => {
        await api.del(`/api/algo/bots/${encodeURIComponent(b.dataset.bdel)}`);
        render(container);
      };
    });

    container.querySelector("#alBotToggle").onclick = async () => {
      try {
        if (st.running) {
          await api.post("/api/algo/stop", {});
          app.toast("Algo Bot stopped.");
        } else {
          const cfg = readFormCfg();
          const isLive = cfg.mode === "ALPACA_LIVE" || cfg.mode === "OANDA_LIVE";
          if (isLive) {
            if (!confirm(`Switch to ${cfg.mode}? This submits REAL MONEY orders.`)) return;
            cfg.confirmLive = true;
          }
          await api.post("/api/algo/start", cfg);
          app.toast(`Algo Bot started (${cfg.mode}).`);
        }
        render(container);
      } catch (e) {
        app.toast(e.message, "err");
      }
    };

    container.querySelector("#alBotKill").onclick = async () => {
      if (!confirm("Activate Kill Switch? This stops the bot and closes all open paper positions.")) return;
      try {
        const res = await api.post("/api/algo/kill", {});
        app.toast(`Kill Switch executed (${res.closed?.length || 0} position(s) closed).`, "alert");
        render(container);
      } catch (e) {
        app.toast(e.message, "err");
      }
    };

    if (st.running) {
      pollTimer = setInterval(() => {
        if (!document.body.contains(container) || container.closest(".collapsed")) {
          clearInterval(pollTimer);
          return;
        }
        render(container);
      }, 5000);
    }
  }

  return { render };
}
