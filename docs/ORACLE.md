# The Deloan oracle

How Deloan decides what collateral is worth, every check it runs, what each
check stops, and what it cannot stop. Code: `r/markets/oracle.gno` (the
contract), `ops/depthwatch.py` and `ops/cex.py` (the watcher on the server).
Tests: `r/markets/oracle_hardening_test.gno`, `ops/test_watch.py`, plus the
oracle cases in the other `r/markets` tests.

Last updated 26 October 2026.

## In one paragraph

Each market reads one GnoSwap pool on gno.land (today wugnot/GNS, fee tier
0.3%, the only wugnot/GNS pool there is). The price is the pool's 30 minute
time-weighted average (TWAP), never the live price. Before any action that
adds risk, the contract also checks that the live price agrees with the
average, that the pool is deep enough, and that GnoSwap is running normally.
If any check fails, the oracle fails closed: actions that need a price stop,
while repaying and adding collateral always work. A watcher on the server
reads the same pool every 15 minutes, compares GNOT with Kraken and KuCoin,
and alerts the team (and, once enabled, freezes markets by itself).

## Where the price comes from

- **Source:** `gno.land/r/gnoswap/pool`, the pool path set per market
  (`gno.land/r/gnoland/wugnot.wugnot:gno.land/r/gnoswap/gns.GNS:3000` for both
  launch markets).
- **Price:** `Observe(pool, [Window, 0])` gives the tick cumulatives now and
  `Window` seconds ago. Their difference divided by `Window` is the mean tick,
  and `1.0001^tick` is the price. The contract turns it around when the
  collateral is the pool's token1, and scales it to loan units per collateral
  unit times 1e36 (`p/tickprice`).
- **Live price:** `GetSlot0Tick` is read only to compare with the average. It
  is never used as a price.
- **No outside data on chain.** No price feed, no signer, no exchange price
  reaches the contract. The section "Why Kraken and KuCoin stay off chain"
  explains why.

## The checks, in the order the contract runs them

Every reading (`OracleConfig.read`) goes through these steps. A failure in
steps 1 to 7 makes the price **unavailable**: nothing that needs a price
works. Steps 8 and 9 only stop **new risk**.

| # | Check | Fails when | Why it matters |
|---|---|---|---|
| 1 | GnoSwap halt | `halt/v1` reports pools or router halted | A halted pool still answers with a frozen price that nobody can trade at, and liquidators could not sell collateral. |
| 2 | Pool exists | the pool path is gone | A GnoSwap migration must not make the contract read nothing, or panic. |
| 3 | Implementation pinned | GnoSwap swapped the pool implementation since the owner approved the oracle | The pool realm is an upgradeable proxy with a single admin key. New code is not trusted until the owner re-approves it through the 48 hour timelock, which gives users time to leave. |
| 4 | Pool unlocked | `slot0.unlocked` is false | While locked nobody can swap, yet the average keeps answering. Same reasoning as a halt. |
| 5 | Enough observations | the pool keeps fewer than `Window + 60` observations | With fewer slots than blocks in the window, one dust swap per block could push the oldest observation out and make the average unreadable, which would stop liquidations. One slot per second covers any block time. |
| 6 | Average readable | `Observe` errors or returns the wrong shape | No history means no price. |
| 7 | Price above zero | the price rounds to zero | A zero price is invalid, never "free collateral". |
| 8 | Spike brake | the live tick is more than `MaxDeviation` ticks from the average | When the market moves fast the average lags. Refusing new risk until they agree stops anyone borrowing against a stale, too-high collateral price. |
| 9 | Liquidity floor | the pool's liquidity, averaged over the window, is below `MinLiquidity` | The cost of moving the average scales with liquidity, and the caps were sized for today's depth. A drained pool would make the price cheap to push. |

About step 9: the average is the harmonic mean of in-range liquidity over the
same window as the price. It comes from the pool's own seconds-per-liquidity
accumulator: `Window * 2^128 / (accumulator now - accumulator then)`. Liquidity
added for a moment to pass the check barely counts: 1000 times the liquidity
for one second of a 30 minute window lifts the average by about 0.06%. If the
accumulator cannot be read, or no liquidity was in range at all, the pool
counts as too thin.

## What each action needs

| Action | Price needed | Spike brake | Liquidity floor | Frozen market | Paused market |
|---|---|---|---|---|---|
| Supply (lend) | no | no | no | blocked | blocked |
| Withdraw what you supplied | no | no | no | works | blocked |
| Add collateral | no | no | no | works for borrowers, blocked for new positions | works |
| Borrow | yes | yes | yes | blocked | blocked |
| Withdraw collateral | yes | yes | yes | works | blocked |
| Repay | no | no | no | works | works |
| Liquidate | yes (the average alone) | no | no | works | blocked, and for one hour after an unpause |

Liquidations deliberately skip the spike brake and the liquidity floor. A
volatile or thinning market is exactly when lenders need bad loans cleared,
and a live-price spike cannot be used to liquidate anyone because
liquidations price on the average alone.

## Settings per market

| Setting | Meaning | Allowed range | Launch value |
|---|---|---|---|
| `PoolPath` | the GnoSwap pool | must pair exactly the market's two tokens and exist | `wugnot:GNS:3000` |
| `Window` | averaging window, seconds | 600 to 43,200 | 1800 (30 min) |
| `MaxDeviation` | spike brake, ticks | 1 to 2000 (about 22%) | 200 (about 2%) |
| `MinLiquidity` | liquidity floor, raw pool liquidity | any whole number; `0` turns the floor off and every view says "0 (off)" | 1,600,000,000,000,000 (1.6e15) |

How the launch floor was chosen: the watcher's risk model says the borrow caps
are safe while the pool is at least `cap / safe cap` as deep as today. Market 1
is the tighter one (225k GNS set against 340k GNS safe), so the floor is
about two thirds of today's 2.42e15. The watcher prints this figure on every
run as `floor_suggest`; recompute it on launch day and use that.

**Who can change them:** only the owner, through `QueueSetOracle` and the
48 hour timelock (also reachable by a governance vote, `ProposeOracle`, which
queues the same action). A changed pool must pair the same two tokens. Every
approval re-pins the GnoSwap implementation (check 3). Market creation takes
the same settings (`QueueCreateMarket`, `ProposeListing`).

## The guardian and the owner

- **Freeze** (guardian or owner, instant): no new supply, borrowing or new
  collateral positions. Exits, repaying, topping up a loan and liquidations
  keep working. Only the owner can unfreeze.
- **Pause** (guardian or owner, instant): also stops withdrawals and
  liquidations. Repaying and adding collateral stay open. After an unpause,
  liquidations wait one hour so borrowers can act first.
- **RevokeGuardian** (owner, instant): makes the owner the guardian again. A
  stolen guardian key can only freeze or pause, never take funds or loosen a
  setting.

## The watcher (off chain)

`deloan-watch.timer` runs `ops/depthwatch.py` every 15 minutes as a sandboxed
systemd service on the Deloan server. It needs no keys to read and sends
alerts by Telegram and email (`ops/notify.py`). It answers:

1. **Depth against the caps.** It rebuilds the pool tick by tick and works
   out the borrowed amount at which a worst-case manipulation of the average
   starts to pay. Half of that is the safe cap. Two low readings in a row
   raise an alert (and an automatic freeze of that market, see below).
2. **GnoSwap halted** (contract check 1, seen from outside).
3. **Observations** below 1860 once launched (contract check 5).
4. **The chain is unreadable** for three runs in a row (about 45 minutes).
   Single timeouts from the public node are normal and not reported.
5. **Pool implementation changed** (contract check 3).
6. **Pool locked** for two runs in a row (contract check 4).
7. **Liquidity below the floor**, using the same 30 minute average as the
   contract (check 9), so the team learns why borrowing stopped.
8. **A newer GnoSwap halt realm** (`halt/v2`, `halt/v3`). The contract can only
   read `halt/v1`: gno imports are fixed when code is deployed, so it cannot
   follow a new version on its own. If GnoSwap moves its halt switch, a halt
   there would go unseen on chain. The watcher freezes the markets and asks
   for the oracle check to be redeployed against the new realm.
9. **Kraken and KuCoin** (`ops/cex.py`, public tickers, no account):
   - the two exchanges disagree on GNOT by more than 5%: alert only;
   - GNOT moved 20% or more on the exchanges within about an hour: alert and
     automatic freeze, because the 30 minute average lags a move that fast;
   - GNOT moved 10% or more on the exchanges while the pool price stayed
     within 2%: alert only. Either GNS moved with GNOT (fine) or nobody is
     arbitraging the pool (not fine); a person has to look.

   One exchange being down is not a problem. KuCoin quotes in USDT, taken as
   1 USD.

Alerts go out when the set of problems changes, as a reminder every 24 hours
while one lasts, and once when everything is back to normal. Every reading is
kept in `/var/lib/deloan-watch/depth.jsonl`.

### Automatic freeze

When a problem in this list first appears, the watcher calls `Freeze` with
the guardian key:

| Problem | Markets frozen |
|---|---|
| A newer GnoSwap halt realm exists | all |
| GNOT moved 20%+ on the exchanges within an hour | all |
| Pool too shallow for market 1's cap (two readings) | market 1 |
| Pool too shallow for market 2's cap (two readings) | market 2 |

It freezes once per problem, so an owner's unfreeze sticks. Freeze is the
only thing it can do: it never pauses, because pausing would stop
liquidations.

**Status: built and tested, not switched on.** It needs a mainnet deployment,
`LAUNCHED=1`, a dedicated guardian key on the server (set on chain by the
owner with `QueueSetGuardian`), and `GUARDIAN_KEY`, `MARKETS_PKG` and
`GNOKEY_HOME` in the service. The guardian key is never the deployer or owner
key.

## Why Kraken and KuCoin stay off chain

GNOT trades on Kraken and KuCoin. GNS trades only on GnoSwap. The markets need
the GNOT/GNS ratio, and no exchange quotes it, so an exchange price cannot
confirm or correct the pool price: a gap between "GNOT in dollars" and "GNOT
in GNS" may just be GNS moving. Bringing exchange prices on chain would also
need signers posting them, a new trust point that could pause the markets by
lying. The watcher gets the useful part (spotting market stress) without
giving anyone that power. If GNS lists on an exchange, an on-chain cross-check
becomes worth building.

## Attacks and defences

| Attack | Defence |
|---|---|
| One large swap to move the price, then borrow or liquidate in the same block | Prices are 30 minute averages; borrowing also needs live and average within about 2%. |
| Holding the pool price off for 30 minutes to borrow against inflated collateral | Costs millions of GNOT at today's depth (3.5M GNOT moves the price 7.4%); caps are set at half the break-even borrow; the liquidity floor stops borrowing if the pool thins; the watcher freezes if depth falls below the caps. |
| Holding the price down for 30 minutes to liquidate healthy borrowers | Same cost; the liquidation penalty is capped at 15% by hard limits; the close factor limits each liquidation to half the debt. |
| Draining the pool, then manipulating cheaply | The liquidity floor stops new borrows; the watcher alerts and freezes on depth. |
| Adding liquidity for a moment to pass the floor | The floor uses the 30 minute average liquidity, not the current figure. |
| Dust swaps every block to make the average unreadable | Check 5: one observation slot per second of the window. |
| GnoSwap halts, locks or upgrades the pool | Checks 1, 3 and 4: the price becomes unavailable; the owner must re-approve new code through the timelock. |
| GnoSwap moves its halt switch to a new realm | The watcher detects it and freezes; the oracle check is then redeployed. |
| The pool path disappears in a migration | Check 2; the owner can point the market at the new pool (same two tokens) through the timelock. |
| A stolen guardian key | It can only freeze or pause; the owner revokes it at once. |
| A hostile owner or vote changing oracle settings | Every change waits 48 hours in public; window, spike brake and other limits have hard bounds in code. |

## Known limits

No oracle built on one market is free of risk. Deloan's limits, stated
plainly:

1. **One venue for GNS.** Every GNS price comes from one GnoSwap pool, because
   no other exists. The defences make manipulation expensive and the caps
   small enough that it does not pay; they cannot make it impossible.
2. **GnoSwap's admin keys.** GnoSwap can upgrade its contracts. The contract
   stops on a pool upgrade, but it cannot see inside GnoSwap's other code.
3. **The halt switch is read at a fixed path.** A new halt realm is seen only
   by the watcher.
4. **The watcher is one server reading one public node.** If it is down, the
   contract's own checks still run; only alerts and automatic freezes stop.
5. **Liquidations continue on a thin pool**, by design, to protect lenders.
   A manipulation aimed at liquidations is bounded by cost, the caps and the
   15% penalty limit, not by the floor.
6. **In-range liquidity is a proxy for depth.** The floor is a coarse
   on-chain tripwire; the watcher's tick-by-tick depth model is the precise
   check.
7. **Settings can be changed** by the owner or a vote, after 48 hours in
   public, including turning the floor off.

## Launch checklist (oracle)

1. Grow the pool's observation cardinality to at least 1860, one full window
   before creating the markets (`IncreaseObservationCardinalityNext`,
   permissionless).
2. Recompute the liquidity floor from the watcher's `floor_suggest` and use it
   in `QueueCreateMarket`; set the same number as `MIN_LIQUIDITY` in the
   watcher.
3. Set `LAUNCHED=1`, the real caps and the deployed `MARKETS_PKG` in the
   watcher.
4. Decide on the automatic freeze; if yes, create the guardian key, queue it
   on chain, and configure the watcher.
5. Confirm the Oracle page shows "Price feed live" and the floor for both
   markets.

## Where to see it

- **On chain:** `MarketJSON(id)` has an `oracle` object: `pool`, `window`,
  `maxDeviation`, `minLiquidity`, `status` (`ok`, `moving`, `thin` or
  `unavailable`), `reason` when unavailable, and `price`, `twapTick`,
  `spotTick`, `liquidity` when readable. The realm's market page shows the
  same rows.
- **App:** the Oracle page shows each feed's average and live price, the gap
  against the spike brake, the pool liquidity against the floor, and why a
  feed is paused.

## History

- 2026-09-29: first version with the TWAP, spike brake, halt check,
  implementation pin, observation floor and pool migration (after internal
  review and the third audit pass).
- 2026-10-05: hard limits on settings; one hour liquidation grace after an
  unpause.
- 2026-10-26: locked-pool check; liquidity floor on the 30 minute average
  liquidity; watcher checks for the floor, newer halt realms, Kraken and
  KuCoin; automatic freeze built (not switched on); this document.
