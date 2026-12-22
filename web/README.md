# Deloan web

A static site: HTML, CSS and ES modules, no build step and no backend. It
reads the chain directly over a node's HTTP RPC (`MarketsJSON`,
`PositionJSON`, `WalletJSON`, `LiquidatableJSON`, `AdminJSON` on the realm)
and sends transactions through the Adena wallet, one transaction per user
action (`js/plan.js`: wrap GNOT only as needed, approve only the exact
shortfall, call the market, unwrap GNOT on the way out).

    js/build.js    which copy this is: DEV = true here; publish.sh writes DEV = false
    js/config.js   networks, and the tokens each one may use (pinned)
    js/address.js  a realm's address from its path (the spender users approve)
    js/trust.js    checks every node answer against the pinned values and shapes
    js/chain.js    read-only RPC with failover; Go string unquoting, coins, paging
    js/wallet.js   Adena: connect, reconnect, account and network checks, DoContract
    js/plan.js     action -> calls, and the limits and checks behind each amount field
    js/app.js      pages: Dashboard, Markets, Market, Oracle, Liquidations, Governance, Season
    dev/           wallet shim for headless tests: development copies only
    test/          node --test web/test/*.test.mjs

What the app trusts a node with: figures, never what a signature means. Each
network pins its markets realm and each token's realm and decimals
(js/config.js), and the address users approve is derived from the realm path
in the browser. Where the market ids are known (onyx), the network also pins
which pair each id lends. A market whose tokens disagree with the pinned ones,
or whose id is not pinned to that pair, is shown as "Not verified" and cannot
be used, and nothing can be signed while the node's AdminJSON reports a
different market contract address. Governance is held to the same rule: the
token voters lock is pinned and the address they approve is derived from the
gov realm's path, and a node that reports others turns governance actions
off. A queued change or a proposal the node sends malformed is shown as
unreadable, never rendered. When a read fails, the page says the figures may
be out of date and keeps every action off until a fresh read succeeds.

A transaction counts as done only when a block has executed it. The app asks
the wallet to wait for the block; a wallet that answers earlier, or loses its
connection, is followed up by looking the transaction's hash up on the node.
A failure inside the block is shown with the chain's reason, and an unknown
end is called unknown. In the same way a loan the chain gives no health factor
for, because the price feed is down, is shown as "Unknown", never as safe.

After an unpause, lenders' withdrawals wait with liquidations, as long as the
pause lasted and at most one hour (the markets realm refuses both until
then); the Withdraw tab and the Liquidations page say when they reopen, timed
by the chain's clock.

Networks. The published copy (`site/deploy/publish.sh` copies index.html,
css/ and js/ to /srv/deloan/app, served at https://app.deloan.xyz, and writes
a build.js with DEV = false) offers onyx, the default. Until the onyx realm
is deployed the node answers that it has no such package, and the app says
Deloan is not open there yet; it checks every 20 seconds and opens by
itself. Mainnet is known (its RPC node stays in the
Content-Security-Policy) but not deployed yet, so no copy offers it:
`?net=mainnet` shows a page saying so and reads nothing from the chain. This
tree is the development copy: it also offers the two private rehearsal
networks (`preview`, the default here, and `preview-onyx`, for a chain seeded
by scripts/rehearsal/seed.sh and scripts/testnet/setup-markets.sh) and loads
the wallet shim with `?mock=1` on them. ?net=<name> picks another network the
copy offers.

Serving. The app's Content-Security-Policy (the app.deloan.xyz server in
site/deploy/nginx-deloan.xyz.conf) allows scripts, styles and fonts from the
app's own host only, no inline styles, and connections to the published
networks' RPC nodes only; web/test checks the two stay in step. Widths that
follow a figure are set as a CSS variable from `data-pct` (app.js
`setPcts`). nginx serves the app with Cache-Control: no-cache, so a new
version reaches browsers on their next load.
