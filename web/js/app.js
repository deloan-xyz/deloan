import { pickNetwork } from "./config.js";
import { Chain } from "./chain.js";
import { Wallet } from "./wallet.js";
import { plan } from "./plan.js";
import { WAD, PRICE_SCALE, units, compact, pct, ratio, price, parseUnits, short, when, countdown, esc } from "./fmt.js";

const net = pickNetwork();
// Preview-only headless test shim (web/dev/mock-adena.js); never on mainnet.
if (net.chainId === "dev" && new URLSearchParams(location.search).get("mock")) await import("../dev/mock-adena.js");
const chain = new Chain(net);
const wallet = new Wallet(net, () => { Promise.all([refreshUser(), refreshSeason()]).then(render); });
const $ = (s) => document.querySelector(s);

const state = {
  markets: null, admin: null, error: null,
  positions: {}, tokens: {}, native: 0n,
  liq: {}, panel: { tab: "supply", text: "" }, busy: false,
  season: null, holder: null,
};

const GAS_RESERVE = 2_000_000n; // keep 2 GNOT for fees when spending native GNOT
const ALL = 1n << 62n;            // "everything" for Withdraw and Repay

// ---------- data ----------

async function refreshMarkets() {
  try {
    const [markets, admin] = await Promise.all([chain.json("MarketsJSON()"), chain.json("AdminJSON()")]);
    state.markets = markets;
    state.admin = admin;
    state.error = null;
  } catch (e) {
    state.error = e.message;
  }
}

async function refreshUser() {
  if (!wallet.address || wallet.wrongNetwork || !state.markets) {
    state.positions = {}; state.tokens = {}; state.native = 0n;
    return;
  }
  const a = wallet.address;
  try {
    const [toks, native, ...pos] = await Promise.all([
      chain.json(`WalletJSON("${a}")`),
      chain.nativeBalance(a),
      ...state.markets.map((m) => chain.json(`PositionJSON(${m.id}, "${a}")`)),
    ]);
    state.tokens = Object.fromEntries(toks.map((t) => [t.key, t]));
    state.native = native;
    state.positions = Object.fromEntries(state.markets.map((m, i) => [m.id, pos[i]]));
  } catch (e) {
    toast(`Could not load your position: ${e.message}`, "bad");
  }
}

async function refreshLiquidations() {
  if (!state.markets) return;
  const out = {};
  await Promise.all(state.markets.map(async (m) => {
    try { out[m.id] = await chain.json(`LiquidatableJSON(${m.id}, "", 100)`); }
    catch (e) { out[m.id] = { items: [], error: e.message }; }
  }));
  state.liq = out;
}

async function refreshSeason() {
  if (!net.season) return;
  try {
    state.season = await chain.jsonAt(net.season, "SeasonJSON(20)");
    state.holder = wallet.address && !wallet.wrongNetwork ? await chain.jsonAt(net.season, `HolderJSON("${wallet.address}")`) : null;
  } catch (e) {
    state.season = { error: e.message };
  }
}

async function refreshAll() {
  await refreshMarkets();
  await refreshUser();
  if (route().name === "liquidations") await refreshLiquidations();
  if (["season", "dashboard"].includes(route().name)) await refreshSeason();
  render();
}

// ---------- helpers ----------

const market = (id) => state.markets?.find((m) => String(m.id) === String(id));
const tokIcon = (t) => `<span class="tok tok-${{ GNOT: "GNOT", GNS: "GNS", TGNS: "GNS", TUSD: "USD" }[t.symbol] || "other"}" title="${esc(t.symbol)}">${esc(t.symbol.slice(0, 4))}</span>`;
const priceLine = (m) => m.oracle.price
  ? `1 ${esc(m.collateral.symbol)} = ${price(m.oracle.price, m.loan.decimals, m.collateral.decimals)} ${esc(m.loan.symbol)}`
  : "Price pending";
const amt = (v, t, frac = 4) => `${units(v, t.decimals, frac)} ${esc(t.symbol)}`;
const title = (m) => `Borrow ${esc(m.loan.symbol)} against ${esc(m.collateral.symbol)}`;

function spendable(t) {
  const w = BigInt(state.tokens[t.key]?.balance || "0");
  if (!t.wrapsNative) return w;
  const n = state.native > GAS_RESERVE ? state.native - GAS_RESERVE : 0n;
  return w + n;
}

function statusBadge(m) {
  if (m.paused) return `<span class="badge bad">Paused</span>`;
  if (m.frozen) return `<span class="badge warn">Frozen</span>`;
  return `<span class="badge good">Active</span>`;
}

function oracleBadge(m) {
  const s = m.oracle.status;
  const cls = s === "ok" ? "good" : s === "moving" ? "warn" : "bad";
  const label = s === "ok" ? "Price feed live" : s === "moving" ? "Price moving" : "Price feed paused";
  const tip = m.oracle.reason ? ` title="${esc(m.oracle.reason)}"` : "";
  return `<span class="badge ${cls}"${tip}>${label}</span>`;
}

function meter(used, cap, label, t) {
  const u = BigInt(used), c = BigInt(cap);
  const share = c > 0n ? Number((u * 10000n) / c) / 100 : 0;
  const cls = share > 90 ? "bad" : share > 75 ? "warn" : "";
  return `<div class="meter-row">
    <div class="meter-label"><span>${label}</span><span class="num">${compact(u, t.decimals)} / ${compact(c, t.decimals)}</span></div>
    <div class="meter ${cls}"><span style="width:${Math.min(share, 100)}%"></span></div>
  </div>`;
}

function hfClass(hf) {
  if (hf === null) return "good";
  const n = Number(BigInt(hf)) / 1e18;
  return n < 1.1 ? "bad" : n < 1.5 ? "warn" : "good";
}

// Health factor for given collateral and debt at the oracle price.
function hfOf(m, coll, debt) {
  if (debt <= 0n) return null;
  if (m.oracle.status === "unavailable") return undefined;
  const value = (coll * BigInt(m.oracle.price)) / PRICE_SCALE;
  return (value * BigInt(m.params.lltv)) / debt; // WAD
}

// ---------- views ----------

function viewMarkets() {
  if (!state.markets) return loading();
  if (!state.markets.length) return `<div class="card empty">No markets yet.</div>`;
  const cards = state.markets.map((m) => {
    return `<a class="card mcard" href="#/market/${m.id}">
      <div class="mcard-head">
        <div class="pair"><div class="tokens">${tokIcon(m.loan)}${tokIcon(m.collateral)}</div>
          <div><div class="pair-title">${title(m)}</div>
          <div class="pair-sub">${priceLine(m)}</div></div></div>
        ${statusBadge(m)}
      </div>
      <div class="rates">
        <div class="rate"><div class="rate-label">Supply APR</div><div class="rate-value good">${pct(m.supplyApr)}</div></div>
        <div class="rate"><div class="rate-label">Borrow APR</div><div class="rate-value">${pct(m.borrowApr)}</div></div>
      </div>
      <dl class="kv">
        <dt>Supplied</dt><dd>${amt(m.supplied, m.loan, 2)}</dd>
        <dt>Borrowed</dt><dd>${amt(m.borrowed, m.loan, 2)}</dd>
        <dt>Utilization</dt><dd>${pct(m.utilization, 1)}</dd>
        <dt>Borrow limit</dt><dd>${pct(m.params.maxLtv, 0)} of collateral</dd>
      </dl>
      ${meter(m.supplied, m.params.supplyCap, "Supply cap", m.loan)}
      <div class="mcard-head">${oracleBadge(m)}<span class="muted">Open market →</span></div>
    </a>`;
  }).join("");
  return `<div class="page-head"><div><h1>Markets</h1>
    <p>Lend to earn interest, or borrow against collateral. Each market is isolated: a problem in one cannot spread to the other.</p></div></div>
    ${faucetCard()}
    <div class="markets">${cards}</div>`;
}

// Testnet networks only: tokens to try the markets with.
function faucetCard() {
  const f = net.faucets;
  if (!f) return "";
  const ok = wallet.address && !wallet.wrongNetwork;
  return `<div class="card card-pad faucet">
    <div><h3>Testnet: get tokens to try it</h3>
    <p class="muted">These tokens have no value. ${f.tokens.map((t) => `${esc(t.symbol)} ${esc(t.note)}`).join("; ")}.</p></div>
    <div class="faucet-actions">
      ${f.gnot ? `<a class="btn" href="${esc(f.gnot)}" target="_blank" rel="noopener">Get GNOT ↗</a>` : ""}
      ${f.tokens.map((t, i) => `<button class="btn btn-primary" data-act="faucet" data-i="${i}" ${ok ? "" : "disabled"}>Get ${units(t.amount, t.decimals, 0)} ${esc(t.symbol)}</button>`).join("")}
    </div>
    <div class="note">${wallet.address ? "Each faucet gives once an hour per address." : "Connect a wallet to use the faucets."}</div>
  </div>`;
}

const TABS = {
  supply:     { label: "Supply",   side: "loan",       func: "Supply" },
  withdraw:   { label: "Withdraw", side: "loan",       func: "Withdraw" },
  borrow:     { label: "Borrow",   side: "loan",       func: "Borrow",             price: true },
  collateral: { label: "+ Collateral", side: "collateral", func: "SupplyCollateral", verb: "Add collateral" },
  release:    { label: "− Collateral", side: "collateral", func: "WithdrawCollateral", price: true, verb: "Remove collateral" },
  repay:      { label: "Repay",    side: "loan",       func: "Repay" },
};

function viewMarket(id) {
  const m = market(id);
  if (!state.markets) return loading();
  if (!m) return `<div class="card empty">Market not found. <a href="#/">All markets</a></div>`;
  const pos = state.positions[m.id];
  const L = m.loan, C = m.collateral;
  const stats = `<div class="stats">
    <div class="stat"><div class="stat-label">Supplied</div><div class="stat-value">${compact(m.supplied, L.decimals)}</div><div class="stat-sub">${esc(L.symbol)}</div></div>
    <div class="stat"><div class="stat-label">Borrowed</div><div class="stat-value">${compact(m.borrowed, L.decimals)}</div><div class="stat-sub">${pct(m.utilization, 1)} utilized</div></div>
    <div class="stat"><div class="stat-label">Supply APR</div><div class="stat-value" style="color:var(--good)">${pct(m.supplyApr)}</div><div class="stat-sub">paid to lenders</div></div>
    <div class="stat"><div class="stat-label">Borrow APR</div><div class="stat-value">${pct(m.borrowApr)}</div><div class="stat-sub">variable</div></div>
  </div>`;

  const details = `<div class="card card-pad">
    <div class="section-title"><h2>Market details</h2>${oracleBadge(m)}</div>
    <dl class="kv">
      <dt>Price (${Math.round(m.oracle.window / 60)} min average)</dt><dd>${priceLine(m)}</dd>
      <dt>Borrow limit</dt><dd>${pct(m.params.maxLtv, 0)} of collateral value</dd>
      <dt>Liquidation at</dt><dd>${pct(m.params.lltv, 0)} of collateral value</dd>
      <dt>Liquidation bonus</dt><dd>${pct(m.params.liquidationBonus, 0)}</dd>
      <dt>Available to borrow</dt><dd>${amt(m.available, L, 2)}</dd>
      <dt>Collateral posted</dt><dd>${amt(m.collateralTotal, C, 2)}</dd>
      <dt>Protocol share of interest</dt><dd>${pct(m.params.reserveFactor, 0)}</dd>
    </dl>
    <div style="display:grid;gap:12px;margin-top:18px">
      ${meter(m.supplied, m.params.supplyCap, "Supply cap", L)}
      ${meter(m.borrowed, m.params.borrowCap, "Borrow cap", L)}
      ${meter(m.collateralTotal, m.params.collateralCap, "Collateral cap", C)}
    </div>
    <p class="note">Rates move with utilization: ${pct(m.params.irmBase, 0)} base, rising to ${pct(BigInt(m.params.irmBase) + BigInt(m.params.irmKink) * BigInt(m.params.irmSlope1) / WAD, 1)} at ${pct(m.params.irmKink, 0)} utilization, then steeply to push borrowers to repay.</p>
  </div>`;

  let posCard;
  if (!wallet.address) {
    posCard = `<div class="card card-pad"><h2>Your position</h2><p class="muted">Connect a wallet to supply, borrow or see your position.</p>
      <button class="btn btn-primary btn-block" data-act="connect">Connect wallet</button></div>`;
  } else if (!pos) {
    posCard = `<div class="card card-pad"><h2>Your position</h2>${loading(3)}</div>`;
  } else {
    const hf = pos.healthFactor;
    const hfNum = hf === null ? null : Number(BigInt(hf)) / 1e18;
    const mark = hfNum === null ? 100 : Math.max(0, Math.min(100, ((hfNum - 0.8) / 1.2) * 100));
    posCard = `<div class="card card-pad">
      <div class="section-title"><h2>Your position</h2>${pos.liquidatable ? `<span class="badge bad">Liquidatable</span>` : ""}</div>
      <div class="health"><span class="health-value ${hfClass(hf)}">${hf === null ? "Safe" : ratio(hf)}</span><span class="muted">health factor</span></div>
      <div class="health-bar"><i style="left:${mark}%"></i></div>
      <div class="health-scale"><span>Liquidation below 1.00</span><span>Safer</span></div>
      <dl class="kv" style="margin-top:16px">
        <dt>Supplied</dt><dd>${amt(pos.supplied, L)}</dd>
        <dt>Collateral</dt><dd>${amt(pos.collateral, C)}</dd>
        <dt>Debt</dt><dd>${amt(pos.debt, L)}</dd>
        <dt>Can still borrow</dt><dd>${pos.maxBorrow === null ? "–" : amt(pos.maxBorrow, L)}</dd>
        <dt>Liquidation price</dt><dd>${pos.liquidationPrice ? `${price(pos.liquidationPrice, L.decimals, C.decimals)} ${esc(L.symbol)}` : "–"}</dd>
      </dl>
    </div>`;
  }

  return `<a class="back" href="#/">← All markets</a>
    <div class="page-head"><div class="pair"><div class="tokens">${tokIcon(L)}${tokIcon(C)}</div>
      <div><h1>${title(m)}</h1><div class="pair-sub">Market ${m.id}</div></div></div>${statusBadge(m)}</div>
    ${stats}
    <div class="layout">
      <div>${details}</div>
      <div class="stack">${posCard}${wallet.address && pos ? actionPanel(m, pos) : ""}</div>
    </div>`;
}

function actionPanel(m, pos) {
  const tab = TABS[state.panel.tab] ? state.panel.tab : "supply";
  const cfg = TABS[tab];
  const t = m[cfg.side];
  const tabs = Object.entries(TABS).map(([k, v]) =>
    `<button role="tab" aria-selected="${k === tab}" data-tab="${k}">${v.label}</button>`).join("");
  const a = analyse(m, pos, tab, state.panel.text);
  return `<div class="card card-pad">
    <div class="tabs" role="tablist">${tabs}</div>
    <div class="field">
      <div class="field-top"><span>${esc(a.limitLabel)}</span><span class="num">${amt(a.max, t)}</span></div>
      <div class="field-row">
        <input id="amount" inputmode="decimal" autocomplete="off" placeholder="0.00" value="${esc(state.panel.text)}" aria-label="Amount in ${esc(t.symbol)}">
        <button class="link-btn" data-act="max">MAX</button><span class="unit">${esc(t.symbol)}</span>
      </div>
    </div>
    <div class="preview" id="preview">${a.preview}</div>
    ${a.steps}
    <button class="btn btn-primary btn-block" data-act="submit" ${a.ok && !state.busy ? "" : "disabled"}>${state.busy ? "Waiting for wallet…" : esc(cfg.verb || cfg.label)}</button>
    <div class="error">${esc(a.error || "")}</div>
    ${t.wrapsNative ? `<p class="note">GNOT is wrapped and unwrapped for you in the same transaction.</p>` : ""}
  </div>`;
}

// Everything the panel shows for a tab and typed amount.
function analyse(m, pos, tab, text) {
  const cfg = TABS[tab], t = m[cfg.side];
  const coll = BigInt(pos.collateral), debt = BigInt(pos.debt);
  let max = 0n, limitLabel = "";
  switch (tab) {
    case "supply": max = spendable(t); limitLabel = "Wallet"; {
      const room = BigInt(m.params.supplyCap) - BigInt(m.supplied);
      if (room < max) { max = room > 0n ? room : 0n; limitLabel = "Up to the supply cap"; } } break;
    case "withdraw": max = BigInt(pos.supplied); limitLabel = "Supplied"; {
      if (BigInt(m.available) < max) { max = BigInt(m.available); limitLabel = "Available now"; } } break;
    case "borrow": max = BigInt(pos.maxBorrow || "0"); limitLabel = "Can borrow"; break;
    case "collateral": max = spendable(t); limitLabel = "Wallet"; {
      const room = BigInt(m.params.collateralCap) - BigInt(m.collateralTotal);
      if (room < max) { max = room > 0n ? room : 0n; limitLabel = "Up to the collateral cap"; } } break;
    case "release": max = BigInt(pos.maxWithdrawCollateral || "0"); limitLabel = "Can remove"; break;
    case "repay": max = debt < spendable(t) ? debt : spendable(t); limitLabel = debt < spendable(t) ? "Debt" : "Wallet"; break;
  }
  const out = { max, limitLabel, ok: false, error: "", preview: "", steps: "" };
  if (!text) return out;
  const amount = parseUnits(text, t.decimals);
  if (amount === null) { out.error = "Enter a valid amount."; return out; }
  if (amount === 0n) return out;
  if (amount > max) { out.error = `More than ${limitLabel.toLowerCase()} (${units(max, t.decimals)} ${t.symbol}).`; return out; }
  if (m.paused && !["repay", "collateral"].includes(tab)) { out.error = "This market is paused. Repaying and adding collateral still work."; return out; }
  if (m.frozen && ["supply", "borrow"].includes(tab)) { out.error = "This market is frozen: no new supply or borrowing. Exits still work."; return out; }
  if (cfg.price && m.oracle.status !== "ok") { out.error = "The price feed is not settled right now, so borrowing and removing collateral wait. Try again shortly."; return out; }

  let nColl = coll, nDebt = debt;
  if (tab === "borrow") nDebt = debt + amount;
  if (tab === "repay") nDebt = amount >= debt ? 0n : debt - amount;
  if (tab === "collateral") nColl = coll + amount;
  if (tab === "release") nColl = coll - amount;
  if (["borrow", "repay", "collateral", "release"].includes(tab)) {
    const before = hfOf(m, coll, debt), after = hfOf(m, nColl, nDebt);
    const f = (h) => h === null ? "Safe" : h === undefined ? "–" : ratio(h);
    out.preview = `Health factor <b class="num">${f(before)}</b><span class="arrow">→</span><b class="num health-value ${hfClass(after ?? null)}" style="font-size:inherit">${f(after)}</b>`;
  } else if (tab === "supply") {
    out.preview = `You will earn about <b>${pct(m.supplyApr)}</b> a year, variable.`;
  } else {
    out.preview = `You receive <b>${amt(amount, t)}</b>.`;
  }
  const p = buildPlan(m, pos, tab, amount);
  out.steps = `<div class="steps">One approval in your wallet will:<ol>${p.steps.map(stepText(m)).join("")}</ol></div>`;
  out.ok = true;
  out.plan = p;
  return out;
}

function buildPlan(m, pos, tab, amount) {
  const cfg = TABS[tab];
  const ctx = { realm: net.realm, realmAddress: state.admin.realmAddress, market: m, wallet: { tokens: state.tokens }, amount };
  // "Everything" requests: let the realm settle the exact figure.
  if (tab === "withdraw" && amount === BigInt(pos.supplied)) { ctx.amount = ALL; ctx.unwrap = amount; }
  if (tab === "repay" && amount >= BigInt(pos.debt)) {
    // Interest accrues until the block lands; offer a hair more. Repay pulls only what is owed.
    ctx.amount = amount + amount / 2000n + 10n;
  }
  return plan(cfg.func, ctx);
}

const stepText = (m) => (s) => {
  const t = { Supply: m.loan, Withdraw: m.loan, Borrow: m.loan, Repay: m.loan, SupplyCollateral: m.collateral, WithdrawCollateral: m.collateral };
  switch (s.kind) {
    case "wrap": return `<li>Wrap ${units(s.amount, 6)} GNOT</li>`;
    case "approve": return `<li>Allow the market to take ${units(s.amount, s.token.decimals)} ${esc(s.token.symbol)}</li>`;
    case "unwrap": return `<li>Unwrap ${units(s.amount, 6)} GNOT back to your wallet</li>`;
    default: {
      const tok = t[s.func];
      const label = { Supply: "Supply", Withdraw: "Withdraw", Borrow: "Borrow", Repay: "Repay", SupplyCollateral: "Add as collateral", WithdrawCollateral: "Remove collateral" }[s.func] || s.func;
      const shown = s.amount >= ALL ? "everything" : `${units(s.amount, tok.decimals)} ${esc(tok.symbol)}`;
      return `<li>${label} ${shown}</li>`;
    }
  }
};

function viewLiquidations() {
  if (!state.markets) return loading();
  const blocks = state.markets.map((m) => {
    const l = state.liq[m.id];
    let body;
    if (!l) body = loading(2);
    else if (l.error) body = `<div class="empty">Could not load: ${esc(l.error)}</div>`;
    else if (m.paused) body = `<div class="empty">Market paused: liquidations wait until it resumes.</div>`;
    else if (l.oracle !== "ok") body = `<div class="empty">Price feed paused: liquidations wait for a settled price.</div>`;
    else if (!l.items.length) body = `<div class="empty">No position can be liquidated right now.</div>`;
    else body = `<div class="table-wrap"><table><thead><tr><th>Borrower</th><th class="r">Debt</th><th class="r">Collateral</th><th class="r">Health</th><th></th></tr></thead><tbody>
      ${l.items.map((i) => `<tr><td class="mono">${esc(short(i.account))}</td><td class="r">${amt(i.debt, m.loan, 2)}</td><td class="r">${amt(i.collateral, m.collateral, 2)}</td>
      <td class="r"><span class="badge bad">${ratio(i.healthFactor)}</span></td>
      <td class="r"><button class="btn btn-sm btn-primary" data-act="liquidate" data-market="${m.id}" data-account="${esc(i.account)}" data-debt="${esc(i.debt)}" ${wallet.address ? "" : "disabled"}>Liquidate</button></td></tr>`).join("")}
      </tbody></table></div>`;
    return `<div class="card"><div class="card-pad section-title" style="margin:0"><h2>${title(m)}</h2>
      <span class="muted">Bonus ${pct(m.params.liquidationBonus, 0)}</span></div>${body}</div>`;
  }).join("");
  return `<div class="page-head"><div><h1>Liquidations</h1>
    <p>Anyone can repay part of an unhealthy loan and receive the borrower's collateral plus a bonus. This keeps lenders whole; no single operator is relied on.</p></div>
    <button class="btn" data-act="reload-liq">Refresh</button></div><div class="stack">${blocks}</div>`;
}

function viewGovernance() {
  const a = state.admin;
  if (!a || !state.markets) return loading();
  const q = a.queue.length ? `<div class="table-wrap"><table><thead><tr><th>#</th><th>Change</th><th>Executable</th><th>Expires</th></tr></thead><tbody>
    ${a.queue.map((x) => `<tr><td>${x.id}</td><td><b>${esc(x.kind)}</b><div class="muted">${esc(x.summary)}</div></td><td>${when(x.eta)}<div class="muted">${countdown(x.eta)}</div></td><td class="muted">${when(x.expires)}</td></tr>`).join("")}
    </tbody></table></div>` : `<div class="empty">Nothing queued. Any change will appear here at least ${duration(a.delay)} before it can take effect.</div>`;
  const params = `<div class="table-wrap"><table><thead><tr><th>Market</th><th class="r">Borrow limit</th><th class="r">Liquidation</th><th class="r">Bonus</th><th class="r">Borrow cap</th><th class="r">Price window</th></tr></thead><tbody>
    ${state.markets.map((m) => `<tr><td>${title(m)}</td><td class="r">${pct(m.params.maxLtv, 0)}</td><td class="r">${pct(m.params.lltv, 0)}</td><td class="r">${pct(m.params.liquidationBonus, 0)}</td><td class="r">${compact(m.params.borrowCap, m.loan.decimals)} ${esc(m.loan.symbol)}</td><td class="r">${Math.round(m.oracle.window / 60)} min</td></tr>`).join("")}
    </tbody></table></div>`;
  return `<div class="page-head"><div><h1>Governance</h1>
    <p>Every change to the markets is queued in public and waits at least ${duration(a.delay)}, so you can see it coming and leave. The guardian can only pause or freeze; nobody can move your funds.</p></div></div>
    <div class="grid-2">
      <div class="card card-pad"><h2>Roles</h2><dl class="kv" style="margin-top:12px">
        <dt>Owner</dt><dd class="mono">${esc(short(a.owner))}</dd>
        <dt>Guardian</dt><dd class="mono">${esc(short(a.guardian))}</dd>
        <dt>Change delay</dt><dd>${duration(a.delay)}</dd>
        <dt>Market contract</dt><dd class="mono">${esc(short(a.realmAddress))}</dd></dl></div>
      <div class="card card-pad"><h2>What each role can do</h2><dl class="kv" style="margin-top:12px">
        <dt>Guardian</dt><dd>Pause, freeze, veto a queued change</dd>
        <dt>Owner</dt><dd>Queue changes, lift a pause</dd>
        <dt>Anyone</dt><dd>Liquidate, read every rule on chain</dd></dl></div>
    </div>
    <div class="stack" style="margin-top:16px"><div class="card"><div class="card-pad"><h2>Queued changes</h2></div>${q}</div>
    <div class="card"><div class="card-pad"><h2>Risk parameters</h2></div>${params}</div></div>`;
}

function duration(sec) {
  sec = Number(sec);
  if (sec >= 3600) return `${Math.round(sec / 3600)} hours`;
  if (sec >= 60) return `${Math.round(sec / 60)} minutes`;
  return `${sec} seconds`;
}

// ---------- Dashboard and Oracle ----------

// Whole loan tokens per whole collateral token at a market's oracle price.
const priceNum = (m) => m.oracle.price ? Number(BigInt(m.oracle.price)) / 1e36 * 10 ** (m.collateral.decimals - m.loan.decimals) : null;
const sym = (t) => t.wrapsNative ? "GNOT" : t.symbol;
const wholes = (v, t) => Number(BigInt(v)) / 10 ** t.decimals;

// Every token the markets use, valued in GNOT through the markets' own
// oracle prices (the protocol's only price source; there is no USD on chain).
function valuation() {
  const tokens = {};
  for (const m of state.markets || []) { tokens[m.loan.key] = m.loan; tokens[m.collateral.key] = m.collateral; }
  const ref = Object.values(tokens).find((t) => t.wrapsNative);
  const rate = {};
  if (ref) rate[ref.key] = 1;
  for (let changed = true; changed;) {
    changed = false;
    for (const m of state.markets || []) {
      const p = priceNum(m);
      if (!p) continue;
      if (rate[m.loan.key] != null && rate[m.collateral.key] == null) { rate[m.collateral.key] = p * rate[m.loan.key]; changed = true; }
      if (rate[m.collateral.key] != null && rate[m.loan.key] == null) { rate[m.loan.key] = rate[m.collateral.key] / p; changed = true; }
    }
  }
  const value = (v, t) => rate[t.key] == null ? null : wholes(v, t) * rate[t.key];
  return { tokens, ref, rate, value };
}

const gnot = (n) => n == null ? "n/a" : `${n.toLocaleString("en-US", { maximumFractionDigits: n >= 1000 ? 0 : 2 })} GNOT`;
const sum = (xs) => xs.some((x) => x == null) ? null : xs.reduce((a, b) => a + b, 0);
const stat = (label, value, sub = "") => `<div class="stat"><div class="stat-label">${label}</div><div class="stat-value">${value}</div><div class="stat-sub">${sub}</div></div>`;

function viewDashboard() {
  if (!state.markets) return loading();
  const v = valuation();
  const ms = state.markets;
  const proto = `<div class="stats">
    ${stat("Total lent", gnot(sum(ms.map((m) => v.value(m.supplied, m.loan)))), "across all markets")}
    ${stat("Total borrowed", gnot(sum(ms.map((m) => v.value(m.borrowed, m.loan)))), "across all markets")}
    ${stat("Total collateral", gnot(sum(ms.map((m) => v.value(m.collateralTotal, m.collateral)))), "locked as security")}
    ${stat("Markets", ms.length, `${ms.filter((m) => !m.paused && !m.frozen).length} active`)}
  </div>`;
  const head = `<div class="page-head"><div><h1>Dashboard</h1>
    <p>Your money in Deloan at a glance. Values are in GNOT at the protocol's own oracle prices.</p></div></div>`;
  if (!wallet.address) {
    return `${head}<h2 style="margin:0 0 12px">Protocol</h2>${proto}<div class="card empty">Connect your wallet to see your net worth, positions and badges.
      <div style="margin-top:12px"><button class="btn btn-primary" data-act="connect">Connect wallet</button></div></div>`;
  }

  // Wallet: every market token, with native GNOT folded into the wrapped one.
  const held = Object.values(v.tokens).map((t) => {
    let bal = BigInt(state.tokens[t.key]?.balance || "0");
    if (t.wrapsNative) bal += state.native;
    return { t, bal };
  });
  const rows = ms.map((m) => ({ m, p: state.positions[m.id] })).filter((r) => r.p);
  const walletV = sum(held.map((h) => v.value(h.bal, h.t)));
  const lentV = sum(rows.map((r) => v.value(r.p.supplied, r.m.loan)));
  const collV = sum(rows.map((r) => v.value(r.p.collateral, r.m.collateral)));
  const debtV = sum(rows.map((r) => v.value(r.p.debt, r.m.loan)));
  const worth = [walletV, lentV, collV, debtV].includes(null) ? null : walletV + lentV + collV - debtV;
  const hfs = rows.filter((r) => r.p.healthFactor).map((r) => BigInt(r.p.healthFactor));
  const lowest = hfs.length ? hfs.reduce((a, b) => (b < a ? b : a)) : null;

  const mine = `<div class="stats">
    ${stat("Net worth", gnot(worth), "wallet + lent + collateral − debt")}
    ${stat("Lent", gnot(lentV), "earning interest")}
    ${stat("Collateral", gnot(collV), "securing your loans")}
    ${stat("Borrowed", gnot(debtV), lowest === null ? "no open loans" : `lowest health ${ratio(lowest)}`)}
  </div>`;

  const active = rows.filter((r) => BigInt(r.p.supplied) > 0n || BigInt(r.p.collateral) > 0n || BigInt(r.p.debt) > 0n);
  const positions = active.length ? `<div class="table-wrap"><table><thead><tr><th>Market</th><th class="r">Lent</th><th class="r">Collateral</th><th class="r">Debt</th><th class="r">Health</th></tr></thead><tbody>
    ${active.map(({ m, p }) => `<tr><td><a href="#/market/${m.id}">${title(m)}</a></td>
      <td class="r">${amt(p.supplied, m.loan, 2)}</td><td class="r">${amt(p.collateral, m.collateral, 2)}</td><td class="r">${amt(p.debt, m.loan, 2)}</td>
      <td class="r">${p.healthFactor ? `<span class="badge ${hfClass(p.healthFactor)}">${ratio(p.healthFactor)}</span>` : `<span class="muted">no loan</span>`}</td></tr>`).join("")}
    </tbody></table></div>` : `<div class="empty">No positions yet. <a href="#/">Open a market</a> to lend or borrow.</div>`;

  const walletTable = `<div class="table-wrap"><table><tbody>
    ${held.map(({ t, bal }) => `<tr><td><span class="asset">${tokIcon(t)}${esc(sym(t))}</span></td><td class="r">${units(bal, t.decimals, 2)}</td><td class="r muted">${gnot(v.value(bal, t))}</td></tr>`).join("")}
    </tbody></table></div>`;

  let badges = "";
  const s = state.season;
  if (net.season && s && !s.error) {
    const got = new Set((state.holder?.awards || []).map((a) => a.badge));
    badges = `<div class="card"><div class="card-pad section-title" style="margin:0"><h2>Badges earned</h2><a class="muted" href="#/season">Season →</a></div>
      <div class="card-pad" style="padding-top:0"><div class="badge-row">${s.badges.map((b) => `<span class="badge${got.has(b.id) ? " good" : ""}" title="${esc(b.how)}">${BADGE_ICON[b.id] || "★"} ${esc(b.name)}</span>`).join("")}</div>
      <p class="note">${got.size} of ${s.badges.length} badges: <b>${s.mints[got.size]}</b> free mint${s.mints[got.size] === 1 ? "" : "s"} of the Founding Member NFT.</p></div></div>`;
  }

  return `${head}${mine}
    <div class="stack">
      <div class="card"><div class="card-pad"><h2>Your positions</h2></div>${positions}</div>
      ${badges ? `<div class="grid-2"><div class="card"><div class="card-pad"><h2>Wallet</h2></div>${walletTable}</div>${badges}</div>`
        : `<div class="card"><div class="card-pad"><h2>Wallet</h2></div>${walletTable}</div>`}
    </div>
    <h2 style="margin:24px 0 12px">Protocol</h2>${proto}`;
}

// Ticks to a percentage move: price = 1.0001^tick.
const tickPct = (ticks) => (Math.pow(1.0001, Math.abs(ticks)) - 1) * 100;

function viewOracle() {
  if (!state.markets) return loading();
  const v = valuation();
  const assets = Object.values(v.tokens).filter((t) => t !== v.ref).map((t) => {
    const r = v.rate[t.key];
    return `<tr><td><span class="asset">${tokIcon(t)}${esc(sym(t))}</span></td>
      <td class="r num">${r == null ? "n/a" : `${r.toLocaleString("en-US", { maximumFractionDigits: 6 })} GNOT`}</td>
      <td class="r num">${r ? `${(1 / r).toLocaleString("en-US", { maximumFractionDigits: 4 })} ${esc(sym(t))}` : "n/a"}</td></tr>`;
  }).join("");

  // One feed per pool: both directions of a pair read the same pool.
  const pools = {};
  for (const m of state.markets) (pools[m.oracle.pool] ||= []).push(m);
  const feeds = Object.values(pools).map((ms) => {
    const m = ms[0], o = m.oracle, pn = priceNum(m);
    let spot = null, gap = null;
    if (pn) {
      // Pool paths list token0 first; price = 1.0001^tick is token1 per token0.
      const t0 = o.pool.split(":")[0];
      const sign = t0 === m.collateral.key || t0 === m.collateral.realm ? 1 : -1;
      spot = pn * Math.pow(1.0001, sign * (o.spotTick - o.twapTick));
      gap = tickPct(o.spotTick - o.twapTick);
    }
    const limit = tickPct(o.maxDeviation);
    const n = (x) => x.toLocaleString("en-US", { maximumFractionDigits: 4 });
    const both = (x) => x == null ? "n/a" : `1 ${esc(sym(m.collateral))} = ${n(x)} ${esc(sym(m.loan))}<div class="muted">1 ${esc(sym(m.loan))} = ${n(1 / x)} ${esc(sym(m.collateral))}</div>`;
    return `<div class="card"><div class="card-pad section-title" style="margin:0"><h2>${esc(sym(m.collateral))} / ${esc(sym(m.loan))}</h2>${oracleBadge(m)}</div>
      <div class="card-pad" style="padding-top:0"><dl class="kv">
        <dt>Oracle price<div class="faint">${Math.round(o.window / 60)}-minute average, used for liquidations</div></dt><dd><b>${both(pn)}</b></dd>
        <dt>Live pool price</dt><dd>${both(spot)}</dd>
        <dt>Gap, live vs average<div class="faint">new loans pause above ${limit.toFixed(2)}%</div></dt><dd>${gap == null ? "n/a" : gap > limit ? `<span class="badge bad">${gap.toFixed(2)}%</span>` : `${gap.toFixed(2)}%`}</dd>
        ${o.reason ? `<dt>Why paused</dt><dd>${esc(o.reason)}</dd>` : ""}
      </dl>
      <p class="note">Used by ${ms.map((x) => `<a href="#/market/${x.id}">${title(x)}</a>`).join(" and ")}.</p>
      <div class="mono faint" style="font-size:12px;overflow-wrap:anywhere">${esc(o.pool)}</div></div></div>`;
  }).join("");

  const win = Math.round((state.markets[0]?.oracle.window || 1800) / 60);
  return `<div class="page-head"><div><h1>Oracle</h1>
    <p>The prices Deloan uses, read live from the contract. Every price comes from the on-chain trading pool, averaged over time so a sudden spike cannot liquidate anyone.</p></div></div>
    <div class="grid-2">
      <div class="card"><div class="card-pad"><h2>Asset prices</h2><p class="muted" style="margin:6px 0 0">In GNOT, at the oracle's average price.</p></div>
        ${assets ? `<div class="table-wrap"><table><thead><tr><th>Asset</th><th class="r">Price</th><th class="r">Per 1 GNOT</th></tr></thead><tbody>${assets}</tbody></table></div>` : `<div class="empty">No prices yet.</div>`}</div>
      <div class="card card-pad"><h2>How prices protect you</h2><div class="explain">
        <p><b>Time-averaged.</b> Liquidations use the ${win}-minute average, never the live price, so one large trade or a brief wick cannot trigger them.</p>
        <p><b>Spike brake.</b> If the live price runs away from the average, new borrowing and collateral withdrawals pause until it settles. Repaying and adding collateral always work.</p>
        <p><b>Fails closed.</b> If the pool is halted, lacks price history, or its code is swapped, the feed pauses rather than guess, and liquidations wait.</p>
        <p><b>Isolated.</b> Each market has its own settings, so a problem in one cannot spread to another.</p>
      </div></div>
    </div>
    <h2 style="margin:24px 0 12px">Feeds</h2>
    <div class="grid-2">${feeds}</div>`;
}

// ---------- Season (testnet only) ----------
// Plain symbols every font has: emoji render as empty boxes on some devices.
const BADGE_ICON = { explorer: "◎", survivor: "☂", liquidator: "⚡", bughunter: "⚑" };
const BADGE_GO = { explorer: ["#/", "Open the markets"], survivor: [null, "Hold a loan through the next storm"], liquidator: ["#/liquidations", "Find positions to liquidate"], bughunter: [null, "Report a reproducible bug"] };

function viewSeason() {
  const s = state.season;
  if (!s) return loading();
  if (s.error) return `<div class="card empty">Season data unavailable: ${esc(s.error)}</div>`;
  const held = new Set((state.holder?.awards || []).map((a) => a.badge));
  const reasons = Object.fromEntries((state.holder?.awards || []).map((a) => [a.badge, a.reason]));
  const n = held.size;
  const steps = [1, 2, 3, 4].map((k) => `<div class="mint-step${n >= k ? " got" : ""}${n === k ? " here" : ""}">
      <div class="mint-badges">${k === 4 ? "All 4" : k} badge${k === 1 ? "" : "s"}</div>
      <div class="mint-n">${s.mints[k]}</div><div class="mint-label">free mint${s.mints[k] === 1 ? "" : "s"}</div></div>`).join("");
  const badges = s.badges.map((b) => {
    const got = held.has(b.id);
    const [href, cta] = BADGE_GO[b.id] || [null, ""];
    return `<div class="badge-card${got ? " got" : ""}">
      <div class="badge-icon" aria-hidden="true">${BADGE_ICON[b.id] || "★"}</div>
      <div><div class="badge-name">${esc(b.name)} ${got ? `<span class="badge good">Earned</span>` : ""}</div>
      <div class="muted">${esc(b.how)}</div>
      ${got ? `<div class="note">${esc(reasons[b.id] || "")}</div>` : (href ? `<a class="note" href="${href}">${esc(cta)} →</a>` : `<div class="note">${esc(cta)}</div>`)}</div>
    </div>`;
  }).join("");
  const now = Math.floor(Date.now() / 1000);
  const storms = s.storms.length ? s.storms.slice().sort((a, b) => a.start - b.start).map((st) => {
    const status = now < st.start ? `<span class="badge accent">${countdown(st.start)}</span>`
      : now <= st.end ? `<span class="badge bad">Live now</span>` : `<span class="badge">Finished</span>`;
    return `<tr><td>${when(st.start)}</td><td>${esc(st.title)}</td><td class="r">${status}</td></tr>`;
  }).join("") : "";
  const board = s.leaderboard.length ? s.leaderboard.map((r, i) => `<tr${r.address === wallet.address ? ' class="me"' : ""}>
      <td>${i + 1}</td><td class="mono">${esc(short(r.address))}</td>
      <td>${r.badges.split(",").filter(Boolean).map((b) => `<span title="${esc(b)}">${BADGE_ICON[b] || "★"}</span>`).join(" ")}</td>
      <td class="r">${r.mints}</td></tr>`).join("") : "";
  return `<div class="page-head"><div><h1>Testnet season</h1>
    <p>Earn badges by using Deloan on testnet. Each badge counts toward free mints of the Founding Member NFT on mainnet.</p></div></div>
    ${s.finalized ? `<div class="banner" style="margin:0 0 16px;width:100%">The season has ended. Badges and free mints are final.</div>` : ""}
    <div class="card card-pad"><div class="section-title"><h2>Free mints</h2>${wallet.address ? `<span class="muted">You have ${n} badge${n === 1 ? "" : "s"}: <b>${s.mints[n]}</b> free mint${s.mints[n] === 1 ? "" : "s"}</span>` : `<button class="btn btn-sm btn-primary" data-act="connect">Connect to see yours</button>`}</div>
      <div class="mint-steps">${steps}</div>
      <p class="note">The Founding Member NFT carries rights, not income: a signal vote on what Deloan does next, early access to new markets, and a place on the founders page.</p></div>
    <div class="badge-grid">${badges}</div>
    <div class="grid-2" style="margin-top:16px">
      <div class="card"><div class="card-pad"><h2>Storms</h2><p class="muted" style="margin:6px 0 0">Announced price crashes. Keep your loan healthy to earn Storm Survivor; liquidate the ones who don't.</p></div>
        ${storms ? `<div class="table-wrap"><table><tbody>${storms}</tbody></table></div>` : `<div class="empty">No storm announced yet.</div>`}</div>
      <div class="card"><div class="card-pad"><h2>Leaderboard</h2><p class="muted" style="margin:6px 0 0">${s.holders} address${s.holders === 1 ? "" : "es"} with badges.</p></div>
        ${board ? `<div class="table-wrap"><table><thead><tr><th>#</th><th>Address</th><th>Badges</th><th class="r">Mints</th></tr></thead><tbody>${board}</tbody></table></div>` : `<div class="empty">No badges yet. Be first.</div>`}</div>
    </div>`;
}

function loading(lines = 4) {
  return `<div class="card card-pad">${Array.from({ length: lines }, (_, i) => `<div class="skel" style="height:16px;margin:10px 0;width:${90 - i * 12}%">.</div>`).join("")}</div>`;
}

// ---------- shell ----------

function route() {
  const h = location.hash.replace(/^#\/?/, "");
  const [a, b] = h.split("/");
  if (a === "market" && b) return { name: "market", id: b };
  if (a === "dashboard") return { name: "dashboard" };
  if (a === "oracle") return { name: "oracle" };
  if (a === "liquidations") return { name: "liquidations" };
  if (a === "governance") return { name: "governance" };
  if (a === "season" && net.season) return { name: "season" };
  return { name: "markets" };
}

function render() {
  const r = route();
  document.querySelectorAll(".nav a").forEach((a) =>
    a.classList.toggle("active", a.dataset.route === (r.name === "market" ? "markets" : r.name)));
  const focused = document.activeElement?.id === "amount";
  const caret = focused ? document.activeElement.selectionStart : null;

  let html = state.error && !state.markets
    ? `<div class="card empty">Cannot reach the chain right now (${esc(state.error)}). Retrying…</div>`
    : r.name === "market" ? viewMarket(r.id)
    : r.name === "dashboard" ? viewDashboard()
    : r.name === "oracle" ? viewOracle()
    : r.name === "liquidations" ? viewLiquidations()
    : r.name === "governance" ? viewGovernance()
    : r.name === "season" ? viewSeason()
    : viewMarkets();
  $("#app").innerHTML = html;

  if (focused) {
    const i = $("#amount");
    if (i) { i.focus(); i.setSelectionRange(caret, caret); }
  }
  renderHeader();
}

function renderHeader() {
  $("#nav-season").hidden = !net.season;
  $("#net-badge").textContent = net.name;
  $("#net-badge").className = `badge ${net.key === "mainnet" ? "good" : "accent"}`;
  const c = $("#connect");
  c.textContent = wallet.address ? short(wallet.address) : "Connect wallet";
  c.className = wallet.address ? "btn" : "btn btn-primary";
  const b = $("#banner");
  if (wallet.wrongNetwork) {
    b.hidden = false;
    b.innerHTML = `Your wallet is on <b>${esc(wallet.chainId)}</b>; this site uses <b>${esc(net.chainId)}</b>. <button class="btn btn-sm" data-act="switch">Switch network</button>`;
  } else if (!wallet.installed && wallet.address === null && route().name === "market") {
    b.hidden = true;
  } else {
    b.hidden = true;
  }
  const link = $("#realm-link");
  if (net.explorer) link.href = `${net.explorer}/${net.realm.replace(/^gno\.land\//, "")}`;
  else link.hidden = true;
}

function toast(text, kind = "") {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = text;
  $("#toasts").appendChild(el);
  setTimeout(() => el.remove(), kind === "bad" ? 12000 : 7000);
}

async function submit(calls, done) {
  state.busy = true; render();
  try {
    const hash = await wallet.send(calls);
    toast(`Done. Transaction ${hash ? hash.slice(0, 10) + "…" : "sent"}.`, "good");
    done?.();
  } catch (e) {
    toast(e.message || String(e), "bad");
  } finally {
    state.busy = false;
    await refreshAll();
  }
}

// ---------- events ----------

document.addEventListener("click", async (e) => {
  const el = e.target.closest("[data-act],[data-tab]");
  if (!el) return;
  if (el.dataset.tab) { state.panel = { tab: el.dataset.tab, text: "" }; render(); return; }
  const act = el.dataset.act;
  try {
    if (act === "connect") { await wallet.connect(); return; }
    if (act === "switch") { await wallet.switchNetwork(); return; }
    if (act === "reload-liq") { await refreshLiquidations(); render(); return; }
    if (act === "faucet" && net.faucets) {
      const t = net.faucets.tokens[Number(el.dataset.i) || 0];
      await submit([{ pkg: t.pkg, func: t.func, args: [], gas: 20e6 }]);
      return;
    }
    const r = route();
    if (act === "max" && r.name === "market") {
      const m = market(r.id), pos = state.positions[m.id], cfg = TABS[state.panel.tab];
      const a = analyse(m, pos, state.panel.tab, "");
      state.panel.text = units(a.max, m[cfg.side].decimals, m[cfg.side].decimals).replace(/,/g, "");
      render(); return;
    }
    if (act === "submit" && r.name === "market") {
      const m = market(r.id), pos = state.positions[m.id];
      const a = analyse(m, pos, state.panel.tab, state.panel.text);
      if (!a.ok) return;
      await submit(a.plan.calls, () => { state.panel.text = ""; });
      return;
    }
    if (act === "liquidate") {
      const m = market(el.dataset.market);
      const debt = BigInt(el.dataset.debt);
      const p = plan("Liquidate", { realm: net.realm, realmAddress: state.admin.realmAddress, market: m,
        wallet: { tokens: state.tokens }, amount: debt, args: [el.dataset.account] });
      if (spendable(m.loan) < debt / 2n) { toast(`You need ${m.loan.symbol} to repay the loan you liquidate.`, "bad"); return; }
      await submit(p.calls);
    }
  } catch (err) {
    toast(err.message || String(err), "bad");
  }
});

document.addEventListener("input", (e) => {
  if (e.target.id !== "amount") return;
  state.panel.text = e.target.value;
  render();
});

$("#connect").addEventListener("click", async () => {
  if (wallet.address) return;
  try { await wallet.connect(); } catch (e) { toast(e.message, "bad"); }
});

$("#theme").addEventListener("click", () => {
  const root = document.documentElement;
  const dark = root.dataset.theme ? root.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
  root.dataset.theme = dark ? "light" : "dark";
  try { localStorage.setItem("theme", root.dataset.theme); } catch {}
});
try { const t = localStorage.getItem("theme"); if (t) document.documentElement.dataset.theme = t; } catch {}

window.addEventListener("hashchange", async () => {
  state.panel = { tab: "supply", text: "" };
  render();
  window.scrollTo(0, 0);
  if (route().name === "liquidations") { await refreshLiquidations(); render(); }
  if (["season", "dashboard"].includes(route().name)) { await refreshSeason(); render(); }
});

// Reconnect silently if this site was approved before.
(async () => {
  render();
  await refreshAll();
  if (wallet.installed) {
    try { const r = await window.adena.GetAccount(); if (r.status === "success") await wallet.refresh(); } catch {}
  }
  setInterval(() => { if (!state.busy && document.activeElement?.id !== "amount") refreshAll(); }, 20000);
})();
