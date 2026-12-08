// node --test web/test/wallet.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { Wallet } from "../js/wallet.js";

const NET = { chainId: "onyx-1", name: "onyx testnet", rpc: ["https://rpc.example"], gasPrice: 1n };
const ALICE = "g1j0lf76uuzs22vhqxvp3qxfwzgmwsk0atmqsuxq";
const BOB = "g1s8zuyx3n70hw5c0m29ernmh7mrfgvkwww8zme9";

// A stand-in for the wallet extension: `account` is what GetAccount answers
// (null while locked or before this site was approved).
function fakeAdena(account) {
  const a = {
    account, handlers: {}, on: [], sent: [],
    async GetAccount() {
      return a.account ? { status: "success", data: { ...a.account } } : { status: "failure", type: "WALLET_LOCKED", message: "locked" };
    },
    async AddEstablish() { return { status: "success" }; },
    On(ev, fn) { a.on.push(ev); a.handlers[ev] = fn; },
    async DoContract(tx) { a.sent.push(tx); return { status: "success", data: { hash: "HASH" } }; },
  };
  globalThis.window = { adena: a };
  return a;
}

function wallet() {
  const w = new Wallet(NET, () => { w.changes++; });
  w.changes = 0;
  return w;
}

test("a site approved before reconnects silently and follows switches from then on", async () => {
  const a = fakeAdena({ address: ALICE, chainId: "onyx-1" });
  const w = wallet();
  await w.resume();
  assert.equal(w.address, ALICE);
  assert.equal(w.wrongNetwork, false);
  assert.deepEqual(a.on.sort(), ["changedAccount", "changedNetwork"]);
  // Switching accounts in the wallet reaches the page.
  a.account = { address: BOB, chainId: "onyx-1" };
  await a.handlers.changedAccount();
  assert.equal(w.address, BOB);
  a.account = { address: BOB, chainId: "test5" };
  await a.handlers.changedNetwork();
  assert.equal(w.wrongNetwork, true);
  assert.ok(w.changes >= 3);
});

test("listeners are registered once, however the page connected", async () => {
  const a = fakeAdena({ address: ALICE, chainId: "onyx-1" });
  const w = wallet();
  await w.resume();
  await w.connect();
  await w.connect();
  assert.equal(a.on.length, 2);
});

test("a site not approved yet stays disconnected and asks nothing", async () => {
  const a = fakeAdena(null);
  const w = wallet();
  await w.resume();
  assert.equal(w.address, null);
  assert.equal(a.on.length, 0);
  assert.equal(w.changes, 0);
  globalThis.window = {};
  await wallet().resume(); // no wallet installed: nothing happens
});

test("verify passes while the wallet is where the page was built for", async () => {
  fakeAdena({ address: ALICE, chainId: "onyx-1" });
  const w = wallet();
  await w.connect();
  const before = w.changes;
  await w.verify();
  assert.equal(w.changes, before);
});

test("verify stops a signature after an account switch the page has not caught", async () => {
  const a = fakeAdena({ address: ALICE, chainId: "onyx-1" });
  const w = wallet();
  await w.connect();
  a.account = { address: BOB, chainId: "onyx-1" }; // no event delivered
  await assert.rejects(w.verify(), /switched accounts/);
  assert.equal(w.address, BOB); // the page now shows that account
  await w.verify(); // and acts for it once the user has looked
});

test("verify stops a signature on another network, or a locked wallet", async () => {
  const a = fakeAdena({ address: ALICE, chainId: "onyx-1" });
  const w = wallet();
  await w.connect();
  a.account = { address: ALICE, chainId: "test5" };
  await assert.rejects(w.verify(), /Your wallet is on test5; this site uses onyx-1/);
  assert.equal(w.wrongNetwork, true);
  a.account = null;
  await assert.rejects(w.verify(), /locked or not connected/);
  assert.equal(w.address, null);
});

test("send builds one transaction from the calls", async () => {
  const a = fakeAdena({ address: ALICE, chainId: "onyx-1" });
  const w = wallet();
  await w.connect();
  const hash = await w.send([{ pkg: "gno.land/r/x", func: "Supply", args: ["1", 5n], gas: 10e6 }]);
  assert.equal(hash, "HASH");
  assert.deepEqual(a.sent[0].messages[0].value, { caller: ALICE, send: "", pkg_path: "gno.land/r/x", func: "Supply", args: ["1", "5"] });
});
