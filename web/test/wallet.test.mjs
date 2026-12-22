// node --test web/test/wallet.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { Wallet, UnclearError } from "../js/wallet.js";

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
    answer: { status: "success", data: { hash: "HASH" } },
    async DoContract(tx) { a.sent.push(tx); return a.answer; },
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
  await w.send([{ pkg: "gno.land/r/x", func: "Supply", args: ["1", 5n], gas: 10e6 }]);
  assert.deepEqual(a.sent[0].messages[0].value, { caller: ALICE, send: "", pkg_path: "gno.land/r/x", func: "Supply", args: ["1", "5"] });
});

// What the wallet answers decides what the page may say. Shapes: Adena's
// approve-transaction page (the node's own result on success; hash, error and
// log on failure).
const CALL = [{ pkg: "gno.land/r/x", func: "Repay", args: ["1", 5n], gas: 10e6 }];
const REFUSED = "msg:0,success:false,log:--= Error =--\nData: market: position would be unhealthy\nMsg Traces:\n";
async function answered(answer) {
  const a = fakeAdena({ address: ALICE, chainId: "onyx-1" });
  a.answer = answer;
  const w = wallet();
  await w.connect();
  return { a, out: w.send(CALL) };
}

test("send asks the wallet to wait for the block, and reports the block that executed it", async () => {
  const ok = { ResponseBase: { Error: null, Log: "msg:0,success:true,log:,events:[]" } };
  const { a, out } = await answered({ status: "success", data: { hash: "HASH", height: "42", check_tx: ok, deliver_tx: ok } });
  assert.deepEqual(await out, { hash: "HASH", height: 42 });
  assert.equal(a.sent[0].commit, true);
});

test("a transaction the node only accepted is not reported as executed", async () => {
  // A wallet that does not know the commit flag, and one that answers height 0.
  assert.deepEqual(await (await answered({ status: "success", data: { hash: "HASH" } })).out, { hash: "HASH", height: 0 });
  assert.deepEqual(await (await answered({ status: "success", data: { hash: "HASH", height: "0" } })).out, { hash: "HASH", height: 0 });
});

test("a failure inside the block is a failure, wherever the wallet reports it", async () => {
  const bad = { ResponseBase: { Error: { "@type": "/std.InternalError" }, Log: REFUSED } };
  for (const answer of [
    { status: "failure", type: "TRANSACTION_FAILED", data: { hash: "ab", error: "Error", log: REFUSED } },
    { status: "failure", type: "TRANSACTION_FAILED", data: { deliverTx: { log: REFUSED } } },
    { status: "success", data: { hash: "HASH", height: "42", deliver_tx: bad } },
  ]) {
    await assert.rejects((await answered(answer)).out, /failed and nothing was moved: market: position would be unhealthy$/);
  }
});

test("a lost answer is reported as unknown, never as failed", async () => {
  await assert.rejects((await answered({ status: "failure", type: "NETWORK_TIMEOUT", message: "timeout", data: {} })).out,
    (e) => e instanceof UnclearError && e.hash === "" && /not known yet/.test(e.message));
  // Signed and sent, but no answer from the chain: the hash is there to look up.
  await assert.rejects((await answered({ status: "failure", type: "TRANSACTION_FAILED", data: { hash: "ab", error: "Error: timed out" } })).out,
    (e) => e instanceof UnclearError && e.hash === "ab");
});

test("a refusal by the user stays the wallet's own message", async () => {
  await assert.rejects((await answered({ status: "failure", type: "TRANSACTION_REJECTED", message: "The transaction has been rejected by the user.", data: {} })).out,
    (e) => !(e instanceof UnclearError) && e.message === "The transaction has been rejected by the user.");
});
