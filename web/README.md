# Deloan web

A static site: HTML, CSS and ES modules, no build step and no backend. It
reads the chain directly over a node's HTTP RPC (`MarketsJSON`,
`PositionJSON`, `WalletJSON`, `LiquidatableJSON`, `AdminJSON` on the realm)
and sends transactions through the Adena wallet, one transaction per user
action (`js/plan.js`: wrap GNOT only as needed, approve only the exact
shortfall, call the market, unwrap GNOT on the way out).

    js/config.js   networks (mainnet realm under the deployer's namespace; preview)
    js/chain.js    read-only RPC with failover
    js/wallet.js   Adena: connect, network switch, DoContract
    js/plan.js     action -> calls (unit-tested: node --test web/test/)
    js/app.js      pages: Markets, Market, Liquidations, Governance
    dev/           PREVIEW-ONLY wallet shim for headless tests; never deploy

Preview: served privately, backed by the private
rehearsal chain (deloan-preview-chain.service, seeded by
scripts/rehearsal/seed.sh). The network is DEFAULT_NETWORK in js/config.js
("preview" in this tree; the production build sets "mainnet"), overridable with
?net=mainnet|preview. Temporary public preview: a Cloudflare quick tunnel
(deloan-tunnel.service, random example URL, stops after 5 days) to
a localhost-only nginx site that serves no test shim and rewrites the node's
moniker so nothing identifies the host.
