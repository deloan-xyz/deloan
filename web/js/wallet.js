// Adena wallet (gno.land's browser wallet). Nothing here holds keys: every
// transaction is built in the page and signed inside Adena after the user
// approves it there.

export class Wallet {
  constructor(net, onChange) {
    this.net = net;
    this.address = null;
    this.chainId = null;
    this.onChange = onChange;
  }

  get adena() {
    return window.adena;
  }

  get installed() {
    return !!this.adena;
  }

  get wrongNetwork() {
    return this.address && this.chainId !== this.net.chainId;
  }

  async connect() {
    if (!this.installed) throw new Error("Adena wallet not found. Install it from adena.app, then reload.");
    const r = await this.adena.AddEstablish("Deloan");
    if (r.status !== "success" && r.type !== "ALREADY_CONNECTED") throw new Error(r.message || "connection refused");
    this.listen();
    await this.refresh();
  }

  // Reconnects without a prompt when this site was approved before.
  async resume() {
    if (!this.installed) return;
    const r = await this.adena.GetAccount();
    if (r?.status !== "success") return;
    this.listen();
    await this.refresh();
  }

  // Follows account and network switches made in Adena. Registered once,
  // however the page connected.
  listen() {
    if (this.listening) return;
    this.listening = true;
    this.adena.On?.("changedAccount", () => this.refresh());
    this.adena.On?.("changedNetwork", () => this.refresh());
  }

  async refresh() {
    this.set(await this.adena.GetAccount());
    this.onChange?.();
  }

  set(r) {
    const ok = r?.status === "success";
    this.address = ok ? r.data.address : null;
    this.chainId = ok ? r.data.chainId : null;
  }

  // Right before signing: the wallet must still be on the account and the
  // network the page was built for. If not, the page catches up and the
  // action stops with the reason.
  async verify() {
    const before = this.address;
    const r = await this.adena.GetAccount();
    const a = r?.status === "success" ? r.data : null;
    if (a && a.address === before && a.chainId === this.net.chainId) return;
    this.set(r);
    this.onChange?.();
    if (!a) throw new Error("Your wallet is locked or not connected. Connect it, then try again.");
    if (a.address !== before) throw new Error("Your wallet switched accounts. The page now shows that account: check it, then try again.");
    throw new Error(`Your wallet is on ${a.chainId}; this site uses ${this.net.chainId}. Switch networks, then try again.`);
  }

  async switchNetwork() {
    if (this.net.adenaNetwork) {
      await this.adena.AddNetwork({
        chainId: this.net.chainId,
        chainName: this.net.name,
        rpcUrl: new URL(this.net.rpc[0], location.href).href.replace(/\/$/, ""),
      });
    }
    const r = await this.adena.SwitchNetwork(this.net.chainId);
    if (r.status !== "success") throw new Error(r.message || "network switch refused");
    await this.refresh();
  }

  // Send one transaction made of several realm calls. calls: [{pkg, func, args, send, gas}]
  async send(calls, memo = "Deloan") {
    const gasWanted = calls.reduce((s, c) => s + (c.gas || 50_000_000), 0) * 3 / 2;
    const gasFee = Math.ceil((gasWanted / 1000) * Number(this.net.gasPrice)) + 1;
    const r = await this.adena.DoContract({
      messages: calls.map((c) => ({
        type: "/vm.m_call",
        value: {
          caller: this.address,
          send: c.send || "",
          pkg_path: c.pkg,
          func: c.func,
          args: c.args.map(String),
        },
      })),
      gasFee,
      gasWanted: Math.ceil(gasWanted),
      memo,
    });
    if (r.status !== "success") {
      const detail = r.data?.deliverTx?.log || r.data?.checkTx?.log || r.message || "transaction failed";
      const m = String(detail).match(/Data: ([^\n]+)/);
      throw new Error(m ? m[1] : detail);
    }
    return r.data?.hash;
  }
}
