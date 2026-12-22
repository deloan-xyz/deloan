// node --test web/test/chain.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { Chain, ChainError, b64text, goUnquote, qevalString, coinAmount, readPages, hashHex, txReason, TxFailed } from "../js/chain.js";

test("goUnquote: every Go escape", () => {
  assert.equal(goUnquote("plain text"), "plain text");
  assert.equal(goUnquote(String.raw`\a\b\f\n\r\t\v\\\"\'`), "\x07\b\f\n\r\t\v\\\"'");
  assert.equal(goUnquote(String.raw`\x41\x7f`), "A\x7f");
  assert.equal(goUnquote(String.raw`é€`), "é€");
  assert.equal(goUnquote(String.raw`\U0001f600`), "😀");
  assert.equal(goUnquote(String.raw`\101\000\177`), "A\0\x7f");
});

test("goUnquote: \\x and octal escapes are bytes, read as UTF-8", () => {
  assert.equal(goUnquote(String.raw`\xc3\xa9`), "é");
  assert.equal(goUnquote(String.raw`\303\251`), "é");
  assert.equal(goUnquote(String.raw`caf\xc3\xa9 \xe2\x82\xac`), "café €");
  // A byte that is not UTF-8 becomes U+FFFD, as anywhere text is decoded.
  assert.equal(goUnquote(String.raw`a\xffb`), "a�b");
});

test("goUnquote: raw characters pass through, multi-byte ones included", () => {
  assert.equal(goUnquote("café 😀 \t tab"), "café 😀 \t tab");
  assert.equal(goUnquote(String.raw`é\x41é`), "éAé");
});

test("goUnquote: malformed literals are refused", () => {
  const bad = [
    String.raw`\q`, "\\", String.raw`abc\ `, String.raw`\x4`, String.raw`\xZZ`, String.raw`\u12`, String.raw`\u12G4`,
    String.raw`\U0011ffff`, String.raw`\ud800`, String.raw`\udfff`, String.raw`\400`, String.raw`\12`, String.raw`\18x`,
    'a"b', "line\nbreak",
  ];
  for (const s of bad) assert.throws(() => goUnquote(s), ChainError, JSON.stringify(s));
});

test("qevalString: the string a view returned, escapes decoded", () => {
  assert.equal(qevalString('("hello" string)'), "hello");
  assert.equal(qevalString('("hello" string)\n'), "hello");
  assert.equal(qevalString(String.raw`("say \"hi\"" string)`), 'say "hi"');
  assert.equal(qevalString('("" string)'), "");
  // JSON from a view, with a DEL that strconv.Quote writes as \x7f: JSON.parse
  // of the quoted form would fail on the \x escape.
  const out = String.raw`("{\"name\":\"a\x7fb\",\"sym\":\"café\",\"n\":\"1\"}" string)`;
  assert.deepEqual(JSON.parse(qevalString(out)), { name: "a\x7fb", sym: "café", n: "1" });
});

test("qevalString: anything else is refused", () => {
  for (const s of ['(42 int)', '("abc" int)', '("abc" string) trailing', '("abc', '("a\\" string)', 'nil', '("x" string)("y" string)']) {
    assert.throws(() => qevalString(s), ChainError, s);
  }
});

test("b64text reads the node's bytes as UTF-8", () => {
  const b64 = Buffer.from('("café" string)', "utf8").toString("base64");
  assert.equal(b64text(b64), '("café" string)');
  assert.equal(qevalString(b64text(b64)), "café");
});

test("coinAmount: exact denomination, never a digit run inside another coin", () => {
  assert.equal(coinAmount("123ugnot", "ugnot"), 123n);
  assert.equal(coinAmount("5/gno.land/r/x:a1000000000ugnot,100ugnot", "ugnot"), 100n);
  assert.equal(coinAmount("5/gno.land/r/x:a1000000000ugnot", "ugnot"), 0n);
  assert.equal(coinAmount("12ugnotx,7foo", "ugnot"), 0n);
  assert.equal(coinAmount(" 7ugnot , 8/gno.land/r/y:tok", "ugnot"), 7n);
  assert.equal(coinAmount("8/gno.land/r/y:tok,7ugnot", "/gno.land/r/y:tok"), 8n);
  assert.equal(coinAmount("", "ugnot"), 0n);
  assert.equal(coinAmount("99999999999999999999999ugnot", "ugnot"), 99999999999999999999999n);
});

test("coinAmount: a malformed coins string is refused", () => {
  for (const s of ["ugnot", "12", "-5ugnot", "1.5ugnot", "5 ugnot extra", "5UGNOT"]) {
    assert.throws(() => coinAmount(s, "ugnot"), ChainError, s);
  }
});

// A fake RPC node answering abci_query with `data` (bytes) in ResponseBase.Data.
function fakeNode(answer) {
  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    const data = answer(String(url));
    return { json: async () => ({ result: { response: { ResponseBase: { Error: null, Log: "", Data: Buffer.from(data, "utf8").toString("base64") } } } }) };
  };
  return seen;
}

test("nativeBalance reads the GNOT coin, not digits from a realm coin's name", async () => {
  const saved = globalThis.fetch;
  try {
    fakeNode(() => JSON.stringify("5/gno.land/r/x:a1000000000ugnot,100ugnot"));
    assert.equal(await new Chain({ rpc: ["http://node"], realm: "gno.land/r/x" }).nativeBalance("g1x"), 100n);
    fakeNode(() => JSON.stringify(""));
    assert.equal(await new Chain({ rpc: ["http://node"], realm: "gno.land/r/x" }).nativeBalance("g1x"), 0n);
  } finally {
    globalThis.fetch = saved;
  }
});

test("json() decodes a view's UTF-8 and Go escapes end to end", async () => {
  const saved = globalThis.fetch;
  try {
    // A raw é (two UTF-8 bytes on the wire) and a DEL written as \x7f.
    const seen = fakeNode(() => String.raw`("[{\"symbol\":\"Tést\",\"note\":\"d\x7fel\"}]" string)`);
    const got = await new Chain({ rpc: ["http://node"], realm: "gno.land/r/x/deloan/markets" }).json("MarketsJSON()");
    assert.deepEqual(got, [{ symbol: "Tést", note: "d\x7fel" }]);
    assert.match(seen[0], /abci_query\?path=%22vm\/qeval%22&data=0x/);
  } finally {
    globalThis.fetch = saved;
  }
});

test("readPages follows the cursor through short and empty pages", async () => {
  const pages = { "": { items: [1], next: "a" }, a: { items: [], next: "b" }, b: { items: [], next: "c" }, c: { items: [2, 3], next: "", oracle: "ok" } };
  const asked = [];
  const r = await readPages(async (cur) => { asked.push(cur); return pages[cur]; });
  assert.deepEqual(asked, ["", "a", "b", "c"]);
  assert.deepEqual(r.items, [1, 2, 3]);
  assert.equal(r.next, "");
  assert.equal(r.pages, 4);
  assert.equal(r.oracle, "ok");
});

test("readPages stops at maxPages and says where to carry on", async () => {
  let n = 0;
  const r = await readPages(async () => ({ items: [n], next: `p${++n}` }), { maxPages: 3 });
  assert.equal(r.pages, 3);
  assert.deepEqual(r.items, [0, 1, 2]);
  assert.equal(r.next, "p3");
  const more = await readPages(async (cur) => ({ items: [cur], next: "" }), { after: r.next });
  assert.deepEqual(more.items, ["p3"]);
});

test("readPages refuses a node that hands back the same cursor", async () => {
  await assert.rejects(readPages(async (cur) => ({ items: [], next: cur || "a" })), ChainError);
});

// ---------- how a transaction ended ----------

const HEX = "eadd5e76aeb3a6c3c16c3731efc5bd112e01b9f405b1ee5e509843406e949e31";
const B64 = "6t1edq6zpsPBbDcx78W9ES4BufQFse5eUJhDQG6UnjE="; // the same hash, as an onyx node prints it
const soon = { patience: 10_000, every: 5 };  // an answer comes: room for a slow machine
const quick = { patience: 200, every: 5 };    // none comes: gives up

// Answers fetch from a list; the last answer repeats. An Error is thrown.
function answers(t, list) {
  const urls = [], real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = async (url) => {
    urls.push(url);
    const a = list[Math.min(urls.length, list.length) - 1];
    if (a instanceof Error) throw a;
    return { json: async () => a };
  };
  return urls;
}
const chain = () => new Chain({ rpc: ["https://rpc.example"], realm: "gno.land/r/x" });
const missing = { error: { code: -32603, message: "Internal error", data: "Could not find tx result for hash" } };
const inBlock = (height, base) => ({ result: { hash: B64, height: String(height), tx_result: { ResponseBase: base } } });
const status = (h) => ({ result: { sync_info: { latest_block_height: String(h) } } });

test("hashHex takes a hash as hex or base64 and nothing else", () => {
  assert.equal(hashHex(B64), HEX);
  assert.equal(hashHex(HEX.toUpperCase()), HEX);
  for (const bad of ["", null, undefined, "HASH", HEX + "00", "x&path=1", `${HEX.slice(0, 62)}/?`]) assert.equal(hashHex(bad), "");
});

test("txReason: the realm's reason, out of gas, or the first line", () => {
  assert.equal(txReason("msg:0,success:false,log:--= Error =--\nData: market: collateral cap reached\nMsg Traces:\n"), "market: collateral cap reached");
  assert.equal(txReason("gas used (60013865) exceeds tx's gas wanted (60000000) during operation: ReadPerByte; simulate"), "it ran out of gas (the limit was 60,000,000)");
  assert.equal(txReason("something else\nmore"), "something else");
  assert.equal(txReason(undefined), "transaction failed");
});

test("waitTx waits for the block that holds the transaction", async (t) => {
  const urls = answers(t, [missing, new Error("offline"), inBlock(1717268, { Error: null, Log: "" })]);
  assert.deepEqual(await chain().waitTx(B64, soon), { height: 1717268, failed: null });
  assert.equal(urls.length, 3);
  assert.equal(urls[0], `https://rpc.example/tx?hash=0x${HEX}`);
});

test("waitTx tells a failure inside the block", async (t) => {
  answers(t, [inBlock(7, { Error: { "@type": "/std.OutOfGasError" }, Log: "gas used (24000055) exceeds tx's gas wanted (24000000) during operation: CPUCycles" })]);
  const end = await chain().waitTx(HEX, soon);
  assert.ok(end.failed instanceof TxFailed);
  assert.match(end.failed.message, /failed and nothing was moved: it ran out of gas/);
});

test("waitTx gives up as unknown, and asks nothing without a usable hash", async (t) => {
  const urls = answers(t, [missing]);
  assert.equal(await chain().waitTx(B64, quick), null);
  const asked = urls.length;
  assert.ok(asked > 1);
  assert.equal(await chain().waitTx("", quick), null);
  assert.equal(urls.length, asked);
});

test("waitPast waits for the block after the transaction's", async (t) => {
  const urls = answers(t, [status(41), status(42), status(43)]);
  assert.equal(await chain().waitPast(42, soon), true);
  assert.equal(urls.length, 3);
  answers(t, [status(42)]);
  assert.equal(await chain().waitPast(42, quick), null); // a stalled chain does not hold the page
});
