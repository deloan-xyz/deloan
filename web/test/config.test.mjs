// node --test web/test/config.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { DEV } from "../js/build.js";
import { networksFor, offeredNetworks, defaultNetwork, pickNetwork, isPlaceholder, explorerUrl } from "../js/config.js";

const read = (p) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
const published = networksFor(false);

test("this tree is a development copy", () => {
  assert.equal(DEV, true);
});

test("a published copy opens onyx and offers only the published networks", () => {
  assert.deepEqual(Object.keys(published).sort(), ["mainnet", "onyx"]);
  assert.equal(defaultNetwork(false), "onyx");
  assert.equal(pickNetwork("", false).key, "onyx");
  // The rehearsal networks and their wallet shim do not exist there.
  assert.equal(pickNetwork("?net=preview", false).key, "onyx");
  assert.equal(pickNetwork("?net=preview-onyx&mock=1", false).key, "onyx");
});

// Mainnet is known (its RPC node stays in the CSP) but not deployed yet: no
// copy offers it, and asking for it by name gets a page that says so.
test("an undeployed network is never offered; asked for by name, it comes back marked", () => {
  assert.equal(published.mainnet.deployed, false);
  assert.deepEqual(Object.keys(offeredNetworks(false)), ["onyx"]);
  assert.deepEqual(Object.keys(offeredNetworks(true)).sort(), ["onyx", "preview", "preview-onyx"]);
  for (const dev of [false, true]) {
    const n = pickNetwork("?net=mainnet", dev);
    assert.equal(n.key, "mainnet");
    assert.equal(n.deployed, false);
    // The default is always one the copy offers.
    assert.equal(pickNetwork("", dev).deployed, true);
    assert.ok(Object.hasOwn(offeredNetworks(dev), defaultNetwork(dev)));
  }
  assert.equal(pickNetwork("?net=onyx", false).deployed, true);
});

// setup-markets.sh executes tgns-gnot, gnot-tgns, tusd-gnot, gnot-tusd in
// that order and the realm numbers markets from 1 as they are executed.
test("onyx pins market ids 1 to 4 to the pairs setup-markets.sh creates, in its order", () => {
  const pair = (n) => Object.fromEntries(Object.entries(n.markets).map(([id, m]) => [id, `${m.loan.symbol}/${m.collateral.symbol}`]));
  assert.deepEqual(pair(published.onyx), { 1: "TGNS/GNOT", 2: "GNOT/TGNS", 3: "TUSD/GNOT", 4: "GNOT/TUSD" });
  assert.equal(networksFor(true)["preview-onyx"].markets, published.onyx.markets);
  assert.match(read("scripts/testnet/setup-markets.sh"), /^MARKETS="tgns-gnot gnot-tgns tusd-gnot gnot-tusd"/m);
  for (const [k, n] of Object.entries(networksFor(true))) {
    if (!n.markets) continue;
    const keys = new Set(n.tokens.map((t) => t.key));
    for (const [id, m] of Object.entries(n.markets)) {
      assert.ok(/^[1-9]\d*$/.test(id), `${k} ${id}`);
      assert.ok(keys.has(m.loan.key) && keys.has(m.collateral.key) && m.loan.key !== m.collateral.key, `${k} ${id}`);
    }
  }
  assert.equal(published.mainnet.markets, undefined);
});

test("a network with governance pins its NFT realm and the token voters lock", () => {
  for (const [k, n] of Object.entries(networksFor(true))) {
    if (!n.gov) continue;
    assert.ok(n.founders, k);
    const t = n.govToken;
    assert.ok(t && t.key === `${t.realm}.${t.symbol}` && Number.isInteger(t.decimals), k);
    assert.ok(!t.wrapsNative, k);
  }
});

test("a development copy opens the preview chain and offers the rest too", () => {
  assert.equal(defaultNetwork(true), "preview");
  assert.equal(pickNetwork("", true).key, "preview");
  assert.equal(pickNetwork("?net=preview-onyx", true).key, "preview-onyx");
  assert.equal(pickNetwork("?net=onyx", true).key, "onyx");
});

test("?net= picks a network, never an inherited property", () => {
  for (const q of ["__proto__", "constructor", "toString", "hasOwnProperty", "", "ONYX"]) {
    assert.equal(pickNetwork(`?net=${q}`, false).key, "onyx", q);
    assert.equal(pickNetwork(`?net=${q}`, true).key, "preview", q);
  }
});

test("the placeholder namespace is matched exactly", () => {
  for (const p of ["gno.land/r/deloan", "gno.land/r/deloan/markets", "gno.land/p/deloan/market"]) assert.ok(isPlaceholder(p), p);
  for (const p of ["gno.land/r/deloanx/markets", "gno.land/r/deloan_v2", "gno.land/r/g1cgvw7a8kvf32gncc87d5cf9289c3g052jmtf58/deloan/markets",
    "gno.land/r/gnoland/wugnot", "gno.land/r/x/deloan"]) assert.ok(!isPlaceholder(p), p);
});

test("published networks use deployed realms and pinned tokens", () => {
  for (const [k, n] of Object.entries(published)) {
    assert.ok(!isPlaceholder(n.realm), k);
    assert.ok(n.tokens.length > 0, k);
    for (const t of n.tokens) {
      assert.equal(t.key, `${t.realm}.${t.key.split(".").pop()}`, t.key);
      assert.ok(Number.isInteger(t.decimals) && t.decimals >= 0, t.key);
      assert.ok(!isPlaceholder(t.realm), t.key);
    }
    assert.equal(new Set(n.tokens.map((t) => t.key)).size, n.tokens.length, k);
  }
  assert.deepEqual(published.onyx.tokens.map((t) => [t.symbol, t.decimals]), [["GNOT", 6], ["TGNS", 6], ["TUSD", 6]]);
  assert.equal(published.onyx.chainId, "onyx-1");
});

test("explorer links point at the network's realm pages", () => {
  const onyx = published.onyx;
  assert.equal(explorerUrl(onyx, onyx.realm), "https://onyx.testnets.gno.land/r/g1cgvw7a8kvf32gncc87d5cf9289c3g052jmtf58/deloan/markets");
  assert.equal(explorerUrl(published.mainnet, "gno.land/r/gnoland/wugnot"), "https://gno.land/r/gnoland/wugnot");
  assert.equal(explorerUrl(networksFor(true).preview, "gno.land/r/deloan/markets"), "");
  assert.equal(explorerUrl(onyx, "https://elsewhere.example/r/x"), "");
});

// The onyx build leaves governance out (--no-gov), so its TDLN faucet and
// governance pages are off; TDLN (100 a draw) returns with governance.
test("testnet faucets: TGNS 500, TUSD 10, no TDLN without governance, and a page for GNOT", () => {
  const f = published.onyx.faucets;
  assert.deepEqual(f.tokens.map((t) => [t.symbol, t.amount, t.decimals, t.func]),
    [["TGNS", 500_000_000n, 6, "Faucet"], ["TUSD", 10_000_000n, 6, "Faucet"]]);
  assert.equal(published.onyx.gov, undefined);
  assert.equal(published.onyx.founders, undefined);
  assert.equal(f.cooldown, "24 hours");
  assert.equal(f.dailyDraws, 100);
  assert.equal(f.gnot, "https://faucet.gno.land");
  assert.equal(published.mainnet.faucets, undefined);
});

// The app's Content-Security-Policy in the nginx config (the app.deloan.xyz
// server), as { directive: [values] }.
function appPolicy() {
  const m = read("site/deploy/nginx-deloan.xyz.conf").match(/server_name app\.deloan\.xyz;[^}]*?add_header Content-Security-Policy "([^"]+)" always;/);
  assert.ok(m, "no policy in the app.deloan.xyz server");
  return Object.fromEntries(m[1].split(";").map((d) => d.trim().split(/\s+/)).filter((d) => d[0]).map(([k, ...v]) => [k, v]));
}

test("the app's CSP connects to exactly the published RPC origins", () => {
  const p = appPolicy();
  const origins = [...new Set(Object.values(published).flatMap((n) => n.rpc.map((u) => new URL(u).origin)))].sort();
  assert.deepEqual([...p["connect-src"]].sort(), origins);
  for (const d of ["script-src", "style-src", "font-src"]) assert.deepEqual(p[d], ["'self'"], d);
  assert.deepEqual(p["object-src"], ["'none'"]);
  assert.deepEqual(p["frame-ancestors"], ["'none'"]);
});

test("no published network needs another origin", () => {
  for (const [k, n] of Object.entries(published)) {
    assert.ok(n.rpc.every((u) => u.startsWith("https://")), k);
    assert.ok(!n.usd || n.usd.kind === "token", `${k}: dollar values from an outside service`);
  }
});

test("the app sets no inline styles and runs no inline script (its CSP refuses both)", () => {
  const files = ["web/index.html", ...readdirSync(new URL("../js/", import.meta.url)).filter((f) => f.endsWith(".js")).map((f) => `web/js/${f}`)];
  for (const f of files) {
    const src = read(f);
    assert.doesNotMatch(src, /\sstyle\s*=\s*["'$]|setAttribute\(\s*["']style|\.style\.cssText|<style/i, f);
  }
  assert.doesNotMatch(read("web/index.html"), /<script(?![^>]*\ssrc=)/i);
});

test("publish.sh ships index.html, css and js with a published build.js, never the wallet shim", () => {
  const sh = read("site/deploy/publish.sh");
  const cps = sh.split("\n").filter((l) => /^\s*cp\s/.test(l));
  assert.ok(cps.includes('cp -r "$REPO/web/index.html" "$REPO/web/css" "$REPO/web/js" "$APP/"'));
  assert.ok(cps.every((l) => !/web\/dev|"\$REPO\/web"\s/.test(l)), "a cp line copies web/dev or all of web/");
  assert.match(sh, /'export const DEV = false;' > "\$APP\/js\/build\.js"/);
  assert.match(sh, /if \[ -e "\$APP\/dev" \]/);
  assert.match(sh, /^swap \/srv\/deloan\/app "\$APP"$/m);
  // The only way to the shim is through DEV.
  assert.match(read("web/js/app.js"), /if \(DEV && net\.chainId === "dev" && [^\n]*\) await import\("\.\.\/dev\/mock-adena\.js"\);/);
});
