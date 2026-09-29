// node --test web/test/plan.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { plan } from "../js/plan.js";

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
