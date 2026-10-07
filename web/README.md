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
    js/app.js      pages: Dashboard, Markets, Market, Oracle, Liquidations, Governance, Season
    dev/           PREVIEW-ONLY wallet shim for headless tests; never deploy

Networks: mainnet, onyx (testnet), and two local rehearsal networks
(`preview`, `preview-onyx`) for a private chain seeded by
scripts/rehearsal/seed.sh and scripts/testnet/setup-markets.sh. The default
is DEFAULT_NETWORK in js/config.js ("preview" in this tree; a production
build sets "mainnet"); ?net=<name> overrides it for testing. Never serve dev/
publicly.
