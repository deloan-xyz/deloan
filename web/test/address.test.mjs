// node --test web/test/address.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { bech32, pkgAddress } from "../js/address.js";

// Printed by scripts/pkgaddr.py. The wugnot one is also the address gno.land
// shows for that realm.
const KNOWN = {
  "gno.land/r/gnoland/wugnot": "g15vj5q08amlvyd0nx6zjgcvwq2d0gt9fcchrvum",
  "gno.land/r/g1cgvw7a8kvf32gncc87d5cf9289c3g052jmtf58/deloan/markets": "g1j3xqnq9fd7d7nx0lmhj23ex0vem3g4zv5cywjj",
  "gno.land/r/g1vfkv284vqp2pcvu4yvsws4rp3px35p3rfn2g29/deloan/markets": "g1s8zuyx3n70hw5c0m29ernmh7mrfgvkwww8zme9",
  "gno.land/r/deloan/markets": "g1k6ccuvs68nfrjsnxj65yx3r38j8flq2d6xv2y7",
};

test("realm addresses match scripts/pkgaddr.py", async () => {
  for (const [path, addr] of Object.entries(KNOWN)) assert.equal(await pkgAddress(path), addr, path);
});

test("bech32 matches the reference vector for empty data", () => {
  assert.equal(bech32("a", new Uint8Array()), "a12uel5l");
});

test("pkgaddr.py agrees on other paths", async (t) => {
  const paths = ["gno.land/r/a", "gno.land/r/demo/x_1/y2", "gno.land/p/deloan/market", `gno.land/r/${"z".repeat(120)}`];
  let out;
  try {
    const script = fileURLToPath(new URL("../../scripts/pkgaddr.py", import.meta.url));
    out = execFileSync("python3", [script, ...paths], { encoding: "utf8", timeout: 10000 });
  } catch {
    t.skip("python3 is not available");
    return;
  }
  const want = Object.fromEntries(out.trim().split("\n").map((l) => l.split(" ").reverse()));
  for (const p of paths) assert.equal(await pkgAddress(p), want[p], p);
});

test("without Web Crypto (a page not served over HTTPS) it refuses plainly", async () => {
  const saved = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  Object.defineProperty(globalThis, "crypto", { value: undefined, configurable: true, writable: true });
  try {
    await assert.rejects(pkgAddress("gno.land/r/a"), /without HTTPS/);
  } finally {
    Object.defineProperty(globalThis, "crypto", saved);
  }
});
