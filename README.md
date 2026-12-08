# Deloan

Money markets for gno.land: isolated lending markets, priced from on-chain
pools, with every rule on chain for anyone to read.

Live on the onyx testnet (`onyx-1`).

| | |
| --- | --- |
| App | https://app.deloan.xyz |
| Site and mailing list | https://deloan.xyz |
| Markets realm on onyx | [`gno.land/r/g1cgvw7a8kvf32gncc87d5cf9289c3g052jmtf58/deloan/markets`](https://onyx.testnets.gno.land/r/g1cgvw7a8kvf32gncc87d5cf9289c3g052jmtf58/deloan/markets) |
| X | [@deloan_](https://x.com/deloan_) |

## What it does

Lenders supply a token to a market and earn the fees borrowers pay.
Borrowers post collateral and borrow against it; the fee rate follows how
much of the market is lent out (a kinked utilization model), and the
protocol keeps a reserve share of the fees. A loan that falls below its
liquidation threshold can be liquidated by anyone, for a bonus, so no
single operator is relied on to keep the markets healthy.

- **Isolated markets.** Each market is one loan token against one
  collateral token. A problem in one market cannot spread to another, so a
  position carries only the risk its owner chose.
- **Prices from gno.land's own pools.** Each market reads a GnoSwap pool's
  time-weighted average price (TWAP), so one trade cannot liquidate anyone.
  New borrowing also needs the spot price close to the average (a spike
  brake) and enough liquidity in the pool (a floor). When the price cannot
  be trusted, new risk pauses; repaying, supplying and adding collateral
  never do.
- **Rules in public.** Every owner action (new market, parameters, oracle
  settings, fee recipient, roles, delay) waits in a public timelock before
  it applies. The guardian acts at once but can only make things safer:
  pause, freeze, or cancel a queued change. Neither role can move user
  funds.

## Try it on onyx

1. Install the [Adena](https://adena.app) wallet and open
   https://app.deloan.xyz. The app offers to add the onyx network to Adena.
2. Get test GNOT from the gno.land faucet (https://faucet.gno.land, Onyx).
3. Draw test tokens in the app: 500 TGNS (stands in for GNS) or 10 TUSD (a
   test dollar), once a day per address.
4. Pick a market, supply, add collateral, borrow and repay. The app shows
   your loan's health and what you owe.
5. Liquidations lists the loans that can be liquidated; anyone can do it.
6. Oracle shows each market's average price, the live pool price and the
   pool's liquidity. Governance shows every queued change and when it can
   apply.

The four onyx markets:

| Id | Borrow | Against collateral |
| --- | --- | --- |
| 1 | TGNS | GNOT |
| 2 | GNOT | TGNS |
| 3 | TUSD | GNOT |
| 4 | GNOT | TUSD |

GnoSwap's GNOT pool on onyx is too thin to price a market, so the testnet
build deploys stand-ins with GnoSwap's interface: `testnet/pool` (read by
the oracle exactly as it reads a GnoSwap pool), `testnet/halt`, and the
test tokens. Mainnet uses GnoSwap itself.

## Testnet season

Four weeks of testnet use with three announced price storms (crashes of the
stand-in pool, about six hours each, in weeks two to four). The season
realm enforces 72 hours' notice before each storm. Four badges:

| Badge | For |
| --- | --- |
| Explorer | lending, borrowing and repaying in every market |
| Storm Survivor | holding a loan through an announced crash |
| Liquidator | keeping the markets healthy |
| Bug Hunter | finding something we missed |

Badges are decided by a public script (`scripts/season/verify.py`) from
on-chain events, which anyone can re-run; the realm records each result and
its reason. Badges need a registered gno.land username (free in the app) and
cannot be transferred. They turn into free mints of the Founding Member NFT
on mainnet (1, 2 or 3 badges give that many mints; all four give five). The
NFT carries rights only, a governance vote and early access to new markets.
It is not a share of any revenue.

## Testnet and mainnet

| | onyx testnet | mainnet (planned) |
| --- | --- | --- |
| Markets | TGNS and TUSD against GNOT, both ways | GNOT and GNS, both ways |
| Price source | stand-in pool (GnoSwap interface) | GnoSwap wugnot/GNS pool |
| Price average (TWAP window) | 10 min | 30 min |
| Timelock on owner actions | 10 min | 48 h (never below 24 h) |
| Governance | not deployed | built (`r/gov`, `r/founders`), launches later |

Mainnet values everything in GNOT: there is no stablecoin with a GnoSwap
pool on gnoland-1 yet.

## Safety

- Reviewed five times, each pass with written findings and fixes:
  [docs/audit/](docs/audit/), [docs/REVIEW-2026-09-29.md](docs/REVIEW-2026-09-29.md),
  [docs/AUDIT-BRIEF.md](docs/AUDIT-BRIEF.md).
- Risk simulations against a pool model that matches GnoSwap to the unit:
  [docs/RISK-SIMULATIONS.md](docs/RISK-SIMULATIONS.md). At the launch
  settings, no simulated crash of up to 50% leaves the markets with a loss.
- The oracle, its attacks and its known limits:
  [docs/ORACLE.md](docs/ORACLE.md).
- Off chain: a liquidation bot (`bot/liqbot.py`) and a pool watcher
  (`ops/depthwatch.py`) that alerts when a pool gets too shallow for the
  borrow caps or GnoSwap halts. Liquidation does not depend on either: it is
  open to anyone.

## Layout

| Path | What |
| --- | --- |
| `p/wmath` | 256-bit fixed-point maths, share conversions, fee compounding |
| `p/feerate` | kinked utilization fee rate model |
| `p/market` | the accounting engine of one isolated market (pure, no tokens) |
| `p/tickprice` | GnoSwap tick to price (Uniswap V3 TickMath, matches GnoSwap bit for bit) |
| `r/markets` | the realm: token movement, TWAP oracle, guardian and timelock, Render |
| `r/founders`, `r/gov` | Founding Member NFT and governance (NFT 30%, token 70%), built, launch later |
| `testnet/` | testnet stand-ins (pool, halt, TGNS, TUSD, TDLN) and the season realm |
| `test/stubs` | test only: GnoSwap pool and token stand-ins, never deployed |
| `web/` | the app: static ES modules, no build step, Adena wallet |
| `site/` | deloan.xyz: pages, signup service, nginx config, publish script |
| `sim/` | Python risk simulations |
| `bot/`, `ops/` | liquidation bot, pool watcher and its alerts |
| `scripts/` | tests, release build, deploy, testnet setup, season tools |
| `docs/` | oracle, simulations, reviews, LP collateral design |

The pure packages are written to be imported by other realms too:
`p/wmath` (256-bit WAD maths), `p/feerate` and `p/tickprice`.

## Using a market

Approve the markets realm on the token you move (the token realm's
`Approve`), then call `Supply`, `SupplyCollateral`, `Borrow`, `Repay`,
`Withdraw` or `WithdrawCollateral`. `Liquidate` is open to anyone. `Render`
shows the markets, a position (`:position/<id>/<addr>`) and the timelock
queue (`:admin`); on onyx, open the realm link above in gnoweb.

## Oracle policy

Price = the pool's TWAP. New risk (borrowing, withdrawing collateral with a
loan open) also needs spot within MaxDeviation ticks of the TWAP, and the
pool's liquidity, averaged over the same window, at or above the market's
floor (MinLiquidity). Liquidation uses the TWAP alone. If the TWAP cannot
be read, borrowing, withdrawing collateral with a loan open and liquidation
all stop; supplying, withdrawing, repaying, adding collateral and
withdrawing collateral with no loan continue. The same happens while
GnoSwap has halted or locked the pool, or swapped its code: a halted or
locked pool still answers reads, but with a frozen price nobody can trade
at. Full description, attacks and known limits: [docs/ORACLE.md](docs/ORACLE.md).

## Test

    DELOAN_GNOROOT=<gno checkout on the mainnet line> ./scripts/check.sh   # VERBOSE=1 for per-test output
    node --test web/test/*.test.mjs
    for d in bot ops scripts scripts/season scripts/testnet sim; do (cd $d && python3 -m unittest discover -p 'test_*.py'); done

`check.sh` lints and tests every package against the mainnet gno toolchain;
an older tree lacks packages mainnet has, so a green run there proves
nothing.

## Build and deploy

Source uses the placeholder namespace `gno.land/{p,r}/deloan`;
`scripts/build_release.py` rewrites it to the deployer's namespace
(`gno.land/{p,r}/<deployer>/deloan`) from a clean commit, and
`scripts/deploy_tree.py` deploys the tree one package at a time
(`--dry-run` first; a re-run resumes). The testnet build:

    scripts/build_release.py --network onyx --no-gov --deployer <address> --commit <sha> --out DIR
    scripts/deploy_tree.py --remote https://rpc.onyx.testnets.gno.land --chainid onyx-1 --home <keys> --key <name> DIR
    scripts/testnet/setup-markets.sh pool    # then: queue, and execute once the timelock has passed

## Operations

`ops/depthwatch.py` runs every 15 min (`deloan-watch.timer`, installed by
`ops/install-watch.sh`) and alerts on Telegram and email when the pool gets
too shallow for the borrow caps, when GnoSwap halts, when the node cannot be
read, and (after launch, `LAUNCHED=1`) when the pool keeps too few TWAP
observations. Credentials live in `/etc/deloan/notify.env` (root, 600),
never in the repository.

## License

GPL-3.0-or-later: the GNU General Public License, version 3 or any later
version (full text in `LICENSE`). `p/tickprice` ports Uniswap V3's TickMath
library, which Uniswap publishes under GPL-2.0-or-later. The Outfit font in
`site/public/fonts` keeps its own license, the SIL Open Font License
(`site/public/fonts/OFL.txt`).
