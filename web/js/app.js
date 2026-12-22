import { pickNetwork, explorerUrl, offeredNetworks, DEFAULT_NETWORK } from "./config.js";
import { DEV } from "./build.js";
import { Chain, ChainError, readPages } from "./chain.js";
import { Wallet, UnclearError } from "./wallet.js";
import { pkgAddress } from "./address.js";
import { checkMarkets, checkAdmin, adminProblem, checkPosition, checkWallet, checkLiqPage,
  checkGovConfig, checkVoter, checkHolder, checkProposal, checkProposals } from "./trust.js";
import { plan, limit, check, repayOffer, liquidationMax, liquidationDefault, checkLiquidation, liquidationSeize, withdrawHold, liquidationHold, healthOf,
  FULL_LIQUIDATION_HF, GAS_RESERVE } from "./plan.js";
import { WAD, PRICE_SCALE, units, compact, pct, ratio, price, parseUnits, parseAmount, short, clock, when, countdown, esc } from "./fmt.js";

const net = pickNetwork();
// The headless wallet shim (web/dev/mock-adena.js) loads only in a development
// copy: publish.sh ships neither web/dev nor a build.js with DEV set.
if (DEV && net.chainId === "dev" && new URLSearchParams(location.search).get("mock")) await import("../dev/mock-adena.js");
const chain = new Chain(net);
const wallet = new Wallet(net, () => {
  // One account's figures never show under another's address.
  if (state.account !== wallet.address) {
    state.positions = {}; state.tokens = {}; state.native = 0n; state.failed.user = ""; state.userAt = 0;
    state.account = wallet.address; state.liqSel = null;
  }
  Promise.all([refreshUser(), refreshSeason(), refreshGov()]).then(render);
});
const $ = (s) => document.querySelector(s);

// The address users approve: derived from the realm path, never a node's word.
let SPENDER = null, spenderError = "";
try { SPENDER = await pkgAddress(net.realm); } catch (e) { spenderError = e.message; }
// Likewise governance's, which voters approve to lock their tokens.
let GOV_ADDRESS = null;
if (net.gov) try { GOV_ADDRESS = await pkgAddress(net.gov); } catch { /* checkGovConfig reports it */ }

const state = {
  markets: null, admin: null, trust: "", notLive: false,
  // Why the latest read failed ("" when it worked); the figures on screen are
  // then from readAt (markets) and userAt (the account), and actions stay off
  // until a read succeeds.
  failed: { markets: "", user: "" }, readAt: 0, userAt: 0,
  account: null, positions: {}, tokens: {}, native: 0n,
  liq: {}, liqSel: null, panel: { tab: "supply", text: "" }, busy: false,
  season: null, holder: null, username: null,
  usdGnot: null, usdTried: 0,
  gov: null, form: { pkind: "params" },
};

const ALL = 1n << 62n;            // "everything" for Withdraw
const LIQ_PAGE = 100;             // borrowers per LiquidatableJSON call
const LIQ_MAX_PAGES = 25;         // pages per market per scan
const LIQ_CEILING_PAGES = 100;    // pages per market per refresh, however far scanned

// ---------- data ----------

async function refreshMarkets() {
  try {
    const [markets, admin] = await Promise.all([chain.json("MarketsJSON()"), chain.json("AdminJSON()")]);
    const ms = checkMarkets(net, markets), ad = checkAdmin(admin);
    state.markets = ms;
    state.admin = ad;
    state.trust = spenderError || adminProblem(admin, SPENDER);
    state.failed.markets = "";
    state.notLive = false;
    state.readAt = Date.now();
  } catch (e) {
    // Until the markets realm is deployed the node says it has no such
    // package: the page then says Deloan is not open here yet, not an error.
    state.notLive = e instanceof ChainError && String(e.detail || "").includes(`package not found: ${net.realm}`);
    state.failed.markets = e.message || String(e);
  }
}

async function refreshUser() {
  if (!wallet.address || wallet.wrongNetwork || !state.markets) {
    state.positions = {}; state.tokens = {}; state.native = 0n; state.failed.user = "";
    return;
  }
  const a = wallet.address, ms = state.markets;
  try {
    const [toks, native, ...pos] = await Promise.all([
      chain.json(`WalletJSON("${a}")`),
      chain.nativeBalance(a),
      ...ms.map((m) => chain.json(`PositionJSON(${m.id}, "${a}")`)),
    ]);
    if (a !== wallet.address) return; // the account changed meanwhile; its own read follows
    const tokens = checkWallet(net, toks);
    const positions = Object.fromEntries(ms.map((m, i) => [m.id, checkPosition(pos[i], a)]));
    state.tokens = tokens;
    state.native = native;
    state.positions = positions;
    state.failed.user = "";
    state.userAt = Date.now();
  } catch (e) {
    if (a !== wallet.address) return;
    if (!state.failed.user) toast(`Could not load your position: ${e.message}`, "bad");
    state.failed.user = e.message || String(e);
  }
}

// Every page of LiquidatableJSON for one market, from `after`. A page can be
// short, even empty, and still have a cursor: only next === "" ends the scan.
async function scanLiquidations(m, after = "", maxPages = LIQ_MAX_PAGES) {
  try {
    return await readPages((cursor) => chain.json(`LiquidatableJSON(${m.id}, "${cursor}", ${LIQ_PAGE})`).then(checkLiqPage),
      { after, maxPages });
  } catch (e) {
    return { items: [], next: "", error: e.message || String(e) };
  }
}

async function refreshLiquidations() {
  if (!state.markets) return;
  const out = {};
  // As deep as the last scan went ("Scan further" adds pages), within a ceiling.
  await Promise.all(state.markets.map(async (m) => {
    const pages = Math.min(Math.max(LIQ_MAX_PAGES, state.liq[m.id]?.pages || 0), LIQ_CEILING_PAGES);
    out[m.id] = await scanLiquidations(m, "", pages);
  }));
  state.liq = out;
}

// Carries on a scan that stopped at the page limit.
async function moreLiquidations(id) {
  const m = market(id), l = state.liq[id];
  if (!m || !l?.next) return;
  const r = await scanLiquidations(m, l.next);
  state.liq[id] = r.error ? { ...l, moreError: r.error } : { ...r, items: [...l.items, ...r.items], pages: l.pages + r.pages };
}

async function refreshSeason() {
  if (!net.season) return;
  try {
    state.season = await chain.jsonAt(net.season, "SeasonJSON(20)");
    state.holder = wallet.address && !wallet.wrongNetwork ? await chain.jsonAt(net.season, `HolderJSON("${wallet.address}")`) : null;
    if (state.season.usernameRequired) await refreshUsername();
  } catch (e) {
    state.season = { error: e.message };
  }
}

// The connected address's gno.land username (r/sys/users) and the current
// registration price (r/sys/namereg/v0). { available: false } where the
// registry does not exist (the private preview chain).
const USERS = "gno.land/r/sys/users", NAMEREG = "gno.land/r/sys/namereg/v0";
async function refreshUsername() {
  const a = wallet.address && !wallet.wrongNetwork ? wallet.address : null;
  try {
    const page = await chain.abci("vm/qrender", `${NAMEREG}:`);
    const m = page.match(/\((\d+)ugnot\)/);
    const u = { available: true, price: m ? BigInt(m[1]) : 0n, paused: /This realm is paused/.test(page), name: null };
    if (a) {
      const r = await chain.abci("vm/qeval", `${USERS}.ResolveAddress("${a}")`);
      // A registered user prints as (&(struct{(addr .uverse.address),("name" string),(deleted bool)} ...)).
      if (!r.startsWith("(nil")) u.name = (r.match(/\("([^"]*)" string\),\((false|true) bool\)/) || [])[1] || "registered";
    }
    state.username = u;
  } catch {
    state.username = { available: false };
  }
}

// The format namereg's ValidateNymFormat checks: nym- + 5 to 13 letters + 3
// digits. Reserved names and prefixes are left to the registry, which
// refuses them itself.
const NYM_RE = /^nym-[a-z]{5,13}\d{3}$/;
const nymError = (name) => NYM_RE.test(name) ? "" : "Use nym- then 5 to 13 lowercase letters, then 3 digits, like nym-alice123.";

function usernameCard() {
  const s = state.season, u = state.username;
  if (!s?.usernameRequired) return "";
  const head = `<h2>Your gno.land username</h2><p class="muted sub">Badges count only for addresses with a registered gno.land username. It is free and takes one transaction.</p>`;
  if (!wallet.address) return `<div class="card card-pad">${head}<div class="mt-12"><button class="btn btn-sm btn-primary" data-act="connect">Connect to check yours</button></div></div>`;
  if (!u) return `<div class="card card-pad">${head}${loading(1)}</div>`;
  if (!u.available) return `<div class="card card-pad">${head}<p class="note">The username registry is not on this network.</p></div>`;
  if (u.name) return `<div class="card card-pad">${head}<p class="line"><span class="badge good">Registered</span> <b class="mono">${esc(u.name)}</b>: your badges count.</p></div>`;
  const name = (state.form.uname || "").trim();
  const err = name ? nymError(name) : "";
  const price = u.price > 0n ? `${units(u.price, 6)} GNOT` : "free";
  return `<div class="card card-pad">${head}
    <div class="power-actions mt-12">
      <div class="field lock-field"><div class="field-row"><input id="uname" data-bind="uname" autocomplete="off" spellcheck="false" placeholder="nym-alice123" aria-label="gno.land username to register" value="${esc(state.form.uname || "")}"></div></div>
      <button class="btn btn-primary" data-act="register-name" ${!name || err || u.paused || state.busy ? "disabled" : ""}>Register (${price})</button>
    </div>
    <p class="${err ? "bad-text" : "note"} mt-8">${err ? esc(err) : u.paused ? "Registration is paused by gno.land governance right now." : "Format: nym-, 5 to 13 lowercase letters, 3 digits. It also lets you publish code under that name on gno.land."}</p>
  </div>`;
}

// Governance reads. The token voters lock and the address they approve for it
// are the pinned ones (config.js govToken, the gov realm's derived address);
// a node that reports others turns governance actions off (state.gov.trust).
async function refreshGov() {
  if (!net.gov) return;
  try {
    const cfg = checkGovConfig(net, await chain.jsonAt(net.gov, "ConfigJSON()"), GOV_ADDRESS);
    const props = checkProposals(await chain.jsonAt(net.gov, "ProposalsJSON(0, 20)"));
    const g = { cfg, props, voter: null, holder: null, bal: 0n, allowance: 0n, trust: cfg.problem };
    const a = wallet.address && !wallet.wrongNetwork ? wallet.address : null;
    if (a && net.govToken && GOV_ADDRESS) {
      const tokRealm = net.govToken.realm;
      [g.voter, g.holder, g.bal, g.allowance] = await Promise.all([
        chain.jsonAt(net.gov, `VoterJSON("${a}")`).then((v) => checkVoter(v, a)),
        chain.jsonAt(net.founders, `HolderJSON("${a}")`).then((h) => checkHolder(h, a)),
        chain.intAt(tokRealm, `BalanceOf("${a}")`),
        chain.intAt(tokRealm, `Allowance("${a}", "${GOV_ADDRESS}")`),
      ]);
      // Open proposals again with this voter, to know what it can still cast.
      g.props = await Promise.all(props.map((p) => !p.malformed && p.status === "voting"
        ? chain.jsonAt(net.gov, `ProposalJSON(${p.id}, "${a}")`).then(checkProposal) : p));
    }
    state.gov = g;
  } catch (e) {
    state.gov = { error: e.message };
  }
}

// GNOT's USD price for display, tried at most once a minute. Development
// copies only: no network of a published copy uses an outside price source,
// since the app's Content-Security-Policy lets it reach the RPC nodes alone.
async function refreshUsd() {
  if (net.usd?.kind !== "coingecko" || Date.now() - state.usdTried < 60_000) return;
  state.usdTried = Date.now();
  try {
    const r = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${net.usd.id}&vs_currencies=usd`, { cache: "no-store" });
    const p = (await r.json())?.[net.usd.id]?.usd;
    if (typeof p === "number" && p > 0) state.usdGnot = p;
  } catch { /* keep the last price, or show GNOT */ }
}

async function refreshAll() {
  // A network without Deloan has nothing to read.
  if (!net.deployed) { render(); return; }
  await Promise.all([refreshMarkets(), refreshUsd()]);
  await refreshUser();
  if (route().name === "governance") await refreshGov();
  if (route().name === "liquidations") await refreshLiquidations();
  if (["season", "dashboard"].includes(route().name)) await refreshSeason();
  render();
}

// ---------- helpers ----------

const market = (id) => state.markets?.find((m) => String(m.id) === String(id));
// The chain's time now, in seconds: its clock at the last markets read (a
// market's `now`) plus the time since, so a browser clock that is off does
// not move when withdrawals and liquidations reopen.
const chainNow = (m) => Number.isSafeInteger(m?.now) && state.readAt
  ? m.now + Math.floor((Date.now() - state.readAt) / 1000)
  : Math.floor(Date.now() / 1000);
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
  if (m.untrusted) return `<span class="badge bad" title="${esc(m.untrusted)}">Not verified</span>`;
  if (m.paused) return `<span class="badge bad">Paused</span>`;
  if (m.frozen) return `<span class="badge warn">Frozen</span>`;
  return `<span class="badge good">Active</span>`;
}

// Why actions are off right now, or "": figures that may be out of date, or a
// node whose answers disagree with what this app pins (config.js).
function blocked(m) {
  if (state.failed.markets || (wallet.address && state.failed.user)) {
    return "The figures on this page may be out of date: the latest read from the chain failed. Actions are off until a fresh read succeeds.";
  }
  if (state.trust) return `Actions are off: ${state.trust.replace(/\.$/, "")}.`;
  if (m?.untrusted) return `Actions are off for this market: ${m.untrusted}.`;
  return "";
}

function oracleBadge(m) {
  const s = m.oracle.status;
  const cls = s === "ok" ? "good" : s === "moving" || s === "thin" ? "warn" : "bad";
  const label = s === "ok" ? "Price feed live" : s === "moving" ? "Price moving" : s === "thin" ? "Pool too thin" : "Price feed paused";
  const tip = m.oracle.reason ? ` title="${esc(m.oracle.reason)}"` : "";
  return `<span class="badge ${cls}"${tip}>${label}</span>`;
}

function meter(used, cap, label, t) {
  const u = BigInt(used), c = BigInt(cap);
  const share = c > 0n ? Number((u * 10000n) / c) / 100 : 0;
  const cls = share > 90 ? "bad" : share > 75 ? "warn" : "";
  return `<div class="meter-row">
    <div class="meter-label"><span>${label}</span><span class="num">${compact(u, t.decimals)} / ${compact(c, t.decimals)}</span></div>
    <div class="meter ${cls}"><span data-pct="${Math.min(share, 100)}"></span></div>
  </div>`;
}

// Health factors on screen: null is "no loan", undefined is "a loan, but no
// price to judge it by" (plan.js healthOf, hfOf).
const hfText = (hf) => hf === null ? "Safe" : hf === undefined ? "Unknown" : ratio(hf);
function hfClass(hf) {
  if (hf === null) return "good";
  if (hf === undefined) return "warn";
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
    <p>Lend. Borrow. Put your assets to work. Each market is isolated: a problem in one cannot spread to another.</p></div></div>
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
      ${f.gnot ? `<a class="btn" href="${esc(f.gnot)}" target="_blank" rel="noopener">GNOT from the gno.land faucet ↗</a>` : ""}
      ${f.tokens.map((t, i) => `<button class="btn btn-primary" data-act="faucet" data-i="${i}" ${ok ? "" : "disabled"}>Get ${units(t.amount, t.decimals, 0)} ${esc(t.symbol)}</button>`).join("")}
    </div>
    <div class="note">${f.gnot ? "For GNOT, pick the Onyx faucet on that page. " : ""}${wallet.address
      ? `Each faucet here gives once every ${esc(f.cooldown)} to each wallet account (not to contracts), and at most ${f.dailyDraws} times per UTC day for everyone together; when a day's draws run out it refuses until 00:00 UTC.`
      : "Connect a wallet to use the faucets."}</div>
  </div>`;
}

const TABS = {
  supply:     { label: "Supply",   side: "loan",       func: "Supply" },
  withdraw:   { label: "Withdraw", side: "loan",       func: "Withdraw" },
  borrow:     { label: "Borrow",   side: "loan",       func: "Borrow" },
  collateral: { label: "+ Collateral", side: "collateral", func: "SupplyCollateral", verb: "Add collateral" },
  release:    { label: "− Collateral", side: "collateral", func: "WithdrawCollateral", verb: "Remove collateral" },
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
    <div class="stat"><div class="stat-label">Supply APR</div><div class="stat-value good">${pct(m.supplyApr)}</div><div class="stat-sub">paid to lenders</div></div>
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
      <dt>Smallest loan</dt><dd>${BigInt(m.params.minDebt ?? "0") > 0n ? amt(m.params.minDebt, L) : "No minimum"}</dd>
      <dt>Protocol share of fees</dt><dd>${pct(m.params.reserveFactor, 0)}</dd>
    </dl>
    <div class="meters">
      ${meter(m.supplied, m.params.supplyCap, "Supply cap", L)}
      ${meter(m.borrowed, m.params.borrowCap, "Borrow cap", L)}
      ${meter(m.collateralTotal, m.params.collateralCap, "Collateral cap", C)}
    </div>
    <p class="note">Rates move with utilization: ${pct(m.params.rateBase, 0)} base, rising to ${pct(BigInt(m.params.rateBase) + BigInt(m.params.rateKink) * BigInt(m.params.rateSlope1) / WAD, 1)} at ${pct(m.params.rateKink, 0)} utilization, then steeply to push borrowers to repay.</p>
  </div>`;

  let posCard;
  if (!wallet.address) {
    posCard = `<div class="card card-pad"><h2>Your position</h2><p class="muted">Connect a wallet to supply, borrow or see your position.</p>
      <button class="btn btn-primary btn-block" data-act="connect">Connect wallet</button></div>`;
  } else if (!pos) {
    posCard = `<div class="card card-pad"><h2>Your position</h2>${loading(3)}</div>`;
  } else {
    const hf = healthOf(pos), unknown = hf === undefined;
    const hfNum = hf === null || unknown ? null : Number(BigInt(hf)) / 1e18;
    const mark = hfNum === null ? 100 : Math.max(0, Math.min(100, ((hfNum - 0.8) / 1.2) * 100));
    posCard = `<div class="card card-pad">
      <div class="section-title"><h2>Your position</h2>${pos.liquidatable ? `<span class="badge bad">Liquidatable</span>` : ""}</div>
      <div class="health"><span class="health-value ${hfClass(hf)}">${hfText(hf)}</span><span class="muted">health factor</span></div>
      ${unknown ? `<p class="note">The price feed is down, so the health of this loan is not known. If the price comes back lower, the loan can be liquidated at once. Repaying and adding collateral work meanwhile.</p>` : `<div class="health-bar"><i data-pct="${mark}"></i></div>
      <div class="health-scale"><span>Liquidation below 1.00</span><span>Safer</span></div>`}
      <dl class="kv mt-16">
        <dt>Supplied</dt><dd>${amt(pos.supplied, L)}</dd>
        <dt>Collateral</dt><dd>${amt(pos.collateral, C)}</dd>
        <dt>Debt</dt><dd>${amt(pos.debt, L)}</dd>
        <dt>Can still borrow</dt><dd>${pos.maxBorrow === null ? "n/a" : amt(pos.maxBorrow, L)}</dd>
        <dt>Liquidation price</dt><dd>${pos.liquidationPrice ? `${price(pos.liquidationPrice, L.decimals, C.decimals)} ${esc(L.symbol)}` : "n/a"}</dd>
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
        <button class="link-btn" data-act="max" ${a.blocked ? "disabled" : ""}>MAX</button><span class="unit">${esc(t.symbol)}</span>
      </div>
    </div>
    <div class="preview" id="preview">${a.preview}</div>
    ${a.steps}
    <button class="btn btn-primary btn-block" data-act="submit" ${a.ok && !state.busy ? "" : "disabled"}>${state.busy ? busyText() : esc(cfg.verb || cfg.label)}</button>
    <div class="error">${esc(a.error || "")}</div>
    ${t.wrapsNative ? `<p class="note">GNOT is wrapped and unwrapped for you in the same transaction.</p>` : ""}
  </div>`;
}

// Everything the panel shows for a tab and typed amount. The limits and the
// contract's refusals live in plan.js (limit, check).
function analyse(m, pos, tab, text) {
  const cfg = TABS[tab], t = m[cfg.side];
  const coll = BigInt(pos.collateral), debt = BigInt(pos.debt);
  const { max, label } = limit(tab, { market: m, position: pos, spendable: spendable(t) });
  const now = chainNow(m);
  // Lenders' withdrawals wait with liquidations after an unpause: the tab says
  // until when before anything is typed.
  const out = { max, limitLabel: label, ok: false, error: "", preview: "", steps: "",
    blocked: blocked(m) || (tab === "withdraw" ? withdrawHold(m, now) : "") };
  if (out.blocked) { out.error = out.blocked; return out; }
  if (!text) return out;
  const parsed = parseAmount(text, t.decimals);
  if (parsed.error) { out.error = parsed.error; return out; }
  const amount = parsed.value;
  if (amount === 0n) return out;
  out.error = check(tab, { market: m, position: pos, amount, max, label, token: t, now });
  if (out.error) return out;

  let nColl = coll, nDebt = debt;
  if (tab === "borrow") nDebt = debt + amount;
  if (tab === "repay") nDebt = amount >= debt ? 0n : debt - amount;
  if (tab === "collateral") nColl = coll + amount;
  if (tab === "release") nColl = coll - amount;
  if (["borrow", "repay", "collateral", "release"].includes(tab)) {
    const before = hfOf(m, coll, debt), after = hfOf(m, nColl, nDebt);
    out.preview = `Health factor <b class="num">${hfText(before)}</b><span class="arrow">→</span><b class="num health-value inline ${hfClass(after)}">${hfText(after)}</b>`;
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
  const ctx = { realm: net.realm, realmAddress: SPENDER, market: m, wallet: { tokens: state.tokens }, amount };
  // "Everything" requests: let the realm settle the exact figure.
  if (tab === "withdraw" && amount === BigInt(pos.supplied)) { ctx.amount = ALL; ctx.unwrap = amount; }
  const all = tab === "repay" && amount >= BigInt(pos.debt);
  if (all) ctx.amount = repayOffer(amount, BigInt(pos.debt), spendable(m.loan));
  const p = plan(cfg.func, ctx);
  if (all) p.steps.find((s) => s.kind === "call").all = true;
  return p;
}

const stepText = (m) => (s) => {
  const t = { Supply: m.loan, Withdraw: m.loan, Borrow: m.loan, Repay: m.loan, Liquidate: m.loan, SupplyCollateral: m.collateral, WithdrawCollateral: m.collateral };
  switch (s.kind) {
    case "wrap": return `<li>Wrap ${units(s.amount, 6)} GNOT</li>`;
    case "approve": return `<li>Allow the market to take ${units(s.amount, s.token.decimals)} ${esc(s.token.symbol)}</li>`;
    case "unwrap": return `<li>Unwrap ${units(s.amount, 6)} GNOT back to your wallet</li>`;
    default: {
      const tok = t[s.func];
      const shown = `${units(s.amount, tok.decimals)} ${esc(tok.symbol)}`;
      if (s.all) return `<li>Repay the whole loan, offering up to ${shown}: only what is owed is taken</li>`;
      if (s.func === "Liquidate") return `<li>Repay up to ${shown} of the loan and receive collateral</li>`;
      const label = { Supply: "Supply", Withdraw: "Withdraw", Borrow: "Borrow", Repay: "Repay", SupplyCollateral: "Add as collateral", WithdrawCollateral: "Remove collateral" }[s.func] || s.func;
      return `<li>${label} ${s.amount >= ALL ? "everything" : shown}</li>`;
    }
  }
};

function viewLiquidations() {
  if (!state.markets) return loading();
  const blocks = state.markets.map((m) => {
    const l = state.liq[m.id];
    const off = blocked(m);
    // Just unpaused: the realm lists no one until liquidations reopen.
    const hold = liquidationHold(m, chainNow(m));
    let body;
    if (!l) body = loading(2);
    else if (l.error) body = `<div class="empty">Could not load: ${esc(l.error)}</div>`;
    else if (m.paused) body = `<div class="empty">Market paused: liquidations wait until it resumes.</div>`;
    else if (hold) body = `<div class="empty">${esc(hold)}</div>`;
    else if (l.oracle !== "ok") body = `<div class="empty">Price feed paused: liquidations wait for a settled price.</div>`;
    else if (!l.items.length) body = `<div class="empty">No position can be liquidated right now${l.next ? " among the borrowers scanned so far" : ""}.</div>`;
    else body = `${off ? `<p class="note card-pad pt-0">${esc(off)}</p>` : ""}<div class="table-wrap"><table><thead><tr><th>Borrower</th><th class="r">Debt</th><th class="r">Collateral</th><th class="r">Health</th><th></th></tr></thead><tbody>
      ${l.items.map((i) => liqRow(m, i, off)).join("")}
      </tbody></table></div>`;
    // The scan stops after LIQ_MAX_PAGES pages; the rest is one click away.
    const more = l && !l.error && l.next ? `<div class="card-pad scan-more"><span class="muted">${l.pages} pages of borrowers scanned; more remain.${l.moreError ? ` Could not read further: ${esc(l.moreError)}.` : ""}</span>
      <button class="btn btn-sm" data-act="liq-more" data-market="${m.id}" ${state.busy ? "disabled" : ""}>Scan further</button></div>` : "";
    return `<div class="card"><div class="card-pad section-title m-0"><h2>${title(m)}</h2>
      <span class="muted">Bonus ${pct(m.params.liquidationBonus, 0)}</span></div>${body}${more}</div>`;
  }).join("");
  return `<div class="page-head"><div><h1>Liquidations</h1>
    <p>Anyone can repay part of an unhealthy loan and receive the borrower's collateral plus a bonus. This keeps lenders whole; no single operator is relied on.</p></div>
    <button class="btn" data-act="reload-liq">Refresh</button></div><div class="stack">${blocks}</div>`;
}

function liqRow(m, i, off) {
  const open = state.liqSel?.market === m.id && state.liqSel.account === i.account;
  const can = wallet.address && !wallet.wrongNetwork && !off;
  return `<tr><td class="mono">${esc(short(i.account))}</td><td class="r">${amt(i.debt, m.loan, 2)}</td><td class="r">${amt(i.collateral, m.collateral, 2)}</td>
    <td class="r"><span class="badge bad">${ratio(i.healthFactor)}</span></td>
    <td class="r"><button class="btn btn-sm${open ? "" : " btn-primary"}" data-act="${open ? "liq-close" : "liq-open"}" data-market="${m.id}" data-account="${esc(i.account)}" ${can || open ? "" : "disabled"}>${open ? "Close" : "Liquidate"}</button></td></tr>
    ${open ? `<tr class="liq-form-row"><td colspan="5">${liqForm(m, i)}</td></tr>` : ""}`;
}

// The liquidator picks how much of the loan to repay. It starts at the most
// the market takes in one liquidation (the close factor's share of the debt at
// health 0.95 or more, all of it below), capped by the wallet; only that
// amount is wrapped and approved, and the market never takes more.
function liqForm(m, i) {
  const L = m.loan, C = m.collateral;
  const a = liqAnalyse(m, i, state.liqSel.text);
  const full = BigInt(i.healthFactor) < FULL_LIQUIDATION_HF;
  return `<div class="liq-form">
    <div class="field">
      <div class="field-top"><span>${full ? "Up to the whole debt (health below 0.95)" : `Up to ${pct(m.params.closeFactor, 0)} of the debt (health 0.95 or more)`}</span><span class="num">${amt(a.cap, L)}</span></div>
      <div class="field-row">
        <input id="liq-amount" inputmode="decimal" autocomplete="off" placeholder="0.00" value="${esc(state.liqSel.text)}" aria-label="Amount of the loan to repay, in ${esc(L.symbol)}">
        <button class="link-btn" data-act="liq-max">MAX</button><span class="unit">${esc(L.symbol)}</span>
      </div>
    </div>
    <div class="preview">${a.seize === null ? "" : `You receive about <b>${amt(a.seize, C)}</b>, the ${pct(m.params.liquidationBonus, 0)} bonus included.`}</div>
    ${a.steps}
    <button class="btn btn-primary btn-block" data-act="liq-submit" ${a.ok && !state.busy ? "" : "disabled"}>${state.busy ? busyText() : "Liquidate"}</button>
    <div class="error">${esc(a.error)}</div>
    <p class="note">You have ${amt(spendable(L), L)} to repay with${L.wrapsNative ? `, after keeping ${units(GAS_RESERVE, 6)} GNOT for fees` : ""}.</p>
  </div>`;
}

function liqAnalyse(m, i, text) {
  const L = m.loan;
  const out = { cap: liquidationMax(m, i), seize: null, steps: "", ok: false, error: blocked(m) || liquidationHold(m, chainNow(m)) };
  if (!out.error && (!wallet.address || wallet.wrongNetwork)) out.error = `Connect a wallet on ${net.chainId} first.`;
  if (out.error) return out;
  if (!String(text).trim()) {
    out.error = spendable(L) > 0n ? "" : checkLiquidation(m, i, 0n, 0n);
    return out;
  }
  const parsed = parseAmount(text, L.decimals);
  if (parsed.error) { out.error = parsed.error; return out; }
  out.error = checkLiquidation(m, i, parsed.value, spendable(L));
  if (out.error) return out;
  out.seize = liquidationSeize(m, i, parsed.value);
  out.plan = plan("Liquidate", { realm: net.realm, realmAddress: SPENDER, market: m, wallet: { tokens: state.tokens }, amount: parsed.value, args: [i.account] });
  out.steps = `<div class="steps">One approval in your wallet will:<ol>${out.plan.steps.map(stepText(m)).join("")}</ol></div>`;
  out.ok = true;
  return out;
}

// The borrower a liquidation form is open for, if it is still listed.
function liqSelected() {
  const sel = state.liqSel, m = sel && market(sel.market);
  const i = m && state.liq[m.id]?.items?.find((x) => x.account === sel.account);
  return i ? { m, i } : null;
}

// One queued change (trust.js checkAdmin): one the node sent malformed is
// said to be, and nothing of it is shown.
const queueRow = (x) => x.malformed
  ? `<tr><td>${x.id === null ? "?" : esc(x.id)}</td><td colspan="3"><span class="badge bad">Unreadable</span> <span class="muted">The node sent a queued change this app cannot read (${esc(x.malformed)}).</span></td></tr>`
  : `<tr><td>${esc(x.id)}</td><td><b>${esc(x.kind)}</b><div class="muted">${esc(x.summary)}</div></td><td>${when(x.eta)}<div class="muted">${countdown(x.eta)}</div></td><td class="muted">${when(x.expires)}</td></tr>`;

function viewGovernance() {
  const a = state.admin;
  if (!a || !state.markets) return loading();
  const q = a.queue.length ? `<div class="table-wrap"><table><thead><tr><th>#</th><th>Change</th><th>Executable</th><th>Expires</th></tr></thead><tbody>
    ${a.queue.map(queueRow).join("")}
    </tbody></table></div>` : `<div class="empty">Nothing queued. Any change will appear here at least ${duration(a.delay)} before it can take effect.</div>`;
  const params = `<div class="table-wrap"><table><thead><tr><th>Market</th><th class="r">Borrow limit</th><th class="r">Liquidation</th><th class="r">Bonus</th><th class="r">Borrow cap</th><th class="r">Price window</th></tr></thead><tbody>
    ${state.markets.map((m) => `<tr><td>${title(m)}</td><td class="r">${pct(m.params.maxLtv, 0)}</td><td class="r">${pct(m.params.lltv, 0)}</td><td class="r">${pct(m.params.liquidationBonus, 0)}</td><td class="r">${compact(m.params.borrowCap, m.loan.decimals)} ${esc(m.loan.symbol)}</td><td class="r">${Math.round(m.oracle.window / 60)} min</td></tr>`).join("")}
    </tbody></table></div>`;
  const head = `<div class="page-head"><div><h1>Governance</h1>
    <p>Every change to the markets is queued in public and waits at least ${duration(a.delay)}, so you can see it coming and leave. The guardian can only pause, freeze or cancel a queued change; nobody can move your funds.</p></div></div>`;
  const body = `<div class="grid-2">
      <div class="card card-pad"><h2>Roles</h2><dl class="kv mt-12">
        <dt>Owner</dt><dd class="mono">${GOV_ADDRESS && a.owner === GOV_ADDRESS ? "Governance vote" : esc(short(a.owner))}</dd>
        <dt>Guardian</dt><dd class="mono">${esc(short(a.guardian))}</dd>
        <dt>Change delay</dt><dd>${duration(a.delay)}</dd>
        <dt>Market contract</dt><dd class="mono">${esc(short(a.realmAddress))}</dd></dl></div>
      <div class="card card-pad"><h2>What each role can do</h2><dl class="kv mt-12">
        <dt>Guardian</dt><dd>Pause, freeze, veto a queued change</dd>
        <dt>Owner</dt><dd>Queue and carry out changes, lift a pause</dd>
        <dt>Anyone</dt><dd>Liquidate, read every rule on chain</dd></dl></div>
    </div>
    <div class="stack mt-16"><div class="card"><div class="card-pad"><h2>Queued changes</h2></div>${q}</div>
    <div class="card"><div class="card-pad"><h2>Risk parameters</h2></div>${params}</div></div>`;
  return net.gov ? `${viewDao()}<h2 class="h-32">Timelock and roles</h2>${body}` : head + body;
}

function duration(sec) {
  sec = Number(sec);
  const n = (v, unit) => `${v} ${unit}${v === 1 ? "" : "s"}`;
  if (sec >= 86400 && sec % 86400 === 0) return n(sec / 86400, "day");
  if (sec >= 3600) return n(Math.round(sec / 3600), "hour");
  if (sec >= 60) return n(Math.round(sec / 60), "minute");
  return n(sec, "second");
}

// ---------- Governance votes (NFTs + token) ----------

const KIND_LABEL = {
  params: "Change risk settings", list: "List a market", freeze: "Delist (freeze) a market",
  unfreeze: "Relist (unfreeze) a market", unpause: "Unpause a market", oracle: "Change a price feed",
  fee: "Change a fee recipient", cancel: "Cancel a queued change", guardian: "Set the guardian",
  "revoke-guardian": "Remove the guardian", owner: "Move the markets to a new owner",
  delay: "Change the timelock", weights: "Change voting weights", rules: "Change voting rules",
};
const GAS_GOV = { Propose: 80e6, Vote: 80e6, Execute: 200e6, ExecuteQueued: 200e6, Lock: 40e6, Unlock: 40e6, Claim: 60e6, Approve: 12e6 };

// Risk fields as the form shows them: WAD fractions in percent, caps in token units.
const PARAM_FIELDS = [
  ["maxLtv", "Borrow limit (LTV)", "pct"], ["lltv", "Liquidation threshold", "pct"],
  ["liquidationBonus", "Liquidation penalty", "pct"], ["closeFactor", "Close factor", "pct"],
  ["reserveFactor", "Reserve factor", "pct"], ["supplyCap", "Supply cap", "loan"],
  ["borrowCap", "Borrow cap", "loan"], ["collateralCap", "Collateral cap", "collateral"],
  ["rateBase", "Base rate", "pct"], ["rateSlope1", "Rate slope", "pct"],
  ["rateSlope2", "Rate slope above kink", "pct"], ["rateKink", "Kink utilization", "pct"],
];
const LAUNCH_PARAMS = { maxLtv: "40", lltv: "55", liquidationBonus: "10", closeFactor: "50", reserveFactor: "10",
  rateBase: "2", rateSlope1: "5", rateSlope2: "300", rateKink: "80" };

const pctOf = (wad) => String(Number(BigInt(wad)) / 1e16).replace(/\.0+$/, "");
const shortKey = (k) => esc(k.split("/").pop());

function fieldDisplay(key, kind, v, m) {
  if (kind === "pct") return `${pctOf(v)}%`;
  const t = m ? m[kind] : null;
  return t ? `${compact(v, t.decimals)} ${esc(t.symbol)}` : esc(v);
}

// What a proposal would do, in words.
function describe(p) {
  const a = p.args;
  if (p.kind === "params") {
    const m = market(a.market);
    const rows = PARAM_FIELDS.filter(([k]) => !m || String(m.params[k]) !== String(a.params[k])).map(([k, label, kind]) =>
      `<li>${label}: ${m ? `${fieldDisplay(k, kind, m.params[k], m)} → ` : ""}<b>${fieldDisplay(k, kind, a.params[k], m)}</b></li>`);
    return `<div class="muted">${m ? title(m) : `Market ${esc(a.market)}`}</div>${rows.length ? `<ul class="diff">${rows.join("")}</ul>` : `<div class="muted">No change from today.</div>`}`;
  }
  if (p.kind === "list") {
    const pr = a.params;
    return `<div>Borrow <b>${shortKey(a.loan)}</b> against <b>${shortKey(a.collateral)}</b></div>
      <div class="muted">Borrow limit ${pctOf(pr.maxLtv)}%, liquidation at ${pctOf(pr.lltv)}%, penalty ${pctOf(pr.liquidationBonus)}%, price averaged over ${Math.round(a.window / 60)} min.</div>
      <div class="mono faint path">${esc(a.pool)}</div>`;
  }
  if (["freeze", "unfreeze", "unpause", "oracle", "fee"].includes(p.kind)) {
    const m = market(a.market);
    return `<div class="muted">${m ? title(m) : `Market ${esc(a.market)}`}</div>`;
  }
  if (p.kind === "weights") return `<div>NFTs <b>${Number(a.nftBps) / 100}%</b>, token <b>${100 - Number(a.nftBps) / 100}%</b></div>`;
  if (p.kind === "rules") return `<div>Quorum ${Number(a.quorumBps) / 100}%, voting ${duration(a.votingPeriod)}</div>`;
  if (a.address) return `<div class="mono">${esc(short(a.address))}</div>`;
  if (a.seconds) return `<div>${duration(a.seconds)}</div>`;
  return "";
}

const STATUS_BADGE = { voting: "accent", passed: "good", executed: "good", rejected: "bad", expired: "" };

// Governance actions are off while a node's governance answers disagree with
// what this app pins (state.gov.trust), as are all actions while one is sent.
const govOff = () => state.busy || !!state.gov?.trust;

function proposalCard(p) {
  // trust.js checkProposal: one the node sent malformed is said to be, not shown.
  if (p.malformed) {
    return `<div class="card card-pad proposal"><div class="section-title m-0"><div><span class="muted">#${p.id === null ? "?" : esc(p.id)}</span><h3>Unreadable proposal</h3></div><span class="badge bad">Unreadable</span></div>
      <p class="note">The node sent a proposal this app cannot read (${esc(p.malformed)}), so it is not shown.</p></div>`;
  }
  const g = state.gov, c = g.cfg;
  const sc = Number(p.weighted.scale);
  const y = (Number(p.weighted.yes) / sc) * 100, n = (Number(p.weighted.no) / sc) * 100, ab = (Number(p.weighted.abstain) / sc) * 100;
  const q = Number(p.quorumBps) / 100;
  const nftW = Number(p.nftBps) / 100;
  const side = (label, v, of, fmt) => `<div><span class="muted">${label}</span> yes ${fmt(v.yes)}, no ${fmt(v.no)}, abstain ${fmt(v.abstain)} <span class="faint">of ${fmt(of)}</span></div>`;
  const toks = (v) => units(v, c.tokenDecimals, 0);
  const id = esc(p.id);

  let action = "";
  const now = Math.floor(Date.now() / 1000);
  if (p.status === "voting" && wallet.address && p.voter) {
    const v = p.voter;
    if (v.voted && !(v.nfts > 0 || BigInt(v.tokens) > 0n)) action = `<div class="note">Your vote is in.</div>`;
    else if (v.nfts > 0 || BigInt(v.tokens) > 0n) {
      action = `<div class="vote-row"><span class="muted">You vote with ${v.nfts ? `${esc(v.nfts)} NFT${v.nfts === 1 ? "" : "s"}` : ""}${v.nfts && BigInt(v.tokens) > 0n ? " and " : ""}${BigInt(v.tokens) > 0n ? `${toks(v.tokens)} ${esc(c.tokenSymbol)}` : ""}</span>
        <span class="vote-btns">${["yes", "no", "abstain"].map((ch) => `<button class="btn btn-sm${ch === "yes" ? " btn-primary" : ""}" data-act="gov-vote" data-id="${id}" data-choice="${ch}" ${govOff() ? "disabled" : ""}>${ch[0].toUpperCase() + ch.slice(1)}</button>`).join("")}</span></div>`;
    } else action = `<div class="note">You have no vote on this one: only NFTs and locks that existed when it opened count.</div>`;
  } else if (p.status === "passed") {
    action = `<div class="vote-row"><span class="muted">Passed. Anyone can carry it out.</span><button class="btn btn-sm btn-primary" data-act="gov-execute" data-id="${id}" ${wallet.address && !govOff() ? "" : "disabled"}>Execute</button></div>`;
  } else if (p.status === "executed") {
    const m = p.result.match(/markets action (\d+)/);
    const queued = m && state.admin?.queue.find((x) => !x.malformed && String(x.id) === m[1]);
    if (queued) {
      action = Number(queued.eta) <= now
        ? `<div class="vote-row"><span class="muted">Waited out the timelock.</span><button class="btn btn-sm btn-primary" data-act="gov-apply" data-aid="${m[1]}" ${wallet.address && !govOff() ? "" : "disabled"}>Apply now</button></div>`
        : `<div class="note">In the timelock: applies from ${when(queued.eta)} (${countdown(queued.eta)}).</div>`;
    } else action = `<div class="note">${esc(p.result)}${m ? ", and applied" : ""}.</div>`;
  }

  return `<div class="card card-pad proposal">
    <div class="section-title m-0"><div><span class="muted">#${id} ${esc(KIND_LABEL[p.kind] || p.kind)}${p.super ? ", needs two thirds" : ""}</span><h3>${esc(p.title)}</h3></div>
      <span class="badge ${STATUS_BADGE[p.status] ?? ""}">${p.status === "voting" ? `Voting, ${countdown(p.end).replace("in ", "")} left` : esc(p.status[0].toUpperCase() + p.status.slice(1))}</span></div>
    <div class="proposal-what">${describe(p)}</div>
    <div class="vote-bar" title="Share of all voting power that existed when the vote opened"><span class="y" data-pct="${y}"></span><span class="n" data-pct="${n}"></span><span class="a" data-pct="${ab}"></span><i data-pct="${Math.min(q, 100)}"></i></div>
    <div class="vote-legend"><span><i class="y"></i>Yes ${y.toFixed(1)}%</span><span><i class="n"></i>No ${n.toFixed(1)}%</span><span><i class="a"></i>Abstain ${ab.toFixed(1)}%</span><span class="faint">quorum ${q}% turnout</span></div>
    <div class="vote-sides">
      ${side(`NFTs (${nftW}%)`, p.nft, p.nftSupply, (x) => esc(x))}
      ${side(`${esc(c.tokenSymbol)} (${100 - nftW}%)`, p.tok, p.tokLocked, toks)}
    </div>
    ${action}
  </div>`;
}

function powerCard() {
  const g = state.gov, c = g.cfg;
  if (!wallet.address) return `<div class="card card-pad"><h2>Your voting power</h2><p class="muted">Connect a wallet to claim NFTs, lock ${esc(c.tokenSymbol)} and vote.</p><button class="btn btn-primary" data-act="connect">Connect wallet</button></div>`;
  if (!g.voter) return loading(3);
  const v = g.voter, dec = c.tokenDecimals, sym = esc(c.tokenSymbol);
  const now = Math.floor(Date.now() / 1000);
  const lockedUntil = Number(v.until) > now ? Number(v.until) : 0;
  const amount = parseUnits(state.form.lockAmt || "", dec);
  const canLock = amount !== null && amount > 0n && amount <= g.bal;
  const claimable = g.holder?.claimable ? esc(g.holder.claimable) : "";
  return `<div class="card card-pad"><h2>Your voting power</h2>
    <div class="stats in-card">
      ${stat("Founding NFTs", esc(v.nfts), claimable ? `${claimable} free to claim` : "one vote each")}
      ${stat(`${sym} locked`, units(v.locked, dec, 2), lockedUntil ? `locked until ${when(lockedUntil)}` : "votes on new proposals")}
      ${stat(`${sym} in wallet`, units(g.bal, dec, 2), "lock it to vote")}
      ${stat("Can propose", v.canPropose ? "Yes" : "No", v.canPropose ? "with an NFT or locked tokens" : `needs an NFT or ${units(c.proposalTokens, dec, 0)} ${sym} locked`)}
    </div>
    <div class="power-actions">
      ${claimable ? `<button class="btn btn-primary" data-act="gov-claim" data-n="${claimable}" ${govOff() ? "disabled" : ""}>Claim ${claimable} NFT${g.holder.claimable === 1 ? "" : "s"}</button>` : ""}
      <div class="field lock-field"><div class="field-row"><input id="lock-amt" data-bind="lockAmt" inputmode="decimal" placeholder="0" value="${esc(state.form.lockAmt || "")}"><span class="unit">${sym}</span>
        <button class="link-btn" data-act="gov-lock-max">Max</button></div></div>
      <button class="btn" data-act="gov-lock" ${canLock && !govOff() ? "" : "disabled"}>Lock</button>
      ${BigInt(v.locked) > 0n ? `<button class="btn" data-act="gov-unlock" ${lockedUntil || govOff() ? "disabled" : ""}>Unlock all</button>` : ""}
    </div>
    <p class="note">${g.holder && !g.holder.sealed ? "NFTs start voting once the founders list is sealed. " : ""}NFTs and locked tokens vote only on proposals opened after they were minted or locked; adding to a lock restarts its clock. Tokens that voted stay locked until that vote closes. One open proposal per person.</p>
  </div>`;
}

// The new-proposal form. Values live in state.form so re-renders keep them.
function proposeForm() {
  const g = state.gov, f = state.form;
  if (!g.voter?.canPropose) return "";
  const kinds = ["params", "list", "freeze", "unfreeze", "unpause", "weights"];
  const ms = state.markets || [];
  if (!f.pmarket && ms.length) f.pmarket = String(ms[0].id);
  const m = market(f.pmarket);
  // Prefill the risk fields from the chosen market (or launch values for a listing).
  const fillKey = f.pkind === "list" ? "list" : `m${f.pmarket}`;
  if (["params", "list"].includes(f.pkind) && f._filled !== fillKey) {
    for (const [k, , kind] of PARAM_FIELDS) {
      if (f.pkind === "list") f[`pf_${k}`] = LAUNCH_PARAMS[k] ?? "";
      else if (m) f[`pf_${k}`] = kind === "pct" ? pctOf(m.params[k]) : units(m.params[k], m[kind].decimals, m[kind].decimals).replace(/,/g, "");
    }
    f._filled = fillKey;
  }
  const input = (key, label, unit = "", ph = "") => `<label class="pf"><span>${label}</span><span class="pf-in"><input id="pf-${key}" data-bind="${key}" value="${esc(f[key] ?? "")}" placeholder="${esc(ph)}">${unit ? `<em>${unit}</em>` : ""}</span></label>`;
  const marketSel = `<label class="pf"><span>Market</span><select id="pf-market" data-bind="pmarket">${ms.map((x) => `<option value="${x.id}" ${String(x.id) === f.pmarket ? "selected" : ""}>${x.id}. ${title(x)}</option>`).join("")}</select></label>`;
  const capUnit = (kind) => f.pkind === "list" ? "base units" : (m ? esc(m[kind].symbol) : "");
  const riskFields = PARAM_FIELDS.map(([k, label, kind]) => input(`pf_${k}`, label, kind === "pct" ? "%" : capUnit(kind))).join("");

  let fields = "";
  if (f.pkind === "params") fields = marketSel + riskFields;
  else if (f.pkind === "list") fields = input("pl_loan", "Token lent (grc20 key)", "", "gno.land/r/.../token.SYM") +
    input("pl_coll", "Collateral token (grc20 key)", "", "gno.land/r/.../token.SYM") +
    input("pl_pool", "Price pool path", "", "token0:token1:3000") + input("pl_window", "Price average", "min", "30") +
    input("pl_dev", "Spike brake", "ticks", "200") + input("pl_minliq", "Pool liquidity floor", "", "0 = none") + input("pl_fee", "Fee recipient", "", "g1...") + riskFields;
  else if (["freeze", "unfreeze", "unpause"].includes(f.pkind)) fields = marketSel;
  else if (f.pkind === "weights") fields = input("pw_nft", "NFT share of every decision", "%", "30");

  const check = proposalArgs();
  return `<div class="card card-pad"><h2>New proposal</h2>
    <div class="pform">
      <label class="pf wide"><span>Type</span><select id="pf-kind" data-bind="pkind">${kinds.map((k) => `<option value="${k}" ${k === f.pkind ? "selected" : ""}>${KIND_LABEL[k]}</option>`).join("")}</select></label>
      ${input("ptitle", "Title", "", "What and why, in one line").replace('class="pf"', 'class="pf wide"')}
      ${fields}
    </div>
    ${["params", "list"].includes(f.pkind) ? `<p class="note">Hard limits no vote can pass: liquidation threshold at most 80%, penalty between 2% and 15%, and the threshold may fall at most 5 points per change.</p>` : ""}
    <div class="vote-row"><span class="${check.error ? "bad-text" : "muted"}">${check.error ? esc(check.error) : `Opens a ${duration(g.cfg.votingPeriod)} vote.`}</span>
      <button class="btn btn-primary" data-act="gov-propose" ${check.error || govOff() ? "disabled" : ""}>Propose</button></div>
  </div>`;
}

// Builds the Propose call from the form, or says what is wrong with it.
function proposalArgs() {
  const f = state.form;
  const titleText = (f.ptitle || "").trim();
  if (!titleText) return { error: "Give the proposal a title." };
  if (titleText.length > 200) return { error: "Keep the title under 200 characters." };
  const m = market(f.pmarket);
  const risk = () => {
    const out = [];
    for (const [k, label, kind] of PARAM_FIELDS) {
      const raw = String(f[`pf_${k}`] ?? "").trim();
      const dec = kind === "pct" ? 16 : f.pkind === "list" ? 0 : m[kind].decimals;
      const v = parseUnits(raw, dec);
      if (v === null) return { error: `${label}: enter a number.` };
      out.push(v);
    }
    const [maxLtv, lltv, bonus] = out;
    const pc = 10n ** 16n;
    if (maxLtv >= lltv) return { error: "The borrow limit must sit below the liquidation threshold." };
    if (lltv > 80n * pc) return { error: "Liquidation threshold: at most 80%." };
    if (bonus < 2n * pc || bonus > 15n * pc) return { error: "Liquidation penalty: between 2% and 15%." };
    if (f.pkind === "params" && m && BigInt(m.params.lltv) - lltv > 5n * pc) return { error: "The liquidation threshold may fall at most 5 points per change." };
    return { values: out };
  };
  switch (f.pkind) {
    case "params": {
      if (!m) return { error: "Pick a market." };
      const r = risk(); if (r.error) return r;
      return { func: "ProposeParams", args: [titleText, m.id, ...r.values] };
    }
    case "list": {
      const r = risk(); if (r.error) return r;
      const loan = (f.pl_loan || "").trim(), coll = (f.pl_coll || "").trim(), pool = (f.pl_pool || "").trim(), fee = (f.pl_fee || "").trim();
      if (!/^gno\.land\/r\/\S+\.\w+$/.test(loan) || !/^gno\.land\/r\/\S+\.\w+$/.test(coll)) return { error: "Tokens: grc20 keys like gno.land/r/<path>.<SYMBOL>." };
      if (loan === coll) return { error: "The two tokens must differ." };
      if (!pool.includes(":")) return { error: "Price pool: a pool path like token0:token1:fee." };
      const win = Math.round(Number(f.pl_window || "30") * 60), dev = Number(f.pl_dev || "200");
      if (!(win >= 600) || !(dev > 0)) return { error: "Price average at least 10 minutes; spike brake above 0." };
      const minLiq = String(f.pl_minliq || "0").trim();
      if (!/^\d+$/.test(minLiq)) return { error: "Pool liquidity floor: a whole number (0 for none)." };
      if (!/^g1[02-9ac-hj-np-z]{38}$/.test(fee)) return { error: "Fee recipient: a g1 address." };
      return { func: "ProposeListing", args: [titleText, loan, coll, pool, win, dev, minLiq, ...r.values, fee] };
    }
    case "freeze": case "unfreeze": case "unpause":
      if (!m) return { error: "Pick a market." };
      return { func: "ProposeMarketSwitch", args: [titleText, m.id, f.pkind] };
    case "weights": {
      const v = parseUnits(String(f.pw_nft ?? "").trim(), 2);
      if (v === null || v > 10000n) return { error: "NFT share: 0 to 100%." };
      return { func: "ProposeWeights", args: [titleText, v] };
    }
  }
  return { error: "Pick a proposal type." };
}

function viewDao() {
  const g = state.gov;
  if (!g) return loading();
  if (g.error) return `<div class="card empty">Governance data unavailable: ${esc(g.error)}</div>`;
  const c = g.cfg;
  const nftPct = Number(c.nftBps) / 100;
  const props = g.props.length ? g.props.map(proposalCard).join("") : `<div class="card empty">No proposals yet. Anyone with a Founding NFT, or ${units(c.proposalTokens, c.tokenDecimals, 0)} ${esc(c.tokenSymbol)} locked, can open one.</div>`;
  return `<div class="page-head"><div><h1>Governance</h1>
    <p>Holders decide what Deloan lists, its risk limits and its liquidation penalty. Founding Member NFTs carry ${nftPct}% of every decision and locked ${esc(c.tokenSymbol)} ${100 - nftPct}%. A vote lasts ${duration(c.votingPeriod)} and needs ${Number(c.quorumBps) / 100}% turnout; a passed change then waits in the public timelock before it applies.</p></div></div>
    ${g.trust ? `<div class="banner in-page">Governance actions are off: ${esc(g.trust)}.</div>` : ""}
    <div class="grid-2 gov-top">${powerCard()}${proposeForm() || `<div class="card card-pad"><h2>How a decision is made</h2><div class="explain">
      <p><b>1. Propose.</b> Anyone holding a Founding NFT or enough locked ${esc(c.tokenSymbol)} opens a proposal.</p>
      <p><b>2. Vote.</b> NFTs and locked tokens that existed when it opened vote yes, no or abstain. Each counts once.</p>
      <p><b>3. Count.</b> Each side's share of its voting power, weighted ${nftPct}/${100 - nftPct}; the token side counts at least 10% of the supply, so a small lock cannot speak for it. Yes must beat no, with ${Number(c.quorumBps) / 100}% turnout. Rule changes need two thirds and a majority on both sides.</p>
      <p><b>4. Apply.</b> Anyone executes it; risk changes wait out the timelock in public first.</p></div></div>`}</div>
    <h2 class="h-28">Proposals</h2>
    <div class="stack">${props}</div>`;
}

// ---------- Dashboard and Oracle ----------

// Whole loan tokens per whole collateral token at a market's oracle price.
// Pool liquidity is a raw on-chain number with no unit; show it compactly, e.g. 2.42e15.
const liqNum = (x) => { const n = Number(x); return n >= 1e6 ? n.toExponential(2).replace("e+", "e") : esc(x); };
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
  // Dollars per GNOT: the test dollar's own market on testnets, else CoinGecko.
  let usd = null;
  if (net.usd?.kind === "token") {
    const t = Object.values(tokens).find((x) => x.symbol === net.usd.symbol);
    if (t && rate[t.key]) usd = 1 / rate[t.key];
  } else if (net.usd?.kind === "coingecko") usd = state.usdGnot;
  return { tokens, ref, rate, value, usd };
}

const gnot = (n) => n == null ? "n/a" : `${n.toLocaleString("en-US", { maximumFractionDigits: n >= 1000 ? 0 : 2 })} GNOT`;
const dollars = (n) => n == null ? "n/a" : "$" + n.toLocaleString("en-US", n >= 1000 ? { maximumFractionDigits: 0 } : n >= 1 ? { minimumFractionDigits: 2, maximumFractionDigits: 2 } : { maximumSignificantDigits: 4 });
// A GNOT amount shown in dollars when a USD price is known, else in GNOT.
const money = (v, n) => n == null ? "n/a" : v.usd ? dollars(n * v.usd) : gnot(n);
const usdNote = (v) => v.usd ? `Values in US dollars (${esc(net.usd.label)}${net.usd.kind === "coingecko" ? `: 1 GNOT = ${dollars(v.usd)}` : ""}).` : "Values in GNOT (no dollar price available right now).";
const sum = (xs) => xs.some((x) => x == null) ? null : xs.reduce((a, b) => a + b, 0);
const stat = (label, value, sub = "") => `<div class="stat"><div class="stat-label">${label}</div><div class="stat-value">${value}</div><div class="stat-sub">${sub}</div></div>`;

function viewDashboard() {
  if (!state.markets) return loading();
  const v = valuation();
  const ms = state.markets;
  const proto = `<div class="stats">
    ${stat("Total lent", money(v, sum(ms.map((m) => v.value(m.supplied, m.loan)))), "across all markets")}
    ${stat("Total borrowed", money(v, sum(ms.map((m) => v.value(m.borrowed, m.loan)))), "across all markets")}
    ${stat("Total collateral", money(v, sum(ms.map((m) => v.value(m.collateralTotal, m.collateral)))), "locked as security")}
    ${stat("Markets", ms.length, `${ms.filter((m) => !m.paused && !m.frozen).length} active`)}
  </div>`;
  const head = `<div class="page-head"><div><h1>Dashboard</h1>
    <p>Your money in Deloan at a glance. ${usdNote(v)}</p></div></div>`;
  if (!wallet.address) {
    return `${head}<h2 class="h-0">Protocol</h2>${proto}<div class="card empty">Connect your wallet to see your net worth, positions and badges.
      <div class="mt-12"><button class="btn btn-primary" data-act="connect">Connect wallet</button></div></div>`;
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
  const healths = rows.map((r) => healthOf(r.p)).filter((h) => h !== null);
  const hfs = healths.filter((h) => h !== undefined).map(BigInt);
  const lowest = hfs.length ? hfs.reduce((a, b) => (b < a ? b : a)) : null;
  const unknown = healths.length - hfs.length; // loans without a price to judge them by
  const loansNote = [lowest === null ? "" : `lowest health ${ratio(lowest)}`,
    unknown ? `health of ${unknown} loan${unknown === 1 ? "" : "s"} unknown` : ""].filter(Boolean).join("; ") || "no open loans";

  const mine = `<div class="stats">
    ${stat("Net worth", money(v, worth), "wallet + lent + collateral − debt")}
    ${stat("Lent", money(v, lentV), "earning fees")}
    ${stat("Collateral", money(v, collV), "securing your loans")}
    ${stat("Borrowed", money(v, debtV), loansNote)}
  </div>`;

  const active = rows.filter((r) => BigInt(r.p.supplied) > 0n || BigInt(r.p.collateral) > 0n || BigInt(r.p.debt) > 0n);
  const positions = active.length ? `<div class="table-wrap"><table><thead><tr><th>Market</th><th class="r">Lent</th><th class="r">Collateral</th><th class="r">Debt</th><th class="r">Health</th></tr></thead><tbody>
    ${active.map(({ m, p }) => `<tr><td><a href="#/market/${m.id}">${title(m)}</a></td>
      <td class="r">${amt(p.supplied, m.loan, 2)}</td><td class="r">${amt(p.collateral, m.collateral, 2)}</td><td class="r">${amt(p.debt, m.loan, 2)}</td>
      <td class="r">${healthOf(p) === null ? `<span class="muted">no loan</span>` : `<span class="badge ${hfClass(healthOf(p))}">${hfText(healthOf(p))}</span>`}</td></tr>`).join("")}
    </tbody></table></div>` : `<div class="empty">No positions yet. <a href="#/">Open a market</a> to lend or borrow.</div>`;

  const walletTable = `<div class="table-wrap"><table><tbody>
    ${held.map(({ t, bal }) => `<tr><td><span class="asset">${tokIcon(t)}${esc(sym(t))}</span></td><td class="r">${units(bal, t.decimals, 2)}</td><td class="r muted">${money(v, v.value(bal, t))}</td></tr>`).join("")}
    </tbody></table></div>`;

  let badges = "";
  const s = state.season;
  if (net.season && s && !s.error) {
    const got = new Set((state.holder?.awards || []).map((a) => a.badge));
    badges = `<div class="card"><div class="card-pad section-title m-0"><h2>Badges earned</h2><a class="muted" href="#/season">Season →</a></div>
      <div class="card-pad pt-0"><div class="badge-row">${s.badges.map((b) => `<span class="badge${got.has(b.id) ? " good" : ""}" title="${esc(b.how)}">${BADGE_ICON[b.id] || "★"} ${esc(b.name)}</span>`).join("")}</div>
      <p class="note">${got.size} of ${s.badges.length} badges: <b>${esc(s.mints[got.size])}</b> free mint${s.mints[got.size] === 1 ? "" : "s"} of the Founding Member NFT.</p></div></div>`;
  }

  return `${head}${mine}
    <div class="stack">
      <div class="card"><div class="card-pad"><h2>Your positions</h2></div>${positions}</div>
      ${badges ? `<div class="grid-2"><div class="card"><div class="card-pad"><h2>Wallet</h2></div>${walletTable}</div>${badges}</div>`
        : `<div class="card"><div class="card-pad"><h2>Wallet</h2></div>${walletTable}</div>`}
    </div>
    <h2 class="h-24">Protocol</h2>${proto}`;
}

// Ticks to a percentage move: price = 1.0001^tick.
const tickPct = (ticks) => (Math.pow(1.0001, Math.abs(ticks)) - 1) * 100;

function viewOracle() {
  if (!state.markets) return loading();
  const v = valuation();
  const assets = Object.values(v.tokens).filter((t) => v.usd || t !== v.ref).map((t) => {
    const r = v.rate[t.key];
    return `<tr><td><span class="asset">${tokIcon(t)}${esc(sym(t))}</span></td>
      ${v.usd ? `<td class="r num"><b>${r == null ? "n/a" : dollars(r * v.usd)}</b></td>` : ""}
      <td class="r num">${t === v.ref ? "1 GNOT" : r == null ? "n/a" : `${r.toLocaleString("en-US", { maximumFractionDigits: 6 })} GNOT`}</td></tr>`;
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
    return `<div class="card"><div class="card-pad section-title m-0"><h2>${esc(sym(m.collateral))} / ${esc(sym(m.loan))}</h2>${oracleBadge(m)}</div>
      <div class="card-pad pt-0"><dl class="kv">
        <dt>Oracle price<div class="faint">${Math.round(o.window / 60)}-minute average, used for liquidations</div></dt><dd><b>${both(pn)}</b></dd>
        <dt>Live pool price</dt><dd>${both(spot)}</dd>
        <dt>Gap, live vs average<div class="faint">new loans pause above ${limit.toFixed(2)}%</div></dt><dd>${gap == null ? "n/a" : gap > limit ? `<span class="badge bad">${gap.toFixed(2)}%</span>` : `${gap.toFixed(2)}%`}</dd>
        <dt>Pool liquidity<div class="faint">${/^0\b/.test(o.minLiquidity || "0") ? "no floor set" : `new loans pause below ${liqNum(o.minLiquidity)}`}</div></dt><dd>${o.liquidity ? (o.status === "thin" ? `<span class="badge warn">${liqNum(o.liquidity)}</span>` : liqNum(o.liquidity)) : "n/a"}</dd>
        ${o.reason ? `<dt>Why paused</dt><dd>${esc(o.reason)}</dd>` : ""}
      </dl>
      <p class="note">Used by ${ms.map((x) => `<a href="#/market/${x.id}">${title(x)}</a>`).join(" and ")}.</p>
      <div class="mono faint path">${esc(o.pool)}</div></div></div>`;
  }).join("");

  const win = Math.round((state.markets[0]?.oracle.window || 1800) / 60);
  return `<div class="page-head"><div><h1>Oracle</h1>
    <p>The prices Deloan uses, read live from the contract. Every price comes from the on-chain trading pool, averaged over time so a sudden spike cannot liquidate anyone.</p></div></div>
    <div class="grid-2">
      <div class="card"><div class="card-pad"><h2>Asset prices</h2><p class="muted sub">${v.usd ? `In US dollars and in GNOT. Dollar prices come from ${esc(net.usd.label)}${net.usd.kind === "coingecko" ? " and are for display; liquidations use each market's on-chain price" : ""}.` : "In GNOT, at the oracle's average price."}</p></div>
        ${assets ? `<div class="table-wrap"><table><thead><tr><th>Asset</th>${v.usd ? `<th class="r">USD</th>` : ""}<th class="r">In GNOT</th></tr></thead><tbody>${assets}</tbody></table></div>` : `<div class="empty">No prices yet.</div>`}</div>
      <div class="card card-pad"><h2>How prices protect you</h2><div class="explain">
        <p><b>Time-averaged.</b> Liquidations use the ${win}-minute average, never the live price, so one large trade or a brief wick cannot trigger them.</p>
        <p><b>Spike brake.</b> If the live price runs away from the average, new borrowing and removing collateral from a loan pause until it settles. Repaying and adding collateral always work.</p>
        <p><b>Liquidity floor.</b> Moving an average costs more the deeper the pool. If the pool's liquidity drops below the market's floor, new borrowing and removing collateral from a loan pause; liquidations carry on so lenders stay covered.</p>
        <p><b>Fails closed.</b> If the pool is halted or locked, lacks price history, or its code is swapped, the feed pauses rather than guess, and liquidations wait.</p>
        <p><b>Isolated.</b> Each market has its own settings, so a problem in one cannot spread to another.</p>
      </div></div>
    </div>
    <h2 class="h-24">Feeds</h2>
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
      <div class="mint-n">${esc(s.mints[k])}</div><div class="mint-label">free mint${s.mints[k] === 1 ? "" : "s"}</div></div>`).join("");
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
    const status = st.cancelled === true ? `<span class="badge">Cancelled</span>`
      : now < st.start ? `<span class="badge accent">${countdown(st.start)}</span>`
      : now <= st.end ? `<span class="badge bad">Live now</span>` : `<span class="badge">Finished</span>`;
    return `<tr><td>${when(st.start)}</td><td>${esc(st.title)}</td><td class="r">${status}</td></tr>`;
  }).join("") : "";
  const board = s.leaderboard.length ? s.leaderboard.map((r, i) => `<tr${r.address === wallet.address ? ' class="me"' : ""}>
      <td>${i + 1}</td><td class="mono">${esc(short(r.address))}</td>
      <td>${r.badges.split(",").filter(Boolean).map((b) => `<span title="${esc(b)}">${BADGE_ICON[b] || "★"}</span>`).join(" ")}</td>
      <td class="r">${esc(r.mints)}</td></tr>`).join("") : "";
  return `<div class="page-head"><div><h1>Testnet season</h1>
    <p>Earn badges by using Deloan on testnet. Each badge counts toward free mints of the Founding Member NFT on mainnet.</p></div></div>
    ${s.finalized ? `<div class="banner in-page">The season has ended. Badges and free mints are final.</div>` : ""}
    ${s.startsAt > 0 && !s.finalized ? `<p class="muted season-dates">Season runs ${when(s.startsAt).slice(0, 10)} to ${when(s.endsAt).slice(0, 10)} (UTC)${Number(s.endsAt) > Math.floor(Date.now() / 1000) ? `, ends ${countdown(s.endsAt)}` : ""}.</p>` : ""}
    ${usernameCard() ? `<div class="mb-16">${usernameCard()}</div>` : ""}
    <div class="card card-pad"><div class="section-title"><h2>Free mints</h2>${wallet.address ? `<span class="muted">You have ${n} badge${n === 1 ? "" : "s"}: <b>${esc(s.mints[n])}</b> free mint${s.mints[n] === 1 ? "" : "s"}</span>` : `<button class="btn btn-sm btn-primary" data-act="connect">Connect to see yours</button>`}</div>
      <div class="mint-steps">${steps}</div>
      <p class="note">The Founding Member NFT carries rights, not income: a vote in Deloan governance (NFTs hold 30% of every decision at launch), and early access to new markets.</p></div>
    <div class="badge-grid">${badges}</div>
    <div class="grid-2 mt-16">
      <div class="card"><div class="card-pad"><h2>Storms</h2><p class="muted sub">Price crashes announced at least ${Math.round(Number(s.minStormNotice || 259200) / 3600)} hours ahead. Keep your loan healthy to earn Storm Survivor; liquidate the ones who don't.</p></div>
        ${storms ? `<div class="table-wrap"><table><tbody>${storms}</tbody></table></div>` : `<div class="empty">No storm announced yet.</div>`}</div>
      <div class="card"><div class="card-pad"><h2>Leaderboard</h2><p class="muted sub">${esc(s.holders)} address${s.holders === 1 ? "" : "es"} with badges.</p></div>
        ${board ? `<div class="table-wrap"><table><thead><tr><th>#</th><th>Address</th><th>Badges</th><th class="r">Mints</th></tr></thead><tbody>${board}</tbody></table></div>` : `<div class="empty">No badges yet. Be first.</div>`}</div>
    </div>`;
}

// A network this copy knows but does not offer (config.js deployed: false):
// Deloan's realm is not on it, so nothing is read from it.
function viewNotDeployed() {
  const home = offeredNetworks()[DEFAULT_NETWORK];
  return `<div class="card empty">Deloan is not deployed on this network yet.${home ? ` <a href="?net=${esc(DEFAULT_NETWORK)}">Open the app on ${esc(home.name)}</a>` : ""}</div>`;
}

// The markets realm is not on the network yet (the testnet before its
// deploy). The page checks again every 20 seconds and opens by itself.
function viewNotLive() {
  return `<div class="card empty">Deloan is not open on the ${esc(net.name)} yet. Join the list at <a href="https://deloan.xyz/#join">deloan.xyz</a> to hear when it opens.</div>`;
}

function loading(lines = 4) {
  return `<div class="card card-pad">${Array.from({ length: lines }, (_, i) => `<div class="skel skel-line" data-pct="${90 - i * 12}">.</div>`).join("")}</div>`;
}

// ---------- shell ----------

let shown = ""; // the markup #app holds now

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
  const html = !net.deployed ? viewNotDeployed()
    : state.notLive && !state.markets ? viewNotLive()
    : state.failed.markets && !state.markets
    ? `<div class="card empty">Cannot reach the chain right now (${esc(state.failed.markets)}). Retrying…</div>`
    : r.name === "market" ? viewMarket(r.id)
    : r.name === "dashboard" ? viewDashboard()
    : r.name === "oracle" ? viewOracle()
    : r.name === "liquidations" ? viewLiquidations()
    : r.name === "governance" ? viewGovernance()
    : r.name === "season" ? viewSeason()
    : viewMarkets();
  const stale = !!state.markets && !!(state.failed.markets || (wallet.address && state.failed.user));
  const app = $("#app");
  app.classList.toggle("stale", stale);
  const out = (stale ? staleNote() : "") + html;
  // An unchanged page is left alone; a changed one gets focus back on the
  // control that had it, so the refresh every 20 seconds never moves a
  // keyboard user's place.
  if (out !== shown) {
    const mark = focusMark(document.activeElement);
    app.innerHTML = out;
    shown = out;
    setPcts(app);
    refocus(app, mark);
  }
  renderHeader();
}

// What names the focused control in #app, to find it again after a re-render:
// its id, or the attributes the page builds it with.
const FOCUS_ATTRS = ["data-act", "data-tab", "data-market", "data-account", "data-i", "data-id", "data-choice", "data-aid", "href"];
function focusMark(el) {
  if (!el || !$("#app").contains(el) || el === $("#app")) return null;
  return {
    tag: el.tagName, id: el.id,
    attrs: FOCUS_ATTRS.filter((a) => el.hasAttribute(a)).map((a) => [a, el.getAttribute(a)]),
    caret: el.tagName === "INPUT" ? el.selectionStart : null,
  };
}

function refocus(root, mark) {
  if (!mark) return;
  let el = mark.id ? document.getElementById(mark.id) : null;
  if (!el && !mark.id) {
    const all = [...root.querySelectorAll(mark.tag)];
    const find = (attrs) => all.find((e) => attrs.every(([a, v]) => e.getAttribute(a) === v));
    // The same control, or the one that took its place (Liquidate becoming Close).
    const rest = mark.attrs.filter(([a]) => a !== "data-act");
    el = mark.attrs.length || mark.tag === "H1" ? find(mark.attrs) || (rest.length ? find(rest) : null) : null;
  }
  if (!el) return;
  if (el.tagName === "H1") el.tabIndex = -1;
  el.focus({ preventScroll: true });
  if (mark.caret !== null && el.setSelectionRange) el.setSelectionRange(mark.caret, mark.caret);
}

// Says that the figures on screen may be out of date: the latest read failed,
// so they are from the last read that worked. Actions stay off meanwhile
// (blocked()).
function staleNote() {
  const f = state.failed;
  const what = f.markets
    ? `The latest read from the chain failed (${esc(f.markets)}), so the figures below are from ${clock(state.readAt)}.`
    : state.userAt
      ? `The latest read of your position failed (${esc(f.user)}), so your figures below are from ${clock(state.userAt)}.`
      : `Your position could not be read (${esc(f.user)}).`;
  return `<div class="stale-note" role="status"><span>${what} They may be out of date, so actions are off until a fresh read succeeds. Retrying every 20 seconds.</span>
    <button class="btn btn-sm" data-act="retry">Retry now</button></div>`;
}

// Widths and offsets that follow a figure (meters, the health marker, vote
// bars, placeholders) come from data-pct as a CSS variable: the app's
// Content-Security-Policy refuses inline style attributes, not CSSOM.
function setPcts(root) {
  for (const el of root.querySelectorAll("[data-pct]")) {
    const n = Number(el.dataset.pct);
    el.style.setProperty("--pct", `${Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0}%`);
  }
}

function renderHeader() {
  $("#nav-season").hidden = !net.season;
  $("#net-badge").textContent = net.name;
  $("#net-badge").className = `badge ${net.key === "mainnet" ? "good" : "accent"}`;
  const live = net.deployed && !(state.notLive && !state.markets);
  const c = $("#connect");
  c.hidden = !live;
  c.textContent = wallet.address ? short(wallet.address) : "Connect wallet";
  c.className = wallet.address ? "btn" : "btn btn-primary";
  const b = $("#banner");
  if (wallet.wrongNetwork) {
    b.hidden = false;
    b.innerHTML = `Your wallet is on <b>${esc(wallet.chainId)}</b>; this site uses <b>${esc(net.chainId)}</b>. <button class="btn btn-sm" data-act="switch">Switch network</button>`;
  } else {
    b.hidden = true;
  }
  const link = $("#realm-link"), url = live ? explorerUrl(net, net.realm) : "";
  link.hidden = !url;
  if (url) link.href = url;
}

function toast(text, kind = "") {
  const el = document.createElement("div");
  el.className = `toast ${kind}`;
  el.textContent = text;
  $("#toasts").appendChild(el);
  setTimeout(() => el.remove(), { bad: 12000, warn: 30000 }[kind] || 7000);
}

// state.busy says what the page waits for.
const busyText = () => ({ wallet: "Waiting for wallet…", chain: "Waiting for the block…", figures: "Updating figures…" })[state.busy];

// Signs and sends one action. "Done" is said only once a block has executed
// it: a transaction the node accepts can still fail there, when the price
// moved, a cap filled up or it ran out of gas. `done` clears what was typed,
// also when the end is unknown, so a second press does not repeat it.
async function submit(calls, done) {
  state.busy = "wallet"; render();
  try {
    // The plan was built for this account on this network: make sure the
    // wallet is still there before it signs anything.
    await wallet.verify();
    let tx, lost = "";
    try {
      tx = await wallet.send(calls);
    } catch (e) {
      if (!(e instanceof UnclearError)) throw e;
      tx = { hash: e.hash, height: 0 };
      lost = e.message;
    }
    state.busy = "chain"; render();
    if (!tx.height) {
      const end = await chain.waitTx(tx.hash);
      if (end?.failed) throw end.failed;
      if (!end) {
        toast(`${lost || "The transaction was sent, but no block shows it yet."} Check your figures here before you try again.`, "warn");
        done?.();
        return;
      }
      tx.height = end.height;
    }
    toast(`Done, in block ${tx.height}.${tx.hash ? ` Transaction ${tx.hash.slice(0, 10)}…` : ""}`, "good");
    done?.();
    state.busy = "figures"; render();
    await chain.waitPast(tx.height); // so the figures read next include it
  } catch (e) {
    toast(e.message || String(e), "bad");
  } finally {
    state.busy = false;
    await refreshAll();
  }
}

// An amount as the field shows it: every decimal, no thousands separators.
const amountText = (v, t) => units(v, t.decimals, t.decimals).replace(/,/g, "");

// ---------- events ----------

document.addEventListener("click", async (e) => {
  const el = e.target.closest("[data-act],[data-tab]");
  if (!el) return;
  if (el.dataset.tab) { state.panel = { tab: el.dataset.tab, text: "" }; render(); return; }
  const act = el.dataset.act;
  try {
    if (act === "connect") { await wallet.connect(); return; }
    if (act === "switch") { await wallet.switchNetwork(); return; }
    if (act === "retry") { await refreshAll(); return; }
    if (act === "reload-liq") { await refreshLiquidations(); render(); return; }
    if (act === "liq-more") { await moreLiquidations(el.dataset.market); render(); return; }
    if (act === "liq-open" || act === "liq-max") {
      if (act === "liq-open") state.liqSel = { market: Number(el.dataset.market), account: el.dataset.account, text: "" };
      const s = liqSelected();
      if (!s) { state.liqSel = null; render(); return; }
      state.liqSel.text = amountText(liquidationDefault(s.m, s.i, spendable(s.m.loan)), s.m.loan);
      render(); return;
    }
    if (act === "liq-close") { state.liqSel = null; render(); return; }
    if (act === "liq-submit") {
      const s = liqSelected();
      if (!s) return;
      const a = liqAnalyse(s.m, s.i, state.liqSel.text);
      if (!a.ok) return;
      await submit(a.plan.calls, () => { state.liqSel = null; });
      return;
    }
    if (act === "register-name") {
      const name = (state.form.uname || "").trim();
      if (nymError(name) || !state.username?.available) return;
      const price = state.username.price;
      await submit([{ pkg: NAMEREG, func: "Register", args: [name], send: price > 0n ? `${price}ugnot` : "", gas: 40e6 }],
        () => { state.form.uname = ""; });
      return;
    }
    if (act === "faucet" && net.faucets) {
      const t = net.faucets.tokens[Number(el.dataset.i) || 0];
      await submit([{ pkg: t.pkg, func: t.func, args: [], gas: 20e6 }]);
      return;
    }
    if (act.startsWith("gov-") && net.gov && state.gov?.cfg) {
      if (state.gov.trust) { toast(`Governance actions are off: ${state.gov.trust}.`, "bad"); return; }
      const c = state.gov.cfg, gov = (func, args, gas) => ({ pkg: net.gov, func, args, gas });
      // The token and the address voters approve are the pinned ones, never the node's.
      const tokRealm = net.govToken.realm;
      if (act === "gov-vote") await submit([gov("Vote", [el.dataset.id, el.dataset.choice], GAS_GOV.Vote)]);
      if (act === "gov-execute") await submit([gov("Execute", [el.dataset.id], GAS_GOV.Execute)]);
      if (act === "gov-apply") await submit([gov("ExecuteQueued", [el.dataset.aid], GAS_GOV.ExecuteQueued)]);
      if (act === "gov-claim") await submit([{ pkg: net.founders, func: "Claim", args: [el.dataset.n], gas: GAS_GOV.Claim }]);
      if (act === "gov-lock-max") { state.form.lockAmt = units(state.gov.bal, c.tokenDecimals, c.tokenDecimals).replace(/,/g, ""); render(); }
      if (act === "gov-lock") {
        const amount = parseUnits(state.form.lockAmt || "", c.tokenDecimals);
        if (amount === null || amount <= 0n) return;
        const calls = [];
        if (state.gov.allowance < amount) calls.push({ pkg: tokRealm, func: "Approve", args: [GOV_ADDRESS, amount], gas: GAS_GOV.Approve });
        calls.push(gov("Lock", [amount], GAS_GOV.Lock));
        await submit(calls, () => { state.form.lockAmt = ""; });
      }
      if (act === "gov-unlock") await submit([gov("Unlock", [state.gov.voter.locked], GAS_GOV.Unlock)]);
      if (act === "gov-propose") {
        const a = proposalArgs();
        if (a.error) return;
        await submit([gov(a.func, a.args, GAS_GOV.Propose)], () => { state.form = { pkind: state.form.pkind }; });
      }
      return;
    }
    const r = route();
    if (act === "max" && r.name === "market") {
      const m = market(r.id), pos = state.positions[m.id], cfg = TABS[state.panel.tab];
      const a = analyse(m, pos, state.panel.tab, "");
      if (a.blocked) return;
      state.panel.text = amountText(a.max, m[cfg.side]);
      render(); return;
    }
    if (act === "submit" && r.name === "market") {
      const m = market(r.id), pos = state.positions[m.id];
      const a = analyse(m, pos, state.panel.tab, state.panel.text);
      if (!a.ok) return;
      await submit(a.plan.calls, () => { state.panel.text = ""; });
      return;
    }
  } catch (err) {
    toast(err.message || String(err), "bad");
  }
});

document.addEventListener("input", (e) => {
  if (e.target.dataset.bind) {
    state.form[e.target.dataset.bind] = e.target.value;
    render();
    return;
  }
  if (e.target.id === "liq-amount" && state.liqSel) {
    state.liqSel.text = e.target.value;
    render();
    return;
  }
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
  state.liqSel = null;
  render();
  window.scrollTo(0, 0);
  // Screen readers then announce the new page by its heading.
  refocus($("#app"), { tag: "H1", id: "", attrs: [], caret: null });
  if (!net.deployed) return;
  if (route().name === "liquidations") { await refreshLiquidations(); render(); }
  if (["season", "dashboard"].includes(route().name)) { await refreshSeason(); render(); }
  if (route().name === "governance") { await refreshGov(); render(); }
});

(async () => {
  render();
  // Nothing to read or sign on a network without Deloan.
  if (!net.deployed) return;
  await refreshAll();
  // Reconnect silently if this site was approved before, and follow account
  // and network switches from then on.
  try { await wallet.resume(); } catch {}
  // Skip the refresh while someone is typing: it would re-render under them.
  setInterval(() => { if (!state.busy && !["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement?.tagName)) refreshAll(); }, 20000);
})();
