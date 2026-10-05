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
        return base.Data ? atob(base.Data) : "";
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
    const out = await this.abci("vm/qeval", `${this.net.realm}.${expr}`);
    const m = out.match(/^\("([\s\S]*)" string\)/);
    if (!m) throw new ChainError("unexpected result", out);
    return JSON.parse(`"${m[1]}"`); // gno quotes strings compatibly with JSON for our ASCII output
  }

  async json(expr) {
    return JSON.parse(await this.evalString(expr));
  }

  // Same as json(), for an expression on another realm.
  async jsonAt(realm, expr) {
    const out = await this.abci("vm/qeval", `${realm}.${expr}`);
    const m = out.match(/^\("([\s\S]*)" string\)/);
    if (!m) throw new ChainError("unexpected result", out);
    return JSON.parse(JSON.parse(`"${m[1]}"`));
  }

  // qeval of an expression returning an integer, on any realm.
  async intAt(realm, expr) {
    const out = await this.abci("vm/qeval", `${realm}.${expr}`);
    const m = out.match(/^\((-?\d+) u?int(?:64)?\)/);
    if (!m) throw new ChainError("unexpected result", out);
    return BigInt(m[1]);
  }

  async nativeBalance(addr) {
    const out = await this.abci(`bank/balances/${addr}`, "");
    const m = out.match(/(\d+)ugnot/);
    return m ? BigInt(m[1]) : 0n;
  }

  async height() {
    const r = await fetch(`${this.rpc}/status`, { cache: "no-store" });
    return Number((await r.json()).result.sync_info.latest_block_height);
  }
}

export class ChainError extends Error {
  constructor(msg, detail) {
    super(msg);
    this.detail = detail;
  }
}
