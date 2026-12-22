// Turns a user action into the realm calls of ONE transaction, so the user
// approves once in Adena. Wraps native GNOT only as far as needed, approves
// only the exact amount and only when the allowance is short, and unwraps
// GNOT on the way out. Also the rules behind the amount field: what MAX
// offers and what the contract would refuse. Pure: no network, easy to test.
import { WAD, PRICE_SCALE, units } from "./fmt.js";

const WUGNOT = "gno.land/r/gnoland/wugnot";
const MIN_WRAP = 1000n; // wugnot.Deposit minimum, in ugnot
export const GAS_RESERVE = 2_000_000n; // native GNOT kept for fees when paying in GNOT

// Gas per call, measured on the mainnet-tree rehearsal with headroom.
export const GAS = {
  Deposit: 12e6, Unwrap: 12e6, Approve: 12e6,
  Supply: 45e6, Withdraw: 60e6, SupplyCollateral: 40e6,
  WithdrawCollateral: 100e6, Borrow: 110e6, Repay: 60e6, RepayFor: 60e6, Liquidate: 140e6,
};

const PULLS = { Supply: "loan", SupplyCollateral: "collateral", Repay: "loan", RepayFor: "loan", Liquidate: "loan" };
const PUSHES = { Withdraw: "loan", WithdrawCollateral: "collateral", Borrow: "loan" };

/**
 * @param action  one of the realm functions above
 * @param ctx     { realm, realmAddress, market, wallet, amount, unwrap, args }
 *   realmAddress: the address to approve, derived from the realm path (never a node's word)
 *   market: MarketJSON object with the pinned tokens; wallet: { tokens: { [key]: {balance, allowance} } }
 *   amount: BigInt base units; unwrap: BigInt to unwrap after a push (native only)
 *   args:   extra leading args after the market id (e.g. a borrower address)
 * @returns { calls, steps }
 */
export function plan(action, ctx) {
  const { realm, realmAddress, market, wallet, amount } = ctx;
  if (!realmAddress) throw new Error("No market contract address to approve.");
  const calls = [], steps = [];
  const id = String(market.id);
  const extra = ctx.args || [];

  if (PULLS[action]) {
    const tok = market[PULLS[action]];
    const w = wallet.tokens[tok.key] || { balance: "0", allowance: "0" };
    if (tok.wrapsNative) {
      const have = BigInt(w.balance);
      if (amount > have) {
        let wrap = amount - have;
        if (wrap < MIN_WRAP) wrap = MIN_WRAP;
        calls.push({ pkg: WUGNOT, func: "Deposit", args: [], send: `${wrap}ugnot`, gas: GAS.Deposit });
        steps.push({ kind: "wrap", amount: wrap });
      }
    }
    if (BigInt(w.allowance) < amount) {
      calls.push({ pkg: tok.realm, func: "Approve", args: [realmAddress, amount], gas: GAS.Approve });
      steps.push({ kind: "approve", token: tok, amount });
    }
  }

  calls.push({ pkg: realm, func: action, args: [id, ...extra, amount], gas: GAS[action] });
  steps.push({ kind: "call", func: action, amount });

  if (PUSHES[action]) {
    const tok = market[PUSHES[action]];
    const unwrap = ctx.unwrap ?? amount;
    if (tok.wrapsNative && unwrap > 0n) {
      calls.push({ pkg: WUGNOT, func: "Withdraw", args: [unwrap], gas: GAS.Unwrap });
      steps.push({ kind: "unwrap", amount: unwrap });
    }
  }
  return { calls, steps };
}

// ---------- limits and checks ----------

// MAX leaves room for what moves between reading the chain and the block that
// carries the transaction: fees keep adding to every debt and to the market's
// totals, and the average price the market uses for new risk keeps moving.
export const FEE_SLACK_BPS = 10n; // debts and totals may grow 0.1%
export const PRICE_SLACK_BPS = 50n; // the price may fall 0.5%

const BPS = 10000n;
const ceilDiv = (a, b) => (a + b - 1n) / b;
const min = (...xs) => xs.reduce((a, b) => (b < a ? b : a));
const atLeast0 = (v) => (v > 0n ? v : 0n);
const feeSlack = (v) => ceilDiv(v * FEE_SLACK_BPS, BPS);
const minDebtOf = (m) => BigInt(m.params.minDebt ?? "0");
const show = (v, t) => `${units(v, t.decimals)} ${t.symbol}`;

/**
 * The most the amount field may hold for a tab, and what bounds it.
 * @param tab  supply | withdraw | borrow | collateral | release | repay
 * @param s    { market, position, spendable }: MarketJSON, PositionJSON, and
 *             what the wallet can pay in the tab's token
 * @returns { max, label }
 */
export function limit(tab, { market: m, position: pos, spendable }) {
  const debt = BigInt(pos.debt);
  switch (tab) {
    case "supply": {
      // The supplied total grows by the borrowers' fees until the block lands.
      const room = atLeast0(BigInt(m.params.supplyCap) - BigInt(m.supplied) - feeSlack(BigInt(m.borrowed)));
      return room < spendable ? { max: room, label: "Up to the supply cap" } : { max: spendable, label: "Wallet" };
    }
    case "withdraw": {
      // Withdrawing everything asks the realm for all of it (see buildPlan).
      const supplied = BigInt(pos.supplied), available = BigInt(m.available);
      return available < supplied ? { max: available, label: "Available now" } : { max: supplied, label: "Supplied" };
    }
    case "borrow": {
      if (pos.maxBorrow === null || !m.oracle.price) return { max: 0n, label: "Can borrow" };
      const price = (BigInt(m.oracle.price) * (BPS - PRICE_SLACK_BPS)) / BPS;
      const power = (((BigInt(pos.collateral) * price) / PRICE_SCALE) * BigInt(m.params.maxLtv)) / WAD;
      const ltvRoom = atLeast0(power - debt - feeSlack(debt));
      const capRoom = atLeast0(BigInt(m.params.borrowCap) - BigInt(m.borrowed) - feeSlack(BigInt(m.borrowed)));
      return { max: min(ltvRoom, capRoom, BigInt(m.available), BigInt(pos.maxBorrow)), label: "Can borrow" };
    }
    case "collateral": {
      // A borrower may go past the cap to protect a loan (p/market
      // SupplyCollateral): anyone could fill it just before a fall.
      if (debt > 0n) return { max: spendable, label: "Wallet" };
      const room = atLeast0(BigInt(m.params.collateralCap) - BigInt(m.collateralTotal));
      return room < spendable ? { max: room, label: "Up to the collateral cap" } : { max: spendable, label: "Wallet" };
    }
    case "release": {
      const coll = BigInt(pos.collateral);
      // Without a debt the realm releases collateral without reading the price.
      if (debt === 0n) return { max: coll, label: "Can remove" };
      const price = m.oracle.price ? (BigInt(m.oracle.price) * (BPS - PRICE_SLACK_BPS)) / BPS : 0n;
      if (pos.maxWithdrawCollateral === null || price === 0n) return { max: 0n, label: "Can remove" };
      // What must stay: the grown debt at the lowered price and MaxLTV, rounded up.
      const keep = ceilDiv(ceilDiv((debt + feeSlack(debt)) * WAD, BigInt(m.params.maxLtv)) * PRICE_SCALE, price);
      return { max: min(atLeast0(coll - keep), BigInt(pos.maxWithdrawCollateral)), label: "Can remove" };
    }
    case "repay": {
      // All of it when the wallet covers the debt (repayOffer adds the slack);
      // otherwise what the wallet holds, short of leaving less than the
      // market's minimum loan.
      if (spendable >= debt) return { max: debt, label: "Debt" };
      const minDebt = minDebtOf(m);
      if (minDebt > 0n && debt - spendable < minDebt) return { max: atLeast0(debt - minDebt), label: "Leaves the minimum loan" };
      return { max: spendable, label: "Wallet" };
    }
  }
  throw new Error(`unknown tab ${tab}`);
}

// A position's health factor: null without a loan, undefined when there is a
// loan and the chain gives no figure because it has no price, else the figure.
// PositionJSON answers null for the first two alike; only the debt tells them
// apart, and a loan nobody can price is not a safe one.
export const healthOf = (pos) => (BigInt(pos.debt) === 0n ? null : pos.healthFactor ?? undefined);

// ---------- after an unpause ----------
// Lenders' withdrawals and liquidations reopen together after an unpause, as
// long after it as the pause lasted and at most an hour later (r/markets
// LiquidationsFrom), so lenders cannot leave ahead of the liquidations that
// cover them. `now` is the chain's time in seconds.

// When withdrawals and liquidations reopen (seconds), or 0 if they are open
// now. A paused market says so on its own.
export function reopensAt(m, now) {
  const t = Number(m.liquidationsFrom ?? 0);
  return !m.paused && Number.isSafeInteger(t) && t > now ? t : 0;
}

const UNPAUSE_RULE = "after an unpause both wait as long as the pause lasted, at most one hour";
const hhmm = (t) => `${new Date(t * 1000).toISOString().slice(11, 16)} UTC`;
const wait = (s) => (s < 60 ? "in under a minute" : `in ${Math.ceil(s / 60)} min`);

// Why a lender cannot withdraw right now, or "".
export function withdrawHold(m, now) {
  const t = reopensAt(m, now);
  return t ? `Withdrawals reopen at ${hhmm(t)} (${wait(t - now)}), together with liquidations: ${UNPAUSE_RULE}.` : "";
}

// Why nobody can liquidate in this market right now, or "" (paused aside).
export function liquidationHold(m, now) {
  const t = reopensAt(m, now);
  return t ? `Liquidations reopen at ${hhmm(t)} (${wait(t - now)}), together with withdrawals: ${UNPAUSE_RULE}.` : "";
}

/**
 * What the contract would refuse about this amount, in words, or "".
 * @param s  { market, position, amount, max, label, token, now } with max and
 *           label from limit(), and now the chain's time in seconds (the
 *           browser's clock if not given)
 */
export function check(tab, { market: m, position: pos, amount, max, label, token, now = Math.floor(Date.now() / 1000) }) {
  const debt = BigInt(pos.debt);
  if (m.paused && !["repay", "collateral"].includes(tab)) return "This market is paused. Repaying and adding collateral still work.";
  if (tab === "withdraw") {
    const hold = withdrawHold(m, now);
    if (hold) return hold;
  }
  if (m.frozen && ["supply", "borrow"].includes(tab)) return "This market is frozen: no new supply or borrowing. Exits still work.";
  if (m.frozen && tab === "collateral" && debt === 0n) return "This market is frozen: only a borrower can add collateral, to protect a loan. Exits still work.";
  // Borrowing reads the price; removing collateral reads it only while there is a debt.
  if (tab === "borrow" || (tab === "release" && debt > 0n)) {
    if (m.oracle.status === "thin") return "The price pool is thinner than this market's floor, so borrowing and removing collateral from a loan wait until liquidity returns. Repaying and adding collateral still work.";
    if (m.oracle.status !== "ok") return "The price feed is not settled right now, so borrowing and removing collateral from a loan wait. Try again shortly.";
  }
  if (tab === "borrow" && BigInt(m.collateralTotal) > BigInt(m.params.collateralCap)) {
    return "This market holds more collateral than its cap, because borrowers may always add some to protect a loan. Borrowing waits until the total is back under the cap. Repaying and adding collateral still work.";
  }
  if (amount > max) return `At most ${show(max, token)} (${label.toLowerCase()}).`;
  const minDebt = minDebtOf(m);
  if (minDebt > 0n && tab === "borrow" && debt + amount < minDebt) {
    return `The smallest loan in this market is ${show(minDebt, token)}: borrow at least ${show(minDebt - debt, token)}.`;
  }
  if (minDebt > 0n && tab === "repay" && amount < debt && debt - amount < minDebt) {
    return debt > minDebt
      ? `A partial repayment must leave at least ${show(minDebt, token)} owed: repay up to ${show(debt - minDebt, token)}, or all of it.`
      : `Repay all of it: this market keeps every loan at ${show(minDebt, token)} or more.`;
  }
  return "";
}

// What to offer for a repayment. Repaying everything offers a little more
// than the debt read (0.05% and 10 units) because fees accrue until the block
// lands, and Repay pulls only what is owed. Never more than the wallet holds.
export function repayOffer(amount, debt, spendable) {
  if (amount < debt) return amount;
  const want = debt + debt / 2000n + 10n;
  const cap = spendable > amount ? spendable : amount;
  return want < cap ? want : cap;
}

// p/market FullLiquidationHF: below a 0.95 health factor one liquidation may
// repay the whole debt; at or above it, up to the market's close factor.
export const FULL_LIQUIDATION_HF = 950_000_000_000_000_000n;

// The most one liquidation of `item` (a LiquidatableJSON entry) may repay.
// The contract takes no more than this and never more than offered.
export function liquidationMax(m, item) {
  const debt = BigInt(item.debt);
  if (BigInt(item.healthFactor) < FULL_LIQUIDATION_HF) return debt;
  return ceilDiv(debt * BigInt(m.params.closeFactor), WAD);
}

// The amount a liquidation starts at: the most allowed, capped by what the
// liquidator can pay.
export const liquidationDefault = (m, item, spendable) => min(liquidationMax(m, item), spendable);

// What is wrong with a liquidation offer, in words, or "". spendable is what
// the wallet can pay, native GNOT less GAS_RESERVE for a GNOT loan.
export function checkLiquidation(m, item, amount, spendable) {
  const t = m.loan, kept = t.wrapsNative ? `, after keeping ${units(GAS_RESERVE, 6)} GNOT for fees` : "";
  if (spendable <= 0n) return `You have no ${t.symbol} to repay with${kept}.`;
  if (amount <= 0n) return `Enter how much of the loan to repay, in ${t.symbol}.`;
  const cap = liquidationMax(m, item);
  if (amount > cap) return `At most ${show(cap, t)} for this loan now.`;
  if (amount > spendable) return `You have ${show(spendable, t)} to repay with${kept}.`;
  return "";
}

// Collateral a liquidation repaying `amount` receives at the oracle price,
// bonus included, up to all the borrower's collateral; null without a price.
export function liquidationSeize(m, item, amount) {
  if (!m.oracle.price || BigInt(m.oracle.price) === 0n) return null;
  const seized = (((amount * (WAD + BigInt(m.params.liquidationBonus))) / WAD) * PRICE_SCALE) / BigInt(m.oracle.price);
  return min(seized, BigInt(item.collateral));
}
