// PREVIEW-ONLY test shim standing in for the Adena wallet, so the site can be
// driven headless. Loaded by app.js only on the preview network with
// ?mock=<address>. Transactions go to scripts/rehearsal/devsigner.py, which
// signs with the rehearsal chain's throwaway keys. Never shipped.
const address = new URLSearchParams(location.search).get("mock");
const ok = (data) => ({ code: 0, status: "success", data });
window.adena = {
  AddEstablish: async () => ok({}),
  GetAccount: async () => ok({ address, chainId: "dev" }),
  AddNetwork: async () => ok({}),
  SwitchNetwork: async () => ok({}),
  On() {},
  DoContract: async (req) => {
    const r = await fetch("/devsign", { method: "POST", body: JSON.stringify({ address, messages: req.messages }) });
    return r.json();
  },
};
