// Turns a user action into the realm calls of ONE transaction, so the user
// approves once in Adena. Wraps native GNOT only as far as needed, approves
// only the exact amount and only when the allowance is short, and unwraps
// GNOT on the way out. Pure: no network, easy to test.

const WUGNOT = "gno.land/r/gnoland/wugnot";
const MIN_WRAP = 1000n; // wugnot.Deposit minimum, in ugnot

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
 *   market: MarketJSON object; wallet: { tokens: { [key]: {balance, allowance} } }
 *   amount: BigInt base units; unwrap: BigInt to unwrap after a push (native only)
 *   args:   extra leading args after the market id (e.g. a borrower address)
 * @returns { calls, steps }
 */
export function plan(action, ctx) {
  const { realm, realmAddress, market, wallet, amount } = ctx;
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
