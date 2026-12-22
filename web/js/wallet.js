// Adena wallet (gno.land's browser wallet). Nothing here holds keys: every
// transaction is built in the page and signed inside Adena after the user
// approves it there.
import { TxFailed } from "./chain.js";

// The wallet stopped waiting without saying how the transaction ended: it may
// be in a block or still get into one. hash is "" when the wallet gave none.
export class UnclearError extends Error {
  constructor(hash = "") {
    super("The wallet lost contact with the node, so it is not known yet whether this transaction went through.");
    this.hash = hash;
  }
}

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
  // Returns { hash, height }. height is the block that executed it, or 0 when
  // the wallet only handed it to the node: that is not a success yet, since a
  // transaction the node accepts can still fail in its block. Throws
  // TxFailed with the chain's reason, or UnclearError when nobody knows.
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
      // Asks the wallet to wait for the block and to report how the
      // transaction ended there. A wallet that does not know the flag answers
      // as soon as the node has it, without a height.
      commit: true,
    });
    const d = r.data || {}, hash = d.hash || "";
    // A failure the chain itself explained is final, wherever the wallet put it.
    const log = d.log || d.deliverTx?.log || d.checkTx?.log
      || [d.deliver_tx, d.check_tx].map((x) => x?.ResponseBase).find((x) => x?.Error)?.Log;
    if (r.status === "success") {
      if ([d.deliver_tx, d.check_tx].some((x) => x?.ResponseBase?.Error)) throw new TxFailed(log);
      const height = Number(d.height);
      return { hash, height: Number.isSafeInteger(height) && height > 0 ? height : 0 };
    }
    if (log) throw new TxFailed(log);
    // Sent, but the wallet has no answer from the chain: a timeout, or a
    // failure that names the transaction and not the reason.
    if (r.type === "NETWORK_TIMEOUT" || hash) throw new UnclearError(hash);
    throw new Error(r.message || "The wallet did not send the transaction.");
  }
}
