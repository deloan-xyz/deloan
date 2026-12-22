// node --test web/test/plan.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { plan, limit, check, repayOffer, liquidationMax, liquidationDefault, checkLiquidation, liquidationSeize,
  reopensAt, withdrawHold, liquidationHold, healthOf, FULL_LIQUIDATION_HF, FEE_SLACK_BPS, PRICE_SLACK_BPS } from "../js/plan.js";

const GNOT = { key: "gno.land/r/gnoland/wugnot.wugnot", realm: "gno.land/r/gnoland/wugnot", wrapsNative: true };
const GNS = { key: "gno.land/r/gnoswap/gns.GNS", realm: "gno.land/r/gnoswap/gns", wrapsNative: false };
const m1 = { id: "1", loan: GNS, collateral: GNOT }; // borrow GNS against GNOT
const m2 = { id: "2", loan: GNOT, collateral: GNS };
const base = { realm: "gno.land/r/x/deloan/markets", realmAddress: "g1realm" };
const wallet = (t) => ({ tokens: t });
const names = (p) => p.calls.map((c) => `${c.pkg.split("/").pop()}.${c.func}`);

test("supply GNS with enough allowance is a single call", () => {
  const p = plan("Supply", { ...base, market: m1, amount: 100n, wallet: wallet({ [GNS.key]: { balance: "500", allowance: "100" } }) });
  assert.deepEqual(names(p), ["markets.Supply"]);
  assert.deepEqual(p.calls[0].args, ["1", 100n]);
});

test("supply GNS short of allowance approves exactly the amount first", () => {
  const p = plan("Supply", { ...base, market: m1, amount: 100n, wallet: wallet({ [GNS.key]: { balance: "500", allowance: "5" } }) });
  assert.deepEqual(names(p), ["gns.Approve", "markets.Supply"]);
  assert.deepEqual(p.calls[0].args, ["g1realm", 100n]);
});

test("GNOT collateral wraps only what wugnot does not cover", () => {
  const p = plan("SupplyCollateral", { ...base, market: m1, amount: 5_000_000n, wallet: wallet({ [GNOT.key]: { balance: "2000000", allowance: "0" } }) });
  assert.deepEqual(names(p), ["wugnot.Deposit", "wugnot.Approve", "markets.SupplyCollateral"]);
  assert.equal(p.calls[0].send, "3000000ugnot");
});

test("a tiny wrap is raised to wugnot's 1000 ugnot minimum", () => {
  const p = plan("Supply", { ...base, market: m2, amount: 10n, wallet: wallet({ [GNOT.key]: { balance: "0", allowance: "10" } }) });
  assert.equal(p.calls[0].send, "1000ugnot");
});

test("borrowing GNOT unwraps it; borrowing GNS does not", () => {
  assert.deepEqual(names(plan("Borrow", { ...base, market: m2, amount: 7n, wallet: wallet({}) })), ["markets.Borrow", "wugnot.Withdraw"]);
  assert.deepEqual(names(plan("Borrow", { ...base, market: m1, amount: 7n, wallet: wallet({}) })), ["markets.Borrow"]);
});

test("withdraw-all unwraps the previewed amount, not the huge request", () => {
  const p = plan("Withdraw", { ...base, market: m2, amount: 1n << 62n, unwrap: 12345n, wallet: wallet({}) });
  assert.deepEqual(p.calls[1].args, [12345n]);
});

test("liquidation passes the borrower before the amount", () => {
  const p = plan("Liquidate", { ...base, market: m1, amount: 50n, args: ["g1bob"], wallet: wallet({ [GNS.key]: { balance: "50", allowance: "50" } }) });
  assert.deepEqual(p.calls.at(-1).args, ["1", "g1bob", 50n]);
});

test("there is no plan without the market contract's address to approve", () => {
  assert.throws(() => plan("Supply", { ...base, realmAddress: null, market: m1, amount: 1n, wallet: wallet({}) }), /No market contract address/);
});

test("a liquidation approves and offers exactly the chosen amount", () => {
  const p = plan("Liquidate", { ...base, market: m1, amount: 300n, args: ["g1bob"], wallet: wallet({ [GNS.key]: { balance: "1000", allowance: "0" } }) });
  assert.deepEqual(names(p), ["gns.Approve", "markets.Liquidate"]);
  assert.deepEqual(p.calls[0].args, ["g1realm", 300n]);
  assert.deepEqual(p.calls[1].args, ["1", "g1bob", 300n]);
});

// ---------- limits and checks ----------

const WAD = 10n ** 18n;
const TUSD = { key: "gno.land/r/t/tusd.TUSD", realm: "gno.land/r/t/tusd", symbol: "TUSD", decimals: 6, wrapsNative: false };
const WGNOT = { ...GNOT, symbol: "GNOT", decimals: 6 };
const TWO = 2n * 10n ** 36n; // 1 GNOT unit = 2 TUSD units
// Borrow TUSD against GNOT: 75% borrow limit, half the debt per liquidation, 5% bonus.
const mk = (over = {}, params = {}, oracle = {}) => ({
  id: 1, loan: TUSD, collateral: WGNOT,
  supplied: "900000000", borrowed: "500000000", available: "400000000", collateralTotal: "100000000",
  params: { maxLtv: String((75n * WAD) / 100n), lltv: String((80n * WAD) / 100n), liquidationBonus: String((5n * WAD) / 100n),
    closeFactor: String(WAD / 2n), supplyCap: "1000000000", borrowCap: "800000000", collateralCap: "200000000", minDebt: "0", ...params },
  oracle: { status: "ok", price: String(TWO), ...oracle },
  frozen: false, paused: false, ...over,
});
const pos = (over = {}) => ({ supplied: "0", debt: "0", collateral: "0", maxBorrow: "0", maxWithdrawCollateral: "0", healthFactor: null, ...over });
const T = (n) => BigInt(n) * 1_000_000n; // whole tokens, 6 decimals
const checkAt = (tab, m, p, amount, spendable = T(1000), now) => check(tab, { market: m, position: p, amount, token: tab === "collateral" || tab === "release" ? m.collateral : m.loan,
  ...limit(tab, { market: m, position: p, spendable }), now });

test("the slack: fees may grow 0.1% and the price may fall 0.5% before the block", () => {
  assert.equal(FEE_SLACK_BPS, 10n);
  assert.equal(PRICE_SLACK_BPS, 50n);
});

test("borrow MAX stays under what the node says can be borrowed now", () => {
  // 1 GNOT at 2 TUSD, 75%: the node allows 1.5 TUSD; MAX offers it at a 0.5% lower price.
  const fresh = limit("borrow", { market: mk(), position: pos({ collateral: T(1), maxBorrow: "1500000" }), spendable: 0n });
  assert.deepEqual(fresh, { max: 1_492_500n, label: "Can borrow" });
  // With 1 TUSD owed the node allows 0.5 more; MAX also leaves for the debt's fee.
  const owing = limit("borrow", { market: mk(), position: pos({ collateral: T(1), debt: T(1), maxBorrow: "500000" }), spendable: 0n });
  assert.equal(owing.max, 1_492_500n - 1_000_000n - 1_000n);
  // No price, no borrowing.
  assert.equal(limit("borrow", { market: mk({}, {}, { status: "unavailable", price: undefined }), position: pos({ collateral: T(1), maxBorrow: null }), spendable: 0n }).max, 0n);
});

test("supply MAX leaves room under the cap for the fees the borrowers add", () => {
  assert.deepEqual(limit("supply", { market: mk(), position: pos(), spendable: T(200) }), { max: 99_500_000n, label: "Up to the supply cap" });
  assert.deepEqual(limit("supply", { market: mk(), position: pos(), spendable: T(50) }), { max: T(50), label: "Wallet" });
});

test("removing collateral from a loan keeps slack; without a loan it is all yours", () => {
  // The node's figure: 5 GNOT less what 1 TUSD needs at 2 TUSD and 75%.
  const p = pos({ collateral: T(5), debt: T(1), maxWithdrawCollateral: "4333333", healthFactor: "7500000000000000000" });
  const r = limit("release", { market: mk(), position: p, spendable: 0n });
  assert.equal(r.max, 4_329_313n);
  assert.ok(r.max < 4_333_333n);
  assert.deepEqual(limit("release", { market: mk(), position: pos({ collateral: T(5), maxWithdrawCollateral: String(T(5)) }), spendable: 0n }), { max: T(5), label: "Can remove" });
});

test("with the price feed down, collateral without a loan can still be removed", () => {
  const down = mk({}, {}, { status: "unavailable", price: undefined });
  const free = pos({ collateral: T(5), maxBorrow: null, maxWithdrawCollateral: null });
  assert.deepEqual(limit("release", { market: down, position: free, spendable: 0n }), { max: T(5), label: "Can remove" });
  assert.equal(checkAt("release", down, free, T(5)), "");
  // With a loan it waits for the price.
  const owing = pos({ collateral: T(5), debt: T(1), maxBorrow: null, maxWithdrawCollateral: null });
  assert.equal(limit("release", { market: down, position: owing, spendable: 0n }).max, 0n);
  assert.match(checkAt("release", down, owing, 1n), /price feed is not settled/);
  assert.match(checkAt("borrow", mk({}, {}, { status: "thin" }), owing, 1n), /thinner than this market's floor/);
});

test("a frozen market refuses deposits, except collateral for a loan", () => {
  const m = mk({ frozen: true });
  assert.match(checkAt("supply", m, pos(), T(1)), /frozen/);
  assert.match(checkAt("borrow", m, pos({ collateral: T(10), maxBorrow: String(T(10)) }), T(1)), /frozen/);
  assert.match(checkAt("collateral", m, pos(), T(1)), /only a borrower can add collateral/);
  assert.equal(checkAt("collateral", m, pos({ debt: T(1), collateral: T(1) }), T(1)), "");
  assert.equal(checkAt("repay", m, pos({ debt: T(5) }), T(1)), "");
  assert.equal(checkAt("withdraw", m, pos({ supplied: T(5) }), T(1)), "");
  assert.equal(checkAt("release", m, pos({ collateral: T(5), maxWithdrawCollateral: String(T(5)) }), T(1)), "");
});

test("a paused market takes repayments and collateral only", () => {
  const m = mk({ paused: true });
  assert.match(checkAt("supply", m, pos(), T(1)), /paused/);
  assert.match(checkAt("release", m, pos({ collateral: T(5) }), T(1)), /paused/);
  assert.equal(checkAt("repay", m, pos({ debt: T(5) }), T(1)), "");
  assert.equal(checkAt("collateral", m, pos(), T(1)), "");
});

test("more than the limit is refused with the limit in words", () => {
  assert.equal(checkAt("supply", mk(), pos(), T(11), T(10)), "At most 10 TUSD (wallet).");
});

test("minDebt: a borrow must leave at least the smallest loan", () => {
  const m = mk({}, { minDebt: String(T(10)) });
  const room = { collateral: T(1000), maxBorrow: String(T(1000)) };
  assert.equal(checkAt("borrow", m, pos(room), T(5)), "The smallest loan in this market is 10 TUSD: borrow at least 10 TUSD.");
  assert.equal(checkAt("borrow", m, pos({ ...room, debt: T(4) }), T(5)), "The smallest loan in this market is 10 TUSD: borrow at least 6 TUSD.");
  assert.equal(checkAt("borrow", m, pos({ ...room, debt: T(4) }), T(6)), "");
  assert.equal(checkAt("borrow", m, pos(room), T(10)), "");
  // "0" is no minimum.
  assert.equal(checkAt("borrow", mk(), pos(room), 1n), "");
});

test("minDebt: a partial repayment must leave at least the smallest loan; all of it always works", () => {
  const m = mk({}, { minDebt: String(T(10)) });
  const owing = pos({ debt: T(15) });
  assert.equal(checkAt("repay", m, owing, T(6)), "A partial repayment must leave at least 10 TUSD owed: repay up to 5 TUSD, or all of it.");
  assert.equal(checkAt("repay", m, owing, T(5)), "");
  assert.equal(checkAt("repay", m, owing, T(15)), "");
  // Under the minimum already (it was raised): only all of it.
  assert.equal(checkAt("repay", m, pos({ debt: T(8) }), T(3)), "Repay all of it: this market keeps every loan at 10 TUSD or more.");
  assert.equal(checkAt("repay", m, pos({ debt: T(8) }), T(8)), "");
  // What MAX offers when the wallet cannot repay it all.
  assert.deepEqual(limit("repay", { market: m, position: owing, spendable: T(12) }), { max: T(5), label: "Leaves the minimum loan" });
  assert.deepEqual(limit("repay", { market: m, position: owing, spendable: T(3) }), { max: T(3), label: "Wallet" });
  assert.deepEqual(limit("repay", { market: m, position: owing, spendable: T(20) }), { max: T(15), label: "Debt" });
});

test("repaying everything offers a little more than the debt read, within the wallet", () => {
  assert.equal(repayOffer(T(4), T(10), T(100)), T(4)); // partial: exactly the amount
  assert.equal(repayOffer(T(10), T(10), T(100)), T(10) + T(10) / 2000n + 10n);
  assert.equal(repayOffer(T(10), T(10), T(10) + 2000n), T(10) + 2000n); // the wallet caps it
  assert.equal(repayOffer(T(10), T(10), T(10)), T(10));
});

test("liquidation: half the debt at health 0.95 or more, all of it below", () => {
  const m = mk();
  const item = (hf) => ({ account: "g1bob", debt: "1001", collateral: "100000", healthFactor: String(hf) });
  assert.equal(FULL_LIQUIDATION_HF, (95n * WAD) / 100n);
  assert.equal(liquidationMax(m, item(FULL_LIQUIDATION_HF)), 501n); // rounded up, as the contract does
  assert.equal(liquidationMax(m, item((99n * WAD) / 100n)), 501n);
  assert.equal(liquidationMax(m, item(FULL_LIQUIDATION_HF - 1n)), 1001n);
  assert.equal(liquidationMax(m, item(0n)), 1001n);
  // The default: the most allowed, or what the liquidator holds.
  assert.equal(liquidationDefault(m, item(FULL_LIQUIDATION_HF), 300n), 300n);
  assert.equal(liquidationDefault(m, item(FULL_LIQUIDATION_HF), 10_000n), 501n);
  assert.equal(liquidationDefault(m, item(0n), 10_000n), 1001n);
});

test("liquidation amounts are checked against the cap and the wallet", () => {
  const m = mk();
  const i = { account: "g1bob", debt: String(T(10)), collateral: String(T(100)), healthFactor: String(FULL_LIQUIDATION_HF) };
  assert.match(checkLiquidation(m, i, 0n, T(100)), /Enter how much of the loan to repay/);
  assert.equal(checkLiquidation(m, i, T(5) + 1n, T(100)), "At most 5 TUSD for this loan now.");
  assert.equal(checkLiquidation(m, i, T(4), T(3)), "You have 3 TUSD to repay with.");
  assert.equal(checkLiquidation(m, i, T(1), 0n), "You have no TUSD to repay with.");
  assert.equal(checkLiquidation(m, i, T(5), T(5)), "");
  const gnotLoan = mk({ loan: WGNOT, collateral: TUSD });
  assert.equal(checkLiquidation(gnotLoan, i, T(1), 0n), "You have no GNOT to repay with, after keeping 2 GNOT for fees.");
});

test("what a liquidation receives: the repaid value plus the bonus, at most all the collateral", () => {
  const m = mk();
  const i = { account: "g1bob", debt: "1000", collateral: "100000", healthFactor: "0" };
  assert.equal(liquidationSeize(m, i, 500n), 262n); // 500 TUSD units * 1.05 / 2
  assert.equal(liquidationSeize(m, { ...i, collateral: "100" }, 500n), 100n);
  assert.equal(liquidationSeize(mk({}, {}, { status: "unavailable", price: undefined }), i, 500n), null);
});

// ---------- after an unpause (fourth pass D1) ----------

// 2026-12-07 14:00:00 UTC; the market was paused 20 minutes and unpaused at 14:00.
const NOW = 1_796_652_000;
const unpaused = (over = {}) => mk({ liquidationsFrom: NOW + 1200, ...over });

test("after an unpause, lenders' withdrawals wait with liquidations, until the time the market gives", () => {
  assert.equal(reopensAt(unpaused(), NOW), NOW + 1200);
  assert.equal(withdrawHold(unpaused(), NOW),
    "Withdrawals reopen at 14:20 UTC (in 20 min), together with liquidations: after an unpause both wait as long as the pause lasted, at most one hour.");
  assert.equal(liquidationHold(unpaused(), NOW),
    "Liquidations reopen at 14:20 UTC (in 20 min), together with withdrawals: after an unpause both wait as long as the pause lasted, at most one hour.");
  assert.match(withdrawHold(unpaused(), NOW + 1170), /\(in under a minute\)/);
  assert.match(withdrawHold(unpaused(), NOW + 1), /\(in 20 min\)/);
  // Open again from that second on.
  assert.equal(withdrawHold(unpaused(), NOW + 1200), "");
  assert.equal(liquidationHold(unpaused(), NOW + 1200), "");
  // Never paused (0), or a realm from before the field: open.
  assert.equal(withdrawHold(mk({ liquidationsFrom: 0 }), NOW), "");
  assert.equal(withdrawHold(mk(), NOW), "");
  // Paused again: the pause says so, not the grace.
  assert.equal(reopensAt(unpaused({ paused: true }), NOW), 0);
});

test("the withdraw check refuses during the hold; every other action is as before", () => {
  const m = unpaused();
  const lender = pos({ supplied: T(50) });
  assert.match(checkAt("withdraw", m, lender, T(1), T(1000), NOW), /^Withdrawals reopen at 14:20 UTC/);
  assert.equal(checkAt("withdraw", m, lender, T(1), T(1000), NOW + 1200), "");
  const room = pos({ collateral: T(1000), maxBorrow: String(T(1000)), debt: T(5), maxWithdrawCollateral: String(T(10)), healthFactor: "9000000000000000000" });
  assert.equal(checkAt("supply", m, room, T(1), T(1000), NOW), "");
  assert.equal(checkAt("borrow", m, room, T(1), T(1000), NOW), "");
  assert.equal(checkAt("repay", m, room, T(1), T(1000), NOW), "");
  assert.equal(checkAt("collateral", m, room, T(1), T(1000), NOW), "");
  assert.equal(checkAt("release", m, room, T(1), T(1000), NOW), "");
  // While still paused the pause message comes first.
  assert.match(checkAt("withdraw", unpaused({ paused: true }), lender, T(1), T(1000), NOW), /paused/);
});

test("a full collateral cap stops new depositors, not a borrower protecting a loan", () => {
  // p/market SupplyCollateral: `if !defending && newTotal > CollateralCap`.
  for (const collateralTotal of ["200000000", "250000000"]) { // at the cap, and past it
    const m = mk({ collateralTotal });
    const borrower = pos({ debt: T(1), collateral: T(1) });
    assert.deepEqual(limit("collateral", { market: m, position: borrower, spendable: T(50) }), { max: T(50), label: "Wallet" });
    assert.equal(checkAt("collateral", m, borrower, T(50), T(50)), "");
    assert.equal(limit("collateral", { market: m, position: pos(), spendable: T(50) }).max, 0n);
    assert.match(checkAt("collateral", m, pos(), T(1), T(50)), /At most 0 GNOT \(up to the collateral cap\)/);
  }
});

test("borrowing waits while a market holds more collateral than its cap", () => {
  // p/market Borrow refuses with ErrCollateralCap above the cap, not at it.
  const p = pos({ debt: T(5), collateral: T(100), maxBorrow: String(T(10)), healthFactor: String(9n * WAD) });
  assert.equal(checkAt("borrow", mk({ collateralTotal: "200000000" }), p, T(1)), "");
  assert.match(checkAt("borrow", mk({ collateralTotal: "200000001" }), p, T(1)), /more collateral than its cap/);
  assert.equal(checkAt("repay", mk({ collateralTotal: "200000001" }), p, T(1)), "");
});

test("a loan without a health figure is unknown, not safe", () => {
  assert.equal(healthOf(pos()), null); // no loan
  assert.equal(healthOf(pos({ debt: "1", healthFactor: null })), undefined); // a loan, price feed down
  assert.equal(healthOf(pos({ debt: "1", healthFactor: "990000000000000000" })), "990000000000000000");
});
