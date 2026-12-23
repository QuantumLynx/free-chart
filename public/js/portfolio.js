// TradingView-style Portfolio Manager (multi-portfolio, transactions ledger, live holdings & analysis).

const esc = (s) =>
  String(s ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );

const uid = () => "pf" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);

const PF_COL_DEFS = [
  ["exchange", "Exchange", true],
  ["allocation", "Allocation", true],
  ["qty", "Qty", true],
  ["avgPrice", "Avg price", false],
  ["lastPrice", "Last price", false],
  ["invested", "Invested", false],
  ["value", "Value", true],
  ["unrealized", "Unrealized gain", true],
  ["unrealizedPct", "Unrealized gain %", false],
  ["daily", "Daily gain", true],
  ["dailyPct", "Daily gain %", false],
  ["dividend", "Total dividend", false],
  ["commission", "Commission", false],
  ["totalGain", "Total gain", false],
  ["totalGainPct", "Total gain %", false],
];

export function defaultPortfolioCols() {
  return Object.fromEntries(PF_COL_DEFS.map(([k, , def]) => [k, def]));
}

export function ensurePortfolios(state) {
  if (!Array.isArray(state.portfolios) || !state.portfolios.length) {
    state.portfolios = [
      {
        id: uid(),
        name: "My Portfolio",
        note: "",
        currency: "USD",
        transactions: [],
      },
    ];
  }
  if (!state.activePortfolio || !state.portfolios.some((p) => p.id === state.activePortfolio)) {
    state.activePortfolio = state.portfolios[0].id;
  }
  return state.portfolios.find((p) => p.id === state.activePortfolio);
}

/** Compute holdings, cash, realized gain, dividends, and equity history from transactions + live quotes. */
export function computePortfolio(pf, quotes = {}) {
  const pos = new Map(); // sym -> { qty, costBasis, realized, dividends, commission }
  let cash = 0;
  let realizedTotal = 0;
  let divTotal = 0;
  let commTotal = 0;

  const txs = [...(pf.transactions || [])].sort((a, b) =>
    String(a.date || "").localeCompare(String(b.date || "")),
  );

  const getPos = (sym) => {
    if (!pos.has(sym)) pos.set(sym, { symbol: sym, qty: 0, costBasis: 0, realized: 0, dividends: 0, commission: 0 });
    return pos.get(sym);
  };

  for (const tx of txs) {
    const qty = Number(tx.qty) || 0;
    const price = Number(tx.price) || 0;
    const comm = Number(tx.commission) || 0;
    const amt = Number(tx.amount) || 0;
    commTotal += comm;

    if (tx.type === "deposit" || tx.type === "income") {
      cash += amt;
    } else if (tx.type === "withdrawal" || tx.type === "tax") {
      cash -= amt;
    } else if (tx.type === "dividend" && tx.symbol) {
      const p = getPos(tx.symbol);
      p.dividends += amt;
      divTotal += amt;
      cash += amt;
    } else if (tx.type === "reward" && tx.symbol) {
      const p = getPos(tx.symbol);
      p.qty += qty;
    } else if (tx.type === "split" && tx.symbol) {
      const p = getPos(tx.symbol);
      const [num, den] = String(tx.ratio || "2:1").split(":").map(Number);
      if (num > 0 && den > 0) p.qty = p.qty * (num / den);
    } else if (tx.type === "buy" && tx.symbol) {
      const p = getPos(tx.symbol);
      p.qty += qty;
      p.costBasis += qty * price + comm;
      p.commission += comm;
      cash -= qty * price + comm;
    } else if (tx.type === "sell" && tx.symbol) {
      const p = getPos(tx.symbol);
      const sellQty = Math.min(qty, p.qty > 0 ? p.qty : qty);
      const avg = p.qty > 0 ? p.costBasis / p.qty : 0;
      const basisSold = avg * sellQty;
      const proceeds = qty * price - comm;
      const gain = proceeds - basisSold;
      p.realized += gain;
      realizedTotal += gain;
      p.qty = Math.max(0, p.qty - qty);
      p.costBasis = Math.max(0, p.costBasis - basisSold);
      p.commission += comm;
      cash += proceeds;
    }
  }

  const holdings = [];
  let holdingsValue = 0;
  let totalInvested = 0;
  let dailyGainTotal = 0;
  let prevHoldingsValue = 0;

  for (const p of pos.values()) {
    if (p.qty <= 1e-8) continue;
    const q = quotes[p.symbol] || {};
    const avgPrice = p.qty > 0 ? p.costBasis / p.qty : 0;
    const lastPrice = q.prePrice ?? q.price ?? avgPrice;
    const value = p.qty * lastPrice;
    const invested = p.costBasis;
    const unrealized = value - invested;
    const unrealizedPct = invested > 0 ? (unrealized / invested) * 100 : 0;
    const chgPct = q.prePrice != null ? (q.preChangePct ?? 0) : (q.changePct ?? 0);
    const prevPrice =
      q.prePrice != null && q.price
        ? q.price
        : chgPct !== -100
          ? lastPrice / (1 + chgPct / 100)
          : lastPrice;
    const daily = p.qty * (lastPrice - prevPrice);
    const totalGain = unrealized + p.realized + p.dividends - p.commission;
    const totalGainPct = invested > 0 ? (totalGain / invested) * 100 : 0;

    holdingsValue += value;
    totalInvested += invested;
    dailyGainTotal += daily;
    prevHoldingsValue += p.qty * prevPrice;

    holdings.push({
      ...p,
      avgPrice,
      lastPrice,
      value,
      invested,
      unrealized,
      unrealizedPct,
      daily,
      dailyPct: chgPct,
      totalGain,
      totalGainPct,
    });
  }

  const totalValue = holdingsValue + cash;
  for (const h of holdings) {
    h.allocation = holdingsValue > 0 ? (h.value / holdingsValue) * 100 : 0;
  }

  const unrealizedTotal = holdingsValue - totalInvested;
  const unrealizedPct = totalInvested > 0 ? (unrealizedTotal / totalInvested) * 100 : 0;
  const dailyPct = prevHoldingsValue > 0 ? (dailyGainTotal / prevHoldingsValue) * 100 : 0;
  const totalGain = unrealizedTotal + realizedTotal + divTotal;
  const totalGainPct = totalInvested > 0 ? (totalGain / totalInvested) * 100 : 0;

  return {
    holdings,
    cash,
    holdingsValue,
    totalValue,
    totalInvested,
    unrealizedTotal,
    unrealizedPct,
    dailyGainTotal,
    dailyPct,
    realizedTotal,
    divTotal,
    commTotal,
    totalGain,
    totalGainPct,
  };
}

export function initPortfolioUI({ app, api, ticker, exchange, fmtPrice, fmtNum, fmtPct }) {
  let subTab = "holdings"; // holdings | transactions | analysis
  let viewMode = "position"; // position | price | performance
  let sortCol = "allocation";
  let sortDir = -1;
  let searchFilter = "";
  let cachedQuotes = {};

  function buildEquitySvg(pf, stats) {
    const txs = [...(pf.transactions || [])].sort((a, b) => String(a.date || "").localeCompare(String(b.date || "")));
    if (!txs.length) return "";
    // Build cumulative invested/value curve across transaction dates + current totalValue
    const pts = [];
    let running = 0;
    for (const tx of txs) {
      if (tx.type === "buy") running += (Number(tx.price) || 0) * (Number(tx.qty) || 0);
      else if (tx.type === "sell") running -= (Number(tx.price) || 0) * (Number(tx.qty) || 0);
      else if (tx.type === "deposit" || tx.type === "income" || tx.type === "dividend") running += Number(tx.amount) || 0;
      else if (tx.type === "withdrawal" || tx.type === "tax") running -= Number(tx.amount) || 0;
      pts.push(Math.max(0, running));
    }
    pts.push(Math.max(0, stats.totalValue));
    if (pts.length < 2) pts.unshift(pts[0]);
    const w = 800, h = 92;
    const min = Math.min(...pts), max = Math.max(...pts);
    const span = max - min || 1;
    const coords = pts.map((v, i) => [
      (i / (pts.length - 1)) * w,
      h - 8 - ((v - min) / span) * (h - 18),
    ]);
    const lineD = coords.map(([x, y], i) => `${i === 0 ? "M" : "L"}${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
    const areaD = `${lineD} L${w},${h} L0,${h} Z`;
    const up = stats.totalGain >= 0;
    const stroke = up ? "var(--up)" : "var(--down)";
    return `<div class="pf-chart-wrap"><svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" class="pf-chart-svg">
      <defs><linearGradient id="pfGrad" x1="0" y1="0" x2="0" y2="1"><stop offset="0%" stop-color="${stroke}" stop-opacity="0.22"/><stop offset="100%" stop-color="${stroke}" stop-opacity="0"/></linearGradient></defs>
      <path d="${areaD}" fill="url(#pfGrad)"/>
      <path d="${lineD}" fill="none" stroke="${stroke}" stroke-width="2" vector-effect="non-scaling-stroke"/>
    </svg></div>`;
  }

  const fmtMoney = (v, sign = false) => {
    if (v == null || !Number.isFinite(v)) return "—";
    const s = sign && v > 0 ? "+" : v < 0 ? "−" : "";
    const abs = Math.abs(v);
    if (abs >= 1e6) return `${s}${fmtNum(abs)}`;
    if (abs >= 1e4) return `${s}${(abs / 1e3).toFixed(2)}K`;
    return `${s}${abs.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  };

  function openTradeModal(pf, side = "buy", presetSym = "", onDone) {
    const today = new Date().toISOString().slice(0, 10);
    const card = app.modal(
      "Add transaction",
      `<div class="pf-side-seg">
        <button type="button" class="pf-sbtn sell ${side === "sell" ? "on" : ""}" data-s="sell">Sell</button>
        <button type="button" class="pf-sbtn buy ${side === "buy" ? "on" : ""}" data-s="buy">Buy</button>
      </div>
      <div class="form-grid" style="margin-top:10px">
        <label class="field" style="grid-column:1/-1">Symbol
          <div class="wl-add-wrap"><input class="in" id="pfSym" placeholder="Search symbol (e.g. AAPL, US:AMD)" value="${esc(presetSym)}" autocomplete="off"><div class="wl-drop hidden" id="pfSymDrop"></div></div>
        </label>
        <label class="field">Date<input id="pfDate" type="date" value="${today}"></label>
        <label class="field">Price<input id="pfPrice" type="number" step="any" placeholder="0.00"></label>
        <label class="field">Quantity<input id="pfQty" type="number" step="any" value="1"></label>
        <label class="field">Commission<input id="pfComm" type="number" step="any" value="0"></label>
        <label class="field" style="grid-column:1/-1">Notes<textarea id="pfNotes" rows="2" maxlength="128" placeholder="Some comments"></textarea></label>
      </div>
      <div class="pf-total-bar"><span>Total</span><b id="pfTotal">0.00</b></div>`,
      {
        foot: '<button class="btn" data-cancel>Cancel</button><button class="btn" data-more>Save and add more</button><button class="btn primary" data-ok>Save</button>',
      },
    );
    let curSide = side;
    let resolvedSym = presetSym;
    card.querySelectorAll("[data-s]").forEach((b) => {
      b.onclick = () => {
        curSide = b.dataset.s;
        card.querySelectorAll("[data-s]").forEach((x) => x.classList.toggle("on", x === b));
      };
    });
    const symIn = card.querySelector("#pfSym");
    const drop = card.querySelector("#pfSymDrop");
    const pxIn = card.querySelector("#pfPrice");
    const qtyIn = card.querySelector("#pfQty");
    const commIn = card.querySelector("#pfComm");
    const totEl = card.querySelector("#pfTotal");
    const updateTot = () => {
      const t = (Number(pxIn.value) || 0) * (Number(qtyIn.value) || 0) + (curSide === "buy" ? (Number(commIn.value) || 0) : -(Number(commIn.value) || 0));
      totEl.textContent = fmtMoney(t);
    };
    pxIn.oninput = qtyIn.oninput = commIn.oninput = updateTot;

    let timer;
    symIn.oninput = () => {
      resolvedSym = symIn.value.trim().toUpperCase();
      clearTimeout(timer);
      const q = symIn.value.trim();
      if (!q) return drop.classList.add("hidden");
      timer = setTimeout(async () => {
        try {
          const res = await api.search(q);
          drop.innerHTML = res.slice(0, 8).map((r) => `<div class="item" data-sym="${esc(r.symbol)}"><span><b>${esc(ticker(r.symbol))}</b> <span class="muted">${esc(r.name || "")}</span></span><span class="meta">${esc(r.exchange || "")}</span></div>`).join("");
          drop.classList.toggle("hidden", !res.length);
        } catch { drop.classList.add("hidden"); }
      }, 180);
    };
    drop.onmousedown = async (e) => {
      e.preventDefault();
      const item = e.target.closest("[data-sym]");
      if (!item) return;
      resolvedSym = item.dataset.sym;
      symIn.value = resolvedSym;
      drop.classList.add("hidden");
      if (!pxIn.value) {
        try {
          const q = await api.quotes([resolvedSym]);
          if (q[resolvedSym]?.price) { pxIn.value = q[resolvedSym].price; updateTot(); }
        } catch { /* ignore */ }
      }
    };
    symIn.onblur = () => setTimeout(() => drop.classList.add("hidden"), 150);

    const saveTx = async (addMore) => {
      let sym = resolvedSym || symIn.value.trim();
      if (!sym) return app.toast("Choose a symbol.", "err");
      if (!sym.includes(":")) {
        try { const r = await api.get(`/api/resolve?symbol=${encodeURIComponent(sym)}`); sym = r.id; } catch { sym = `US:${sym.toUpperCase()}`; }
      }
      const price = Number(pxIn.value);
      const qty = Number(qtyIn.value);
      if (!(price > 0) || !(qty > 0)) return app.toast("Enter valid price and quantity.", "err");
      pf.transactions.push({
        id: uid(),
        type: curSide,
        symbol: sym,
        date: card.querySelector("#pfDate").value || today,
        price,
        qty,
        commission: Number(commIn.value) || 0,
        notes: card.querySelector("#pfNotes").value.trim(),
      });
      app.persist();
      onDone();
      if (addMore) {
        pxIn.value = "";
        qtyIn.value = "1";
        card.querySelector("#pfNotes").value = "";
        updateTot();
        app.toast("Transaction saved.");
      } else {
        app.closeModal();
        app.toast("Transaction added.");
      }
    };
    card.querySelector("[data-cancel]").onclick = () => app.closeModal();
    card.querySelector("[data-ok]").onclick = () => saveTx(false);
    card.querySelector("[data-more]").onclick = () => saveTx(true);
  }

  function openSimpleModal(pf, kind, onDone) {
    const today = new Date().toISOString().slice(0, 10);
    const titles = { split: "Add split", dividend: "Add dividends", reward: "Add reward" };
    const extraField = kind === "split"
      ? `<label class="field">Ratio<input id="pfExtra" value="2:1" placeholder="2:1"></label>`
      : kind === "dividend"
        ? `<label class="field">Total dividend<input id="pfExtra" type="number" step="any" value="0.00"></label>`
        : `<label class="field">Quantity<input id="pfExtra" type="number" step="any" value="1"></label>`;
    const heldSyms = [...new Set(pf.transactions.map((t) => t.symbol).filter(Boolean))];
    const dl = heldSyms.map((s) => `<option value="${esc(s)}">`).join("");
    const card = app.modal(
      titles[kind],
      `<div class="form-grid">
        <label class="field" style="grid-column:1/-1">Symbol<input id="pfSym" list="pfSymList" placeholder="Choose symbol (e.g. US:AAPL)"><datalist id="pfSymList">${dl}</datalist></label>
        <label class="field">Date<input id="pfDate" type="date" value="${today}"></label>
        ${extraField}
        <label class="field" style="grid-column:1/-1">Notes<textarea id="pfNotes" rows="2" maxlength="128" placeholder="Some comments"></textarea></label>
      </div>`,
      { foot: '<button class="btn" data-cancel>Cancel</button><button class="btn primary" data-ok>Save</button>' },
    );
    card.querySelector("[data-cancel]").onclick = () => app.closeModal();
    card.querySelector("[data-ok]").onclick = () => {
      let sym = card.querySelector("#pfSym").value.trim().toUpperCase();
      if (!sym) return app.toast("Choose a symbol.", "err");
      if (!sym.includes(":")) sym = `US:${sym}`;
      const val = card.querySelector("#pfExtra").value.trim();
      const tx = {
        id: uid(),
        type: kind,
        symbol: sym,
        date: card.querySelector("#pfDate").value || today,
        notes: card.querySelector("#pfNotes").value.trim(),
      };
      if (kind === "split") tx.ratio = val || "2:1";
      else if (kind === "dividend") tx.amount = Number(val) || 0;
      else tx.qty = Number(val) || 0;
      pf.transactions.push(tx);
      app.persist();
      app.closeModal();
      onDone();
      app.toast("Saved.");
    };
  }

  function openCashModal(pf, defaultType = "deposit", onDone) {
    const today = new Date().toISOString().slice(0, 10);
    const card = app.modal(
      "Add cash transaction",
      `<div class="form-grid">
        <label class="field">Type<select id="pfCashType">
          <option value="deposit" ${defaultType === "deposit" ? "selected" : ""}>Deposit</option>
          <option value="withdrawal" ${defaultType === "withdrawal" ? "selected" : ""}>Withdrawal</option>
          <option value="income" ${defaultType === "income" ? "selected" : ""}>Income</option>
          <option value="tax" ${defaultType === "tax" ? "selected" : ""}>Taxes and fees</option>
        </select></label>
        <label class="field">Date<input id="pfDate" type="date" value="${today}"></label>
        <label class="field">Amount<input id="pfAmt" type="number" step="any" placeholder="0.00"></label>
        <label class="field">Currency<input value="${esc(pf.currency || "USD")}" disabled></label>
        <label class="field" style="grid-column:1/-1">Notes<textarea id="pfNotes" rows="2" maxlength="128" placeholder="Some comments"></textarea></label>
      </div>`,
      { foot: '<button class="btn" data-cancel>Cancel</button><button class="btn primary" data-ok>Save</button>' },
    );
    card.querySelector("[data-cancel]").onclick = () => app.closeModal();
    card.querySelector("[data-ok]").onclick = () => {
      const amount = Number(card.querySelector("#pfAmt").value);
      if (!(amount > 0)) return app.toast("Enter a positive amount.", "err");
      pf.transactions.push({
        id: uid(),
        type: card.querySelector("#pfCashType").value,
        date: card.querySelector("#pfDate").value || today,
        amount,
        currency: pf.currency || "USD",
        notes: card.querySelector("#pfNotes").value.trim(),
      });
      app.persist();
      app.closeModal();
      onDone();
      app.toast("Cash transaction added.");
    };
  }

  async function render(container) {
    const pf = ensurePortfolios(app.state);
    const syms = [...new Set(pf.transactions.map((t) => t.symbol).filter(Boolean))];
    if (syms.length) {
      try {
        cachedQuotes = await api.quotes(syms);
      } catch { /* use cached */ }
    }
    const stats = computePortfolio(pf, cachedQuotes);
    const cols = { ...defaultPortfolioCols(), ...(app.state.pfCols || {}) };

    const upCls = (v) => (v >= 0 ? "up" : "down");

    container.innerHTML = `<div class="pf-wrap">
      <div class="pf-top">
        <div class="pf-top-l">
          <div class="pf-title-row">
            <button class="pf-switcher" id="pfSwitchBtn">${esc(pf.name)} ▾</button>
            <button class="pf-note-btn" id="pfNoteBtn" title="Edit portfolio description">${esc(pf.note || "Add description")} ✎</button>
          </div>
        </div>
        <div class="pf-top-r">
          <button class="btn primary" id="pfAddBtn">Add ▾</button>
          <input type="file" id="pfCsvIn" accept=".csv,.txt" style="display:none">
        </div>
      </div>
      <div class="pf-hero">
        <span class="pf-hero-val">${fmtMoney(stats.totalValue)}</span>
        <span class="pf-hero-cur">${esc(pf.currency || "USD")}</span>
        <span class="pf-hero-chg ${upCls(stats.totalGain)}">${fmtMoney(stats.totalGain, true)} (${fmtPct(stats.totalGainPct)})</span>
      </div>
      ${buildEquitySvg(pf, stats)}

      <div class="pf-cards">
        <div class="pf-card"><div class="pf-card-lbl">Cash</div><div class="pf-card-val">${fmtMoney(stats.cash)} <span class="muted">${esc(pf.currency || "USD")}</span></div></div>
        <div class="pf-card"><div class="pf-card-lbl">Unrealized gain</div><div class="pf-card-val ${upCls(stats.unrealizedTotal)}">${fmtMoney(stats.unrealizedTotal, true)} <span class="pf-cur-sm">${esc(pf.currency || "USD")}</span> <span class="pf-sub">${fmtPct(stats.unrealizedPct)}</span></div><div class="pf-card-sub">Last day <span class="${upCls(stats.dailyGainTotal)}">${fmtMoney(stats.dailyGainTotal, true)} ${fmtPct(stats.dailyPct)}</span></div></div>
        <div class="pf-card"><div class="pf-card-lbl">Realized gain</div><div class="pf-card-val ${upCls(stats.realizedTotal)}">${fmtMoney(stats.realizedTotal, true)} <span class="pf-cur-sm">${esc(pf.currency || "USD")}</span></div><div class="pf-card-sub">Total dividends ${fmtMoney(stats.divTotal)} ${esc(pf.currency || "USD")}</div></div>
        <div class="pf-card"><div class="pf-card-lbl">Total gain</div><div class="pf-card-val ${upCls(stats.totalGain)}">${fmtMoney(stats.totalGain, true)} <span class="pf-cur-sm">${esc(pf.currency || "USD")}</span> <span class="pf-sub">${fmtPct(stats.totalGainPct)}</span></div><div class="pf-card-sub">Invested ${fmtMoney(stats.totalInvested)} ${esc(pf.currency || "USD")}</div></div>
      </div>

      <div class="pf-tabs-row">
        <div class="pf-subtabs">
          <button class="pf-subtab ${subTab === "holdings" ? "on" : ""}" data-ptab="holdings">Holdings</button>
          <button class="pf-subtab ${subTab === "transactions" ? "on" : ""}" data-ptab="transactions">Transactions</button>
          <button class="pf-subtab ${subTab === "analysis" ? "on" : ""}" data-ptab="analysis">Analysis</button>
        </div>
      </div>
      ${subTab === "holdings" ? `<div class="pf-view-row">
        <div class="pf-view-pills">
          <button class="pf-vpill ${viewMode === "position" ? "on" : ""}" data-vmode="position">Position</button>
          <button class="pf-vpill ${viewMode === "price" ? "on" : ""}" data-vmode="price">Price</button>
          <button class="pf-vpill ${viewMode === "performance" ? "on" : ""}" data-vmode="performance">Performance</button>
        </div>
        <div class="pf-tools">
          <input class="in pf-search" id="pfSearch" placeholder="🔍 Symbol…" value="${esc(searchFilter)}">
          <button class="pf-col-icon" id="pfColsBtn" title="Customize columns">⫴</button>
        </div>
      </div>` : ""}
      <div class="pf-body" id="pfBody"></div>
    </div>`;

    const rerender = () => render(container);

    // Portfolio switcher menu
    container.querySelector("#pfSwitchBtn").onclick = (e) => {
      document.querySelector(".chart-ctx")?.remove();
      const r = e.currentTarget.getBoundingClientRect();
      const menu = document.createElement("div");
      menu.className = "chart-ctx";
      menu.style.minWidth = "210px";
      menu.style.left = `${r.left}px`;
      menu.style.top = `${r.bottom + 4}px`;
      menu.innerHTML = `${app.state.portfolios.map((x) => `<button data-pid="${esc(x.id)}" class="${x.id === pf.id ? "active" : ""}">${esc(x.name)} (${x.transactions.length})</button>`).join("")}
        <div class="ctx-sep"></div>
        <button data-pact="new">+ Create portfolio…</button>
        <button data-pact="rename">Rename portfolio…</button>
        <button data-pact="clear" style="color:var(--down)">Clear all transactions</button>
        ${app.state.portfolios.length > 1 ? '<button data-pact="del" style="color:var(--down)">Delete portfolio</button>' : ""}`;
      document.body.appendChild(menu);
      const close = () => { menu.remove(); window.removeEventListener("mousedown", onOut, true); };
      const onOut = (ev) => { if (!menu.contains(ev.target)) close(); };
      window.addEventListener("mousedown", onOut, true);
      menu.onclick = (ev) => {
        const pid = ev.target.closest("[data-pid]")?.dataset.pid;
        const pact = ev.target.closest("[data-pact]")?.dataset.pact;
        close();
        if (pid) { app.state.activePortfolio = pid; app.persist(); rerender(); }
        else if (pact === "new") {
          const n = prompt("New portfolio name:")?.trim();
          if (!n) return;
          const np = { id: uid(), name: n, note: "", currency: "USD", transactions: [] };
          app.state.portfolios.push(np);
          app.state.activePortfolio = np.id;
          app.persist();
          rerender();
        } else if (pact === "rename") {
          const n = prompt("Rename portfolio:", pf.name)?.trim();
          if (!n) return;
          pf.name = n;
          app.persist();
          rerender();
        } else if (pact === "clear") {
          if (!confirm(`Clear all ${pf.transactions.length} transactions in "${pf.name}"?`)) return;
          pf.transactions = [];
          app.persist();
          rerender();
        } else if (pact === "del") {
          if (!confirm(`Delete portfolio "${pf.name}"?`)) return;
          app.state.portfolios = app.state.portfolios.filter((x) => x.id !== pf.id);
          ensurePortfolios(app.state);
          app.persist();
          rerender();
        }
      };
    };

    container.querySelector("#pfNoteBtn").onclick = () => {
      const n = prompt("Portfolio description:", pf.note || "");
      if (n == null) return;
      pf.note = n.trim();
      app.persist();
      rerender();
    };

    // Add ▾ menu (Trade, Split, Dividends, Reward, Cash movement, From file, From Paper Trading)
    container.querySelector("#pfAddBtn").onclick = (e) => {
      document.querySelector(".chart-ctx")?.remove();
      const r = e.currentTarget.getBoundingClientRect();
      const menu = document.createElement("div");
      menu.className = "chart-ctx";
      menu.style.minWidth = "210px";
      menu.style.left = `${Math.max(8, r.right - 210)}px`;
      menu.style.top = `${r.bottom + 4}px`;
      menu.innerHTML = `<div class="wl-menu-sec">Add manually</div>
        <button data-add="buy">Trade (Buy / Sell)…</button>
        <button data-add="split">Split…</button>
        <button data-add="dividend">Dividends…</button>
        <button data-add="reward">Reward…</button>
        <div class="ctx-sep"></div>
        <div class="wl-menu-sec">Cash movement</div>
        <button data-cash="deposit">Deposit…</button>
        <button data-cash="income">Income…</button>
        <button data-cash="withdrawal">Withdrawal…</button>
        <button data-cash="tax">Taxes and fees…</button>
        <div class="ctx-sep"></div>
        <div class="wl-menu-sec">Upload in bulk</div>
        <button data-bulk="csv">From file (.csv)…</button>
        <button data-bulk="paper">From Paper Trading…</button>`;
      document.body.appendChild(menu);
      const close = () => { menu.remove(); window.removeEventListener("mousedown", onOut, true); };
      const onOut = (ev) => { if (!menu.contains(ev.target)) close(); };
      window.addEventListener("mousedown", onOut, true);
      menu.onclick = (ev) => {
        const add = ev.target.closest("[data-add]")?.dataset.add;
        const cash = ev.target.closest("[data-cash]")?.dataset.cash;
        const bulk = ev.target.closest("[data-bulk]")?.dataset.bulk;
        close();
        if (add === "buy") openTradeModal(pf, "buy", "", rerender);
        else if (add) openSimpleModal(pf, add, rerender);
        else if (cash) openCashModal(pf, cash, rerender);
        else if (bulk === "csv") container.querySelector("#pfCsvIn").click();
        else if (bulk === "paper") {
          const paper = app.state.paper;
          const pos = Object.entries(paper?.positions || {});
          if (!pos.length) return app.toast("No open positions in Paper Trading.", "err");
          const today = new Date().toISOString().slice(0, 10);
          for (const [sym, p] of pos) {
            if (p.qty > 0) pf.transactions.push({ id: uid(), type: "buy", symbol: sym, date: today, price: p.avg || 0, qty: p.qty, commission: 0, notes: "Imported from Paper Trading" });
          }
          app.persist();
          rerender();
          app.toast(`Imported ${pos.length} position(s) from Paper Trading.`);
        }
      };
    };

    container.querySelector("#pfCsvIn").onchange = async (e) => {
      const f = e.target.files?.[0];
      if (!f) return;
      const text = await f.text();
      const splitCsv = (line) => {
        const out = [];
        let cur = "", q = false;
        for (let i = 0; i < line.length; i++) {
          const ch = line[i];
          if (ch === '"') q = !q;
          else if (ch === "," && !q) { out.push(cur.trim()); cur = ""; }
          else cur += ch;
        }
        out.push(cur.trim());
        return out;
      };
      const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (!lines.length) return;
      const first = splitCsv(lines[0]);
      const hasHdr = first.some((c) => /^(ticker|symbol|transaction|side|shares|qty|quantity|cost|avg\.?\s*cost|total\s*cost|price)$/i.test(c));
      const hdr = hasHdr ? first.map((c) => c.toLowerCase()) : null;
      const idxOf = (...names) => {
        if (!hdr) return -1;
        for (const n of names) {
          const i = hdr.indexOf(n);
          if (i >= 0) return i;
        }
        return -1;
      };
      const numOf = (v) => Number(String(v ?? "").replace(/[$,%\s]/g, "")) || 0;
      const today = new Date().toISOString().slice(0, 10);
      let added = 0;
      let buyCostTotal = 0;
      let hasExplicitDeposit = false;
      const imported = [];
      for (const line of lines.slice(hasHdr ? 1 : 0)) {
        const parts = splitCsv(line);
        const rawSym = (hdr ? parts[idxOf("ticker", "symbol")] : parts[0]) || "";
        const symUpper = rawSym.trim().toUpperCase();
        if (!symUpper || symUpper.startsWith("SUMMARY")) continue;
        if (symUpper === "$CASH" || symUpper === "CASH") {
          const amt = Math.abs(numOf(hdr ? parts[idxOf("market value", "total cost", "amount", "value", "price")] : parts[3]));
          if (amt > 0) {
            imported.push({ id: uid(), type: "deposit", date: today, amount: amt, currency: pf.currency || "USD", notes: "Cash balance (CSV)" });
            hasExplicitDeposit = true;
            added++;
          }
          continue;
        }
        const sym = symUpper.includes(":") ? symUpper : `US:${symUpper}`;
        const rawType = hdr ? (parts[idxOf("transaction", "side", "type")] || "buy") : (parts[1] || "buy");
        const typeLow = rawType.toLowerCase();
        const type = typeLow.includes("sell") ? "sell" : typeLow.includes("div") ? "dividend" : typeLow.includes("dep") ? "deposit" : "buy";
        const rawDate = (hdr ? parts[idxOf("date")] : parts[2]) || "";
        const mdy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(rawDate.trim());
        const parsedDate = mdy
          ? `${mdy[3]}-${mdy[1].padStart(2, "0")}-${mdy[2].padStart(2, "0")}`
          : /^\d{4}-\d{2}-\d{2}$/.test(rawDate.trim())
            ? rawDate.trim()
            : rawDate && !Number.isNaN(Date.parse(rawDate))
              ? new Date(rawDate).toISOString().slice(0, 10)
              : today;
        const qtyIdx = idxOf("shares", "qty", "quantity");
        const qty = Math.abs(numOf(hdr ? (qtyIdx >= 0 ? parts[qtyIdx] : 0) : parts[4]));
        const perShareIdx = idxOf("avg. cost", "avg cost", "cost/share", "cost per share", "avg price", "buy price", "cost");
        const totCostIdx = idxOf("total cost", "cost basis");
        let price = Math.abs(numOf(hdr ? (perShareIdx >= 0 ? parts[perShareIdx] : 0) : parts[3]));
        if (!(price > 0) && hdr && totCostIdx >= 0 && qty > 0) {
          price = Math.abs(numOf(parts[totCostIdx])) / qty;
        }
        if (!(price > 0) && hdr) {
          const pIdx = idxOf("price");
          if (pIdx >= 0) price = Math.abs(numOf(parts[pIdx]));
        }
        const commIdx = idxOf("commission", "fee");
        const commission = Math.abs(numOf(hdr ? (commIdx >= 0 ? parts[commIdx] : 0) : parts[5]));
        if (qty > 0 && price > 0) {
          imported.push({ id: uid(), type, symbol: sym, date: parsedDate, price, qty, commission, notes: "CSV import" });
          if (type === "buy") buyCostTotal += qty * price + commission;
          added++;
        }
      }
      // If importing holdings/buys without deposit rows covering the cost, fund the buys so cash doesn't go negative.
      if (buyCostTotal > 0 && (!hasExplicitDeposit || imported.some((x) => x.notes === "Cash balance (CSV)"))) {
        pf.transactions.push({ id: uid(), type: "deposit", date: today, amount: Number(buyCostTotal.toFixed(2)), currency: pf.currency || "USD", notes: "Initial funding for CSV positions" });
      }
      for (const tx of imported) pf.transactions.push(tx);
      e.target.value = "";
      app.persist();
      rerender();
      app.toast(`Imported ${added} item(s).`);
    };

    container.querySelectorAll("[data-ptab]").forEach((b) => {
      b.onclick = () => { subTab = b.dataset.ptab; rerender(); };
    });
    container.querySelectorAll("[data-vmode]").forEach((b) => {
      b.onclick = () => { viewMode = b.dataset.vmode; rerender(); };
    });

    const body = container.querySelector("#pfBody");

    if (subTab === "holdings") {
      const sIn = container.querySelector("#pfSearch");
      if (sIn) sIn.oninput = () => { searchFilter = sIn.value; renderHoldings(); };
      container.querySelector("#pfColsBtn").onclick = (ev) => {
        ev.stopPropagation();
        const existing = container.querySelector(".pf-col-pop");
        if (existing) { existing.remove(); return; }
        const pop = document.createElement("div");
        pop.className = "pf-col-pop";
        pop.innerHTML = `<div class="pf-col-pop-h">CUSTOMIZE COLUMNS</div>
          ${PF_COL_DEFS.map(([k, lbl]) => `<label class="wl-col-opt"><input type="checkbox" data-pcol="${k}" ${cols[k] ? "checked" : ""}><span>${esc(lbl)}</span></label>`).join("")}`;
        container.querySelector(".pf-tools").appendChild(pop);
        const close = (e2) => {
          if (e2 && (pop.contains(e2.target) || e2.target.closest("#pfColsBtn"))) return;
          pop.remove();
          window.removeEventListener("mousedown", close, true);
        };
        window.addEventListener("mousedown", close, true);
        pop.querySelectorAll("[data-pcol]").forEach((cb) => {
          cb.onchange = () => {
            app.state.pfCols = { ...defaultPortfolioCols(), ...(app.state.pfCols || {}), [cb.dataset.pcol]: cb.checked };
            cols[cb.dataset.pcol] = cb.checked;
            app.persist();
            renderHoldings();
          };
        });
      };

      const badgeColors = ["#2962ff", "#26a69a", "#ef5350", "#f59e0b", "#ab47bc", "#00bcd4", "#ec4899"];
      const badgeCol = (s) => {
        let h = 0;
        for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
        return badgeColors[Math.abs(h) % badgeColors.length];
      };

      const renderHoldings = () => {
        const q = searchFilter.trim().toLowerCase();
        let list = stats.holdings.filter((h) => !q || ticker(h.symbol).toLowerCase().includes(q));
        list.sort((a, b) => sortDir * ((a[sortCol] ?? 0) - (b[sortCol] ?? 0)));
        if (!list.length) {
          body.innerHTML = `<div class="pad hint-text">No holdings yet. Click <b>Add ▾ → Trade</b> or <b>From file (.csv)…</b> to add holdings.</div>`;
          return;
        }
        const curCode = esc(pf.currency || "USD");
        const activeCols = viewMode === "price"
          ? { ...cols, avgPrice: true, lastPrice: true, invested: true, value: true, unrealized: false, daily: false }
          : viewMode === "performance"
            ? { ...cols, unrealized: true, unrealizedPct: true, daily: true, dailyPct: true, totalGain: true, totalGainPct: true }
            : cols;
        const th = (k, lbl) => activeCols[k] ? `<th class="num" data-psort="${k}">${lbl}${sortCol === k ? (sortDir > 0 ? " ▲" : " ▼") : ""}</th>` : "";
        body.innerHTML = `<table class="tbl pf-tbl"><thead><tr>
          <th>Symbol <span class="muted" style="font-weight:400">${list.length} holdings</span></th>
          ${activeCols.exchange ? "<th>Exchange</th>" : ""}
          ${th("allocation", "Allocation")}
          ${th("qty", "Qty")}
          ${th("avgPrice", "Avg price")}
          ${th("lastPrice", "Last price")}
          ${th("invested", "Invested")}
          ${th("value", "Value")}
          ${th("unrealized", "Unrealized gain")}
          ${th("unrealizedPct", "Unrealized %")}
          ${th("daily", "Daily gain")}
          ${th("dailyPct", "Daily %")}
          ${th("dividend", "Dividend")}
          ${th("commission", "Commission")}
          ${th("totalGain", "Total gain")}
          ${th("totalGainPct", "Total %")}
          <th></th>
        </tr></thead><tbody>${list.map((h) => {
          const sym = ticker(h.symbol);
          return `<tr data-sym="${esc(h.symbol)}">
            <td><span class="pf-sym-cell"><span class="tv-al-badge" style="background:${badgeCol(sym)}">${esc(sym.slice(0, 2))}</span><b>${esc(sym)}</b></span></td>
            ${activeCols.exchange ? `<td class="muted">${esc(exchange(h.symbol))}</td>` : ""}
            ${activeCols.allocation ? `<td class="num">${h.allocation.toFixed(2)}%</td>` : ""}
            ${activeCols.qty ? `<td class="num">${Number(h.qty.toFixed(4))} <span class="pf-edit-ic" data-qadd="${esc(h.symbol)}" title="Add trade">✎</span></td>` : ""}
            ${activeCols.avgPrice ? `<td class="num">${fmtPrice(h.avgPrice)} <span class="pf-cur-xs">${curCode}</span></td>` : ""}
            ${activeCols.lastPrice ? `<td class="num">${fmtPrice(h.lastPrice)} <span class="pf-cur-xs">${curCode}</span></td>` : ""}
            ${activeCols.invested ? `<td class="num">${fmtMoney(h.invested)} <span class="pf-cur-xs">${curCode}</span></td>` : ""}
            ${activeCols.value ? `<td class="num">${fmtMoney(h.value)} <span class="pf-cur-xs">${curCode}</span></td>` : ""}
            ${activeCols.unrealized ? `<td class="num ${upCls(h.unrealized)}">${fmtMoney(h.unrealized, true)} <span class="pf-cur-xs">${curCode}</span></td>` : ""}
            ${activeCols.unrealizedPct ? `<td class="num ${upCls(h.unrealizedPct)}">${fmtPct(h.unrealizedPct)}</td>` : ""}
            ${activeCols.daily ? `<td class="num ${upCls(h.daily)}">${fmtMoney(h.daily, true)} <span class="pf-cur-xs">${curCode}</span></td>` : ""}
            ${activeCols.dailyPct ? `<td class="num ${upCls(h.dailyPct)}">${fmtPct(h.dailyPct)}</td>` : ""}
            ${activeCols.dividend ? `<td class="num">${fmtMoney(h.dividends)} <span class="pf-cur-xs">${curCode}</span></td>` : ""}
            ${activeCols.commission ? `<td class="num">${fmtMoney(h.commission)} <span class="pf-cur-xs">${curCode}</span></td>` : ""}
            ${activeCols.totalGain ? `<td class="num ${upCls(h.totalGain)}">${fmtMoney(h.totalGain, true)} <span class="pf-cur-xs">${curCode}</span></td>` : ""}
            ${activeCols.totalGainPct ? `<td class="num ${upCls(h.totalGainPct)}">${fmtPct(h.totalGainPct)}</td>` : ""}
            <td class="num"><button class="pf-row-more" data-qadd="${esc(h.symbol)}" title="Add trade for ${esc(sym)}">•••</button></td>
          </tr>`;
        }).join("")}</tbody></table>`;

        body.querySelectorAll("[data-psort]").forEach((el) => {
          el.onclick = () => {
            const k = el.dataset.psort;
            if (sortCol === k) sortDir *= -1;
            else { sortCol = k; sortDir = -1; }
            renderHoldings();
          };
        });
        body.querySelectorAll("tbody tr").forEach((tr) => {
          tr.onclick = (ev) => {
            const qadd = ev.target.closest("[data-qadd]")?.dataset.qadd;
            if (qadd) { ev.stopPropagation(); return openTradeModal(pf, "buy", qadd, rerender); }
            app.setSymbol(tr.dataset.sym);
          };
        });
      };
      renderHoldings();
    } else if (subTab === "transactions") {
      const txs = [...pf.transactions].reverse();
      if (!txs.length) {
        body.innerHTML = `<div class="pad hint-text">No transactions recorded yet.</div>`;
        return;
      }
      body.innerHTML = `<table class="tbl pf-tbl"><thead><tr>
        <th>Date</th><th>Type</th><th>Symbol</th><th class="num">Price</th><th class="num">Qty</th><th class="num">Commission</th><th class="num">Amount / Total</th><th>Notes</th><th></th>
      </tr></thead><tbody>${txs.map((tx) => {
        const tot = tx.type === "buy" || tx.type === "sell"
          ? (Number(tx.price) || 0) * (Number(tx.qty) || 0)
          : tx.amount != null ? Number(tx.amount) : null;
        return `<tr>
          <td>${esc(tx.date)}</td>
          <td><span class="pf-tx-tag ${esc(tx.type)}">${esc(tx.type.toUpperCase())}</span></td>
          <td><b>${tx.symbol ? esc(ticker(tx.symbol)) : "—"}</b></td>
          <td class="num">${tx.price != null ? fmtPrice(tx.price) : tx.ratio ? esc(tx.ratio) : "—"}</td>
          <td class="num">${tx.qty != null ? tx.qty : "—"}</td>
          <td class="num">${tx.commission ? fmtMoney(tx.commission) : "—"}</td>
          <td class="num">${tot != null ? fmtMoney(tot) : "—"}</td>
          <td class="muted">${esc(tx.notes || "")}</td>
          <td class="num"><button class="btn small danger" data-deltx="${esc(tx.id)}" title="Delete transaction">×</button></td>
        </tr>`;
      }).join("")}</tbody></table>`;
      body.querySelectorAll("[data-deltx]").forEach((b) => {
        b.onclick = () => {
          pf.transactions = pf.transactions.filter((x) => x.id !== b.dataset.deltx);
          app.persist();
          rerender();
        };
      });
    } else {
      // Analysis tab
      const bars = stats.holdings.map((h) => `<div class="pf-an-row">
        <span class="pf-an-sym">${esc(ticker(h.symbol))}</span>
        <div class="pf-an-track"><div class="pf-an-fill" style="width:${Math.min(100, h.allocation).toFixed(1)}%"></div></div>
        <span class="pf-an-pct">${h.allocation.toFixed(1)}%</span>
        <span class="pf-an-val">${fmtMoney(h.value)}</span>
        <span class="pf-an-chg ${upCls(h.unrealized)}">${fmtMoney(h.unrealized, true)}</span>
      </div>`).join("");
      body.innerHTML = `<div class="pf-an">
        <h4>Allocation by holding</h4>
        ${bars || '<div class="hint-text">Add holdings to see allocation breakdown.</div>'}
      </div>`;
    }
  }

  return { render };
}
