// Read-only chain access over a node's HTTP RPC. No keys, no signing.

export class Chain {
  constructor(net) {
    this.net = net;
    this.rpcIndex = 0;
  }

  get rpc() {
    return this.net.rpc[this.rpcIndex];
  }

  async abci(path, data) {
    const hex = [...new TextEncoder().encode(data)].map((b) => b.toString(16).padStart(2, "0")).join("");
    let lastErr;
    for (let i = 0; i < this.net.rpc.length; i++) {
      const url = `${this.rpc}/abci_query?path=%22${path}%22&data=0x${hex}`;
      try {
        const r = await fetch(url, { cache: "no-store" });
        const j = await r.json();
        const base = j.result.response.ResponseBase;
        if (base.Error) {
          const log = base.Log || "";
          const m = log.match(/Data: ([^\n]+)/) || log.match(/--= Error =--\n?(.*)/);
          throw new ChainError(m ? m[1] : "query failed", log);
        }
        return base.Data ? b64text(base.Data) : "";
      } catch (e) {
        if (e instanceof ChainError) throw e;
        lastErr = e;
        this.rpcIndex = (this.rpcIndex + 1) % this.net.rpc.length; // fail over
      }
    }
    throw lastErr || new Error("no RPC reachable");
  }

  // qeval of a realm expression that returns a string; returns the string.
  async evalString(expr) {
    return qevalString(await this.abci("vm/qeval", `${this.net.realm}.${expr}`));
  }

  async json(expr) {
    return JSON.parse(await this.evalString(expr));
  }

  // Same as json(), for an expression on another realm.
  async jsonAt(realm, expr) {
    return JSON.parse(qevalString(await this.abci("vm/qeval", `${realm}.${expr}`)));
  }

  // qeval of an expression returning an integer, on any realm.
  async intAt(realm, expr) {
    const out = await this.abci("vm/qeval", `${realm}.${expr}`);
    const m = out.match(/^\((-?\d+) u?int(?:64)?\)/);
    if (!m) throw new ChainError("unexpected result", out);
    return BigInt(m[1]);
  }

  async nativeBalance(addr) {
    // The node answers with the account's coins as a JSON string: "12ugnot,...".
    let coins = (await this.abci(`bank/balances/${addr}`, "")).trim();
    if (coins.startsWith('"')) coins = JSON.parse(coins);
    return coinAmount(coins, "ugnot");
  }

  async height() {
    const r = await fetch(`${this.rpc}/status`, { cache: "no-store", signal: AbortSignal.timeout(TX_TIMEOUT) });
    return Number((await r.json()).result.sync_info.latest_block_height);
  }

  // How a transaction ended: { height, failed } once a block holds it
  // (failed is null when it executed, else a TxFailed), null while none does or the node cannot say.
  async txResult(hash) {
    const hex = hashHex(hash);
    if (!hex) return null;
    const r = await fetch(`${this.rpc}/tx?hash=0x${hex}`, { cache: "no-store", signal: AbortSignal.timeout(TX_TIMEOUT) });
    const t = (await r.json()).result, height = Number(t?.height), base = t?.tx_result?.ResponseBase;
    if (!base || !Number.isSafeInteger(height) || height <= 0) return null;
    return { height, failed: base.Error ? new TxFailed(base.Log) : null };
  }

  // Asks for that until a block holds the transaction, or `patience`
  // milliseconds have passed (then null).
  async waitTx(hash, { patience = 60_000, every = 1500 } = {}) {
    if (!hashHex(hash)) return null;
    return until(() => this.txResult(hash), patience, every);
  }

  // Waits until the state after block `height` can be read. A node answers
  // from the last block it finished, which is one behind while it works on the
  // next, so this waits for the block after it. Gives up quietly.
  async waitPast(height, { patience = 15_000, every = 1000 } = {}) {
    return until(async () => (await this.height()) > height, patience, every);
  }
}

const TX_TIMEOUT = 10_000; // for one of the requests above, in milliseconds

// Runs `ask` until it answers something, at most `patience` milliseconds; a
// failed request counts as no answer.
async function until(ask, patience, every) {
  const end = Date.now() + patience;
  for (;;) {
    try {
      const got = await ask();
      if (got) return got;
    } catch { /* asked again */ }
    if (Date.now() + every > end) return null;
    await new Promise((next) => setTimeout(next, every));
  }
}

// A transaction hash as hex, from hex or from base64 (wallets answer with
// either); "" for anything else, so no other text reaches the node's URL.
export function hashHex(hash) {
  const s = String(hash ?? "");
  if (/^[0-9a-fA-F]{64}$/.test(s)) return s.toLowerCase();
  if (!/^[A-Za-z0-9+/]{43}=$/.test(s)) return "";
  return Array.from(atob(s), (c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
}

// A transaction the chain refused or that failed in its block. Either way none
// of its calls took effect.
export class TxFailed extends Error {
  constructor(log) {
    super(`The transaction failed and nothing was moved: ${txReason(log)}`);
  }
}

// Why it failed, in one line, from the chain's log.
export function txReason(log) {
  const s = String(log || "");
  const gas = /gas used \((\d+)\) exceeds tx's gas wanted \((\d+)\)/.exec(s);
  if (gas) return `it ran out of gas (the limit was ${Number(gas[2]).toLocaleString("en-US")})`;
  const m = /Data: ([^\n]+)/.exec(s);
  return (m ? m[1] : s.split("\n")[0]).trim().slice(0, 300) || "transaction failed";
}

export class ChainError extends Error {
  constructor(msg, detail) {
    super(msg);
    this.detail = detail;
  }
}

// A node's base64 answer as text. The bytes are UTF-8; atob alone would
// leave every byte of a multi-byte character as a separate character.
export function b64text(b64) {
  const bin = atob(b64);
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

// vm/qeval prints a returned string as ("<Go-quoted string>" string). Returns
// the string itself; anything else is not what a string-returning view gives.
export function qevalString(out) {
  if (!out.startsWith('("')) throw new ChainError("unexpected result", out);
  let i = 2;
  for (; i < out.length && out[i] !== '"'; i++) if (out[i] === "\\") i++;
  if (i >= out.length || out.slice(i).trimEnd() !== '" string)') throw new ChainError("unexpected result", out);
  return goUnquote(out.slice(2, i));
}

const SIMPLE_ESCAPES = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, "\\": 92, '"': 34, "'": 39 };

// The inside of a Go double-quoted string literal, unquoted the way Go's
// strconv.Unquote does it. \x and octal escapes are bytes, so the result is
// assembled as bytes and read as UTF-8 at the end (a DEL arrives as \x7f,
// which JSON.parse alone rejects). Throws ChainError on a malformed literal.
export function goUnquote(s) {
  const enc = new TextEncoder();
  const parts = [];
  let run = 0; // start of the current run of plain characters
  const bad = (why) => new ChainError(`malformed quoted string: ${why}`, s);
  const hex = (from, n) => {
    const h = s.slice(from, from + n);
    if (h.length !== n || !/^[0-9a-fA-F]+$/.test(h)) throw bad("bad hex escape");
    return parseInt(h, 16);
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '"' || c === "\n") throw bad("unescaped quote or newline");
    if (c !== "\\") continue;
    if (i > run) parts.push(enc.encode(s.slice(run, i)));
    const e = s[i + 1];
    let len = 2; // length of the escape, backslash included
    if (e !== undefined && Object.hasOwn(SIMPLE_ESCAPES, e)) {
      parts.push([SIMPLE_ESCAPES[e]]);
    } else if (e === "x") {
      parts.push([hex(i + 2, 2)]);
      len = 4;
    } else if (e === "u" || e === "U") {
      const n = e === "u" ? 4 : 8;
      const cp = hex(i + 2, n);
      if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) throw bad("not a Unicode code point");
      parts.push(enc.encode(String.fromCodePoint(cp)));
      len = 2 + n;
    } else if (e >= "0" && e <= "7") {
      const o = s.slice(i + 1, i + 4);
      if (!/^[0-7]{3}$/.test(o) || parseInt(o, 8) > 255) throw bad("bad octal escape");
      parts.push([parseInt(o, 8)]);
      len = 4;
    } else {
      throw bad(e === undefined ? "trailing backslash" : `unknown escape \\${e}`);
    }
    i += len - 1;
    run = i + 1;
  }
  if (run < s.length) parts.push(enc.encode(s.slice(run)));
  const bytes = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    bytes.set(p, at);
    at += p.length;
  }
  return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
}

// The amount of one denomination in a coins string ("12ugnot,5/gno.land/r/x:abc"),
// as a BigInt. Each coin is digits then a denomination, and the denomination
// must match exactly: digits followed by "ugnot" inside another coin's
// denomination are not a GNOT balance.
export function coinAmount(coins, denom) {
  for (const part of coins.split(",")) {
    const s = part.trim();
    if (!s) continue;
    const m = /^(\d+)\s*([a-z/][a-z0-9_.:/-]{2,})$/.exec(s);
    if (!m) throw new ChainError("unexpected balance", coins);
    if (m[2] === denom) return BigInt(m[1]);
  }
  return 0n;
}

// Reads a paged view to the end: fetchPage(cursor) returns { items, next, ... }
// and next is "" after the last page. A page may hold fewer items than asked
// for, even none, and still carry a cursor, so only the cursor ends the loop.
// Stops after maxPages; the result's next is then where to carry on.
export async function readPages(fetchPage, { after = "", maxPages = 25 } = {}) {
  const items = [];
  let cursor = after, page, pages = 0;
  do {
    page = await fetchPage(cursor);
    items.push(...page.items);
    pages++;
    if (page.next && page.next === cursor) throw new ChainError("the node returned the same page again");
    cursor = page.next || "";
  } while (cursor && pages < maxPages);
  return { ...page, items, next: cursor, pages };
}
