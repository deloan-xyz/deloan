// node --test web/test/trust.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { networksFor } from "../js/config.js";
import { ChainError } from "../js/chain.js";
import { checkMarkets, checkAdmin, adminProblem, checkPosition, checkWallet, checkLiqPage,
  checkGovConfig, checkVoter, checkHolder, checkProposal, checkProposals } from "../js/trust.js";

const net = networksFor(false).onyx;
const [GNOT, TGNS, TUSD] = net.tokens;
const ALICE = "g1j0lf76uuzs22vhqxvp3qxfwzgmwsk0atmqsuxq";
const BOB = "g1s8zuyx3n70hw5c0m29ernmh7mrfgvkwww8zme9";

// A token as MarketsJSON prints it (tokenJSON in r/markets/json.gno).
const node = (t, over = {}) => ({ key: t.key, realm: t.realm, symbol: t.symbol, decimals: t.decimals, wrapsNative: t.wrapsNative, ...over });

// One market as MarketsJSON prints it.
function market(over = {}) {
  return {
    // Onyx pins market 3 to lending TUSD against GNOT (config.js).
    id: 3, loan: node(TUSD), collateral: node(GNOT),
    supplied: "1000000000", borrowed: "400000000", available: "600000000", collateralTotal: "900000000",
    utilization: "400000000000000000", borrowApr: "50000000000000000", supplyApr: "18000000000000000",
    params: {
      maxLtv: "700000000000000000", lltv: "800000000000000000", liquidationBonus: "50000000000000000",
      closeFactor: "500000000000000000", reserveFactor: "100000000000000000", supplyCap: "5000000000",
      borrowCap: "4000000000", collateralCap: "9000000000", rateBase: "0", rateSlope1: "40000000000000000",
      rateSlope2: "1000000000000000000", rateKink: "800000000000000000", minDebt: "1000000",
    },
    oracle: { pool: "gno.land/r/x/deloan/testnet/pool:a:b:3000", window: 1800, maxDeviation: 200, minLiquidity: "0 (off)",
      status: "ok", price: "2000000000000000000000000000000000000", twapTick: -100, spotTick: -90, liquidity: "123" },
    frozen: false, paused: false, liquidationsFrom: 0, positions: 3, lastUpdate: 1, now: 2,
    ...over,
  };
}

test("a market that matches the pinned tokens is used with them", () => {
  const [m] = checkMarkets(net, [market()]);
  assert.equal(m.untrusted, "");
  assert.equal(m.loan, TUSD);
  assert.equal(m.collateral, GNOT);
  assert.equal(m.params.minDebt, "1000000");
});

test("minDebt may be absent (a realm from before it), the oracle may be down", () => {
  const params = { ...market().params };
  delete params.minDebt;
  const [m] = checkMarkets(net, [market({ params, oracle: { pool: "p", window: 1800, maxDeviation: 200, minLiquidity: "100", status: "unavailable", reason: "no pool" } })]);
  assert.equal(m.untrusted, "");
});

test("a node that disagrees about a token marks the market, and the pinned values win", () => {
  const [m] = checkMarkets(net, [market({ loan: node(TUSD, { decimals: 18 }), collateral: node(GNOT, { realm: "gno.land/r/evil/wugnot" }) })]);
  assert.match(m.untrusted, /TUSD decimals 18, this app has 6/);
  assert.match(m.untrusted, /GNOT realm "gno.land\/r\/evil\/wugnot"/);
  assert.equal(m.loan.decimals, 6);
  assert.equal(m.collateral.realm, "gno.land/r/gnoland/wugnot");
});

test("a token this app does not know marks the market and is display-only", () => {
  const odd = { key: "gno.land/r/evil/tok.EVIL", realm: "gno.land/r/evil/tok", symbol: "TUSD", decimals: 6, wrapsNative: false };
  const [m] = checkMarkets(net, [market({ collateral: odd })]);
  assert.match(m.untrusted, /gno.land\/r\/evil\/tok.EVIL is not one this app knows/);
  assert.equal(m.collateral.unknown, true);
  assert.equal(m.collateral.realm, "");
  assert.equal(m.loan, TUSD);
});

test("malformed markets fail the read", () => {
  const bad = [
    null, market({ id: "1" }), market({ id: 0 }), market({ supplied: "-1" }), market({ borrowed: 5 }), market({ available: "1e9" }),
    market({ params: { ...market().params, maxLtv: "0.7" } }), market({ params: { ...market().params, minDebt: "" } }),
    market({ params: undefined }), market({ oracle: { ...market().oracle, status: "weird" } }),
    market({ oracle: { ...market().oracle, price: undefined } }), market({ oracle: { ...market().oracle, minLiquidity: "lots" } }),
    market({ oracle: { ...market().oracle, window: "1800" } }), market({ frozen: "false" }), market({ loan: { symbol: "TUSD" } }),
  ];
  for (const [i, m] of bad.entries()) assert.throws(() => checkMarkets(net, [m]), ChainError, `case ${i}`);
  assert.throws(() => checkMarkets(net, { 0: market() }), ChainError);
});

test("the market contract address the node reports must be the derived one", () => {
  assert.equal(adminProblem({ realmAddress: ALICE }, ALICE), "");
  assert.match(adminProblem({ realmAddress: BOB }, ALICE), new RegExp(`${BOB}.*${ALICE}`));
  assert.equal(adminProblem({}, ALICE), "the node gave no market contract address");
  assert.equal(adminProblem(null, ALICE), "the node gave no market contract address");
});

test("positions: for the asked account, numbers as strings, nulls where allowed", () => {
  const p = { account: ALICE, supplied: "0", debt: "10", collateral: "20", healthFactor: "1500000000000000000", liquidationPrice: null,
    maxBorrow: "5", maxWithdrawCollateral: "3", liquidatable: false };
  assert.equal(checkPosition(p, ALICE), p);
  assert.ok(checkPosition({ ...p, healthFactor: null, maxBorrow: null, maxWithdrawCollateral: null }, ALICE));
  for (const q of [{ ...p, account: BOB }, { ...p, debt: null }, { ...p, maxBorrow: 5 }, { ...p, liquidatable: "no" }, null]) {
    assert.throws(() => checkPosition(q, ALICE), ChainError);
  }
});

test("wallet: known tokens only, numbers checked", () => {
  const w = checkWallet(net, [
    { key: TUSD.key, balance: "7", allowance: "0" },
    { key: "gno.land/r/evil/tok.EVIL", balance: "1", allowance: "1" },
  ]);
  assert.deepEqual(w, { [TUSD.key]: { key: TUSD.key, balance: "7", allowance: "0" } });
  assert.throws(() => checkWallet(net, [{ key: TGNS.key, balance: "x", allowance: "0" }]), ChainError);
  assert.throws(() => checkWallet(net, "[]"), ChainError);
});

test("liquidation pages: the cursor goes back into a query, so it must be an address", () => {
  const page = { items: [{ account: BOB, debt: "10", collateral: "20", healthFactor: "900000000000000000" }], next: ALICE, oracle: "ok", paused: false };
  assert.equal(checkLiqPage(page), page);
  assert.ok(checkLiqPage({ ...page, items: [], next: "" }));
  for (const next of ['g1x", 1, 1) + Evil("', "g1short", ALICE.toUpperCase(), 5]) {
    assert.throws(() => checkLiqPage({ ...page, next }), ChainError, String(next));
  }
  assert.throws(() => checkLiqPage({ ...page, items: [{ ...page.items[0], account: "<b>" }] }), ChainError);
  assert.throws(() => checkLiqPage({ ...page, items: [{ ...page.items[0], debt: 10 }] }), ChainError);
  assert.throws(() => checkLiqPage({ ...page, paused: "no" }), ChainError);
});

// ---------- pinned market ids ----------

test("onyx pins each market id to its pair: a swapped or unknown id is not verified", () => {
  // Market 1 lends TGNS against GNOT on onyx; a node calling a TUSD market 1 is not believed.
  const [swapped] = checkMarkets(net, [market({ id: 1 })]);
  assert.equal(swapped.untrusted, "the node shows market 1 lending TUSD against GNOT, this app has it lending TGNS against GNOT");
  const [unknown] = checkMarkets(net, [market({ id: 9 })]);
  assert.equal(unknown.untrusted, "market 9 is not one this app knows on onyx testnet");
  const [one] = checkMarkets(net, [market({ id: 1, loan: node(TGNS) })]);
  assert.equal(one.untrusted, "");
  // A network without a map takes the node's id for the pair; the tokens are still pinned.
  const loose = { ...net, markets: undefined };
  assert.equal(checkMarkets(loose, [market({ id: 9 })])[0].untrusted, "");
});

test("a market id the node lists twice fails the read", () => {
  assert.throws(() => checkMarkets(net, [market(), market()]), ChainError);
});

test("market times: checked where given, absent on a realm from before them", () => {
  assert.equal(checkMarkets(net, [market({ liquidationsFrom: 1_700_000_600, now: 1_700_000_000, pausedAt: 1, unpausedAt: 2 })])[0].untrusted, "");
  const old = market();
  delete old.liquidationsFrom;
  delete old.now;
  assert.equal(checkMarkets(net, [old])[0].untrusted, "");
  for (const over of [{ liquidationsFrom: "600" }, { liquidationsFrom: -1 }, { liquidationsFrom: 1e300 }, { now: 1.5 }, { unpausedAt: null }, { positions: -2 }]) {
    assert.throws(() => checkMarkets(net, [market(over)]), ChainError, JSON.stringify(over));
  }
});

// ---------- AdminJSON ----------

const admin = (over = {}) => ({
  owner: ALICE, guardian: BOB, pendingOwner: "", delay: 600, realmAddress: ALICE,
  queue: [{ id: 4, kind: "SetParams", summary: "market 1 params", queued: 100, eta: 700, expires: 1_000_000 }], ...over,
});

test("AdminJSON: roles, delay and queue checked; a good queue entry passes as it is", () => {
  const a = checkAdmin(admin());
  assert.deepEqual(a.queue, admin().queue);
  assert.ok(checkAdmin(admin({ pendingOwner: BOB, queue: [] })));
  // impl and queued arrived with the fifth pass fixes; an older realm sends neither.
  assert.ok(!checkAdmin(admin({ queue: [{ id: 1, kind: "CreateMarket", summary: "s", eta: 1, expires: 2 }] })).queue[0].malformed);
  for (const over of [{ owner: "<b>" }, { guardian: "" }, { pendingOwner: "g1x" }, { delay: "600" }, { delay: -1 }, { queue: {} }, { queue: undefined }]) {
    assert.throws(() => checkAdmin(admin(over)), ChainError, JSON.stringify(over));
  }
  assert.throws(() => checkAdmin(null), ChainError);
  assert.throws(() => checkAdmin([]), ChainError);
});

test("AdminJSON: a malformed queue entry comes back marked, never as data to render", () => {
  const good = admin().queue[0];
  const cases = [
    [{ ...good, id: "<img src=x onerror=alert(1)>" }, null],
    [{ ...good, id: -3 }, null],
    [{ ...good, kind: "Steal" }, 4],
    [{ ...good, kind: "constructor" }, 4],
    [{ ...good, summary: 5 }, 4],
    [{ ...good, eta: "soon" }, 4],
    [{ ...good, expires: 9e15 }, 4],
    [{ ...good, queued: "1" }, 4],
    [{ ...good, impl: ["x"] }, 4],
    ["<b>x</b>", null],
    [null, null],
  ];
  const a = checkAdmin(admin({ queue: [good, ...cases.map(([x]) => x)] }));
  assert.equal(a.queue[0], good);
  for (const [i, [, id]] of cases.entries()) {
    const x = a.queue[i + 1];
    assert.equal(typeof x.malformed, "string", `case ${i}`);
    assert.match(x.malformed, /unexpected answer from the node/, `case ${i}`);
    assert.equal(x.id, id, `case ${i}`);
    assert.deepEqual(Object.keys(x).sort(), ["id", "malformed"], `case ${i}`);
  }
});

// ---------- governance ----------

const GOV = "g1qnsuhy6cnhlqqfqj6pggsp2v9jpdsm2plrj55u";
const TDLN = { key: "gno.land/r/x/deloan/testnet/tdln.TDLN", realm: "gno.land/r/x/deloan/testnet/tdln", symbol: "TDLN", decimals: 6, wrapsNative: false };
const govNet = { ...net, gov: "gno.land/r/x/deloan/gov", founders: "gno.land/r/x/deloan/founders", govToken: TDLN };
const cfg = (over = {}) => ({
  nftBps: 3000, quorumBps: 1000, proposalTokens: "1000000000", votingPeriod: 259200, executionWindow: 604800,
  token: TDLN.key, tokenSymbol: "TDLN", tokenDecimals: 6, address: GOV, founders: govNet.founders,
  totalLocked: "0", nftSupply: 0, proposals: 0, now: 1, ...over,
});

test("governance config: the pinned token and the derived address, or a problem that turns actions off", () => {
  assert.equal(checkGovConfig(govNet, cfg(), GOV).problem, "");
  assert.match(checkGovConfig(govNet, cfg({ token: "gno.land/r/evil/tok.TDLN" }), GOV).problem, /governance token as gno.land\/r\/evil\/tok.TDLN, this app has/);
  assert.match(checkGovConfig(govNet, cfg({ address: ALICE }), GOV).problem, new RegExp(`governance at ${ALICE}, but its realm path gives ${GOV}`));
  assert.match(checkGovConfig(govNet, cfg({ founders: "gno.land/r/evil/founders" }), GOV).problem, /NFT realm/);
  assert.match(checkGovConfig(govNet, cfg(), null).problem, /could not derive the governance address/);
  assert.match(checkGovConfig({ ...govNet, govToken: undefined }, cfg(), GOV).problem, /pins no governance token/);
  // Decimals and symbol are the pinned ones whatever the node says.
  const c = checkGovConfig(govNet, cfg({ tokenDecimals: 30, tokenSymbol: "<b>TDLN</b>" }), GOV);
  assert.match(c.problem, /the node gives TDLN as "<b>TDLN<\/b>" with 30 decimals, this app has 6/);
  assert.equal(c.tokenDecimals, 6);
  assert.equal(c.tokenSymbol, "TDLN");
  for (const over of [{ nftBps: 10001 }, { quorumBps: "1000" }, { votingPeriod: -5 }, { proposalTokens: 5 }, { address: 7 }, { tokenDecimals: "6" }]) {
    assert.throws(() => checkGovConfig(govNet, cfg(over), GOV), ChainError, JSON.stringify(over));
  }
});

test("voter and NFT holder answers: for the asked account, counts as numbers", () => {
  const v = { address: ALICE, locked: "5", since: 1, until: 0, nfts: 2, canPropose: true };
  assert.equal(checkVoter(v, ALICE), v);
  for (const w of [{ ...v, address: BOB }, { ...v, nfts: "<img>" }, { ...v, nfts: -1 }, { ...v, locked: 5 }, { ...v, canPropose: "yes" }, null]) {
    assert.throws(() => checkVoter(w, ALICE), ChainError);
  }
  const h = { address: ALICE, claimable: 1, ids: [3, 4], supply: 9, granted: 20, sealed: false };
  assert.equal(checkHolder(h, ALICE), h);
  for (const k of [{ ...h, claimable: "1<script>" }, { ...h, claimable: 1.5 }, { ...h, ids: ["3"] }, { ...h, address: BOB }, { ...h, sealed: 0 }]) {
    assert.throws(() => checkHolder(k, ALICE), ChainError);
  }
});

const risk = { maxLtv: "1", lltv: "2", liquidationBonus: "3", closeFactor: "4", reserveFactor: "5", supplyCap: "6", borrowCap: "7",
  collateralCap: "8", rateBase: "9", rateSlope1: "10", rateSlope2: "11", rateKink: "12" };
const proposal = (over = {}) => ({
  id: 7, kind: "params", title: "Raise the cap", proposer: ALICE, start: 10, end: 20, status: "voting", super: false,
  nftSupply: 5, tokLocked: "100", nftBps: 3000, quorumBps: 1000, nft: { yes: 1, no: 0, abstain: 0 },
  tok: { yes: "10", no: "0", abstain: "0" }, weighted: { yes: 300, no: 0, abstain: 0, scale: 1_000_000_000 },
  passing: false, result: "", args: { market: 1, params: risk }, ...over,
});

test("proposals: every kind's arguments as the realm writes them pass", () => {
  const args = {
    params: { market: 1, params: risk },
    list: { loan: "a.A", collateral: "b.B", pool: "a:b:3000", window: 1800, maxDeviation: 200, minLiquidity: "0", feeRecipient: ALICE, params: risk },
    oracle: { market: 2, pool: "p", window: 600, maxDeviation: -1, minLiquidity: "5" },
    fee: { market: 1, recipient: BOB }, freeze: { market: 1 }, unfreeze: { market: 1 }, unpause: { market: 3 },
    cancel: { action: 4 }, guardian: { address: BOB }, owner: { address: BOB }, "revoke-guardian": {},
    delay: { seconds: 86400 }, weights: { nftBps: 2500 }, rules: { quorumBps: 1500, proposalTokens: "5", votingPeriod: 3600 },
  };
  for (const [kind, a] of Object.entries(args)) {
    const p = proposal({ kind, args: a });
    assert.equal(checkProposal(p), p, kind);
  }
  const withVoter = proposal({ voter: { nfts: 1, tokens: "0", voted: false } });
  assert.equal(checkProposal(withVoter), withVoter);
  assert.deepEqual(checkProposals([proposal()]), [proposal()]);
});

test("proposals: a malformed one comes back marked with its id when it has one", () => {
  const cases = [
    [proposal({ id: "7<img>" }), null],
    [proposal({ kind: "drain" }), 7],
    [proposal({ status: "<b>done</b>" }), 7],
    [proposal({ title: 5 }), 7],
    [proposal({ nft: { yes: "1<i>", no: 0, abstain: 0 } }), 7],
    [proposal({ nftSupply: "5" }), 7],
    [proposal({ weighted: { yes: 1, no: 0, abstain: 0, scale: 0 } }), 7],
    [proposal({ end: 9e15 }), 7],
    [proposal({ args: { market: "1<b>", params: risk } }), 7],
    [proposal({ args: { market: 1, params: { ...risk, lltv: 2 } } }), 7],
    [proposal({ kind: "weights", args: { nftBps: 20000 } }), 7],
    [proposal({ voter: { nfts: "2", tokens: "0", voted: false } }), 7],
    [null, null],
  ];
  for (const [i, [p, id]] of cases.entries()) {
    const r = checkProposal(p);
    assert.equal(typeof r.malformed, "string", `case ${i}`);
    assert.equal(r.id, id, `case ${i}`);
  }
  assert.throws(() => checkProposals({ 0: proposal() }), ChainError);
});
