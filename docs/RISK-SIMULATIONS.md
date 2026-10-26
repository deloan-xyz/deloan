# Phase 0 risk simulations

Run 2026-09-29 against the live gnoland-1 wugnot/GNS pool (height 416204).
Code in `sim/`; reproduce with `python3 sim/scenarios.py all`. Raw grid in
`sim/results/crash.md` (1,920 scenarios).

## Recommendation

| Setting | Market 1: borrow GNS, GNOT collateral | Market 2: borrow GNOT, GNS collateral |
|---|---|---|
| MaxLTV / LLTV / bonus | 40% / 55% / 10% | 40% / 55% / 10% |
| Close factor / reserve | 50% / 10% | 50% / 10% |
| TWAP window / deviation gate | 1800 s / 200 ticks | 1800 s / 200 ticks |
| Borrow cap | 225,000 GNS | 35,000 GNOT |
| Supply cap | 500,000 GNS | 100,000 GNOT |
| Collateral cap | 250,000 GNOT | 600,000 GNS |
| Rate curve | 2% base, +5% to an 80% kink, then +300% | same |

Verified as a set (params, caps and curve together, TWAP 1800 s), loss as %
of debt:

| Crash | instant | 10 min | 1 h | 6 h |
|---|---|---|---|---|
| -10%, -25%, -50% (both markets) | 0.00 | 0.00 | 0.00 | 0.00 |
| -75%, market 1 | 30.4 | 30.4 | 30.4 | 0.00 |
| -75%, market 2 | 29.3 | 28.5 | 28.4 | 0.00 |

The worst case (a 75% crash inside an hour at a full borrow cap) is about
68k GNS in market 1. That tail is the risk being accepted at launch; the caps
are what keep it that size.

Launch checklist items that come from the results:

1. Grow the wugnot/GNS pool's observation cardinality to at least 1860 (one
   per second of the 30 min window plus 60; the realm refuses to price a pool
   with fewer) at least one window before creating the markets.
2. Watch pool depth. The safe caps scale linearly with it. If the GNOT needed
   to move the price 7.4% falls below about 600k (half of today's 1.2M), freeze
   and lower caps.
3. Raise caps only by timelocked steps, and only after the depth and
   utilization evidence the spec's phase gates ask for.
4. Set each market's pool liquidity floor (MinLiquidity) to the liquidity at
   which the safe cap equals the set cap: today about 1.6e15, two thirds of
   the pool's 2.42e15 (the watcher prints it as floor_suggest). Below it the
   markets stop new borrows on their own (docs/ORACLE.md).

## Method and validation

- **Pool**: `sim/v3pool.py` models concentrated liquidity tick by tick from
  the mainnet snapshot (155 initialized ticks; the active liquidity
  reconstructs exactly). It reproduces a real GnoSwap swap from the local
  rehearsal to the unit, including GnoSwap's 15 bps router fee on output.
- **Engine**: `sim/engine.py` is an integer port of `p/market`. It matches
  four golden cases produced by the Gno engine exactly (a year of fees
  and fees, close-factor liquidation, bad-debt write-off, full liquidation
  after fees).
- **Crash**: an outside seller drives the pool price along a path (instant,
  10 min, 1 h, 6 h). Every 60 s a rational liquidator checks each position at
  the oracle price (the realm's exact TWAP rule) and liquidates only if
  selling the seized collateral back into the same pool (pool fee + router
  fee) returns at least what it repaid plus 0.5%. It takes the largest
  profitable size, and its sales move the pool and so the TWAP (the cascade).
  Nobody arbitrages the price back.
- **Borrower book**: the collateral cap is full; a quarter of borrowers sit at
  100% of MaxLTV, then 90%, 75% and 50%. This is deliberately more leveraged
  than a real book.
- **Loss**: debt written off by the engine plus debt left uncovered by its
  collateral at spot at the end, as % of the debt before the crash. Suppliers
  lose that times utilization.

## Results

### Crashes (worst case over crash speed; collateral cap 500k GNOT / 2M GNS)

| Params | TWAP | -25% | -50% | -75% | -75% over 6 h |
|---|---|---|---|---|---|
| A 50/65/8 | 600 s | 0.00 | 2.35 | 54.3 | 0.00 |
| A 50/65/8 | 1800 s | 0.00 | 0.96 | 53.1 | 9.43 |
| A 50/65/8 | 3600 s | 0.00 | 0.61 | 51.9 | 51.9 |
| **B 40/55/10** | 600 s | 0.00 | 0.00 | 43.3 | 0.00 |
| **B 40/55/10** | **1800 s** | **0.00** | **0.00** | **42.5** | **0.00** |
| B 40/55/10 | 3600 s | 0.00 | 0.00 | 41.6 | 41.6 |
| C 60/75/7 | 1800 s | 0.00 | 9.14 | 60.1 | 16.6 |
| D 33/50/10 | 1800 s | 0.00 | 0.00 | 30.4 | 0.00 |

Market 1 shown; market 2 is within about a point in every cell (full grid in
`sim/results/crash.md`).

What this says:

- **Up to a 50% crash, B loses nothing at any speed.** A loses up to 2%, C up to 11%.
- **A fast 75% crash is lossy under any usable parameters.** At a 40% LTV a
  75% fall leaves collateral worth 60% of the debt at best, so even perfect
  instant liquidation loses. The caps bound this tail: at the recommended
  caps it is about 30% of the debt (see the verified set above).
- **Longer TWAP windows are worse in a sustained crash.** Liquidation pays
  only while the TWAP is within about the bonus of spot; a 1 h window lags a
  6 h crash by more than that, so liquidations stall and debt goes bad. 1800 s
  is the longest window that stays clean with B.
- **Bigger collateral caps lose more** in the tail, because liquidators' own
  sales push the only pool further (market 1 at -75%: 41% at 100k GNOT, 58% at
  2M).

### Oracle manipulation

The cheapest attack on a chain with no arbitrageurs: push the pool against
borrowers for one TWAP window, liquidate them at the bonus, and unwind. The
round trip costs only fees. Borrowers are taken at exactly MaxLTV.

| Market | Params | Liquidated | Move needed | Round-trip cost | Pays above borrowed |
|---|---|---|---|---|---|
| m1 | B 40/55/10 | 50% | 27.3% | 136,978 GNS | 2,739,552 GNS |
| m1 | B 40/55/10 | 100% | 31.0% | 159,834 GNS | 1,598,338 GNS |
| m2 | B 40/55/10 | 50% | 27.3% | 20,019 GNOT | 400,386 GNOT |
| m2 | B 40/55/10 | 100% | 31.0% | 23,123 GNOT | 231,228 GNOT |

The risk parameters barely move these thresholds; pool depth and fees set
them. **Caps are the defence.** An attacker who owns most of the in-range
liquidity earns the pool fee back and pays only the router fee, which cuts
the thresholds about threefold (m1 about 530k GNS, m2 about 77k GNOT). The
recommended borrow caps sit below half of that worst case. Watched on mainnet
from 2026-09-29 to 2026-10-04 (484 readings), half the worst case ranged
244k to 270k GNS for market 1 and 38.5k to 50k GNOT for market 2, so market 1's
cap was lowered from 250k to 225k GNS to sit clear of normal liquidity moves.

Longer TWAP windows do not raise this cost while nobody arbitrages; they only
help once arbitrageurs exist.

### Pool depth (LPs leaving)

Manipulation thresholds scale linearly with liquidity:

| Pool depth | m1 pays above | m2 pays above |
|---|---|---|
| 100% | 1,689,542 GNS | 247,500 GNOT |
| 50% | 844,771 GNS | 123,750 GNOT |
| 25% | 422,385 GNS | 61,875 GNOT |
| 10% | 168,954 GNS | 24,750 GNOT |

(Params A, full-liquidation push.) Caps must follow live depth.

### Utilization spike

At 100% utilization suppliers cannot withdraw until borrowers repay. The draft
curve charges only 21% APR there, which is weak pressure to repay.

| Curve | 50% | 80% | 90% | 95% | 100% |
|---|---|---|---|---|---|
| draft 2 / 5 / 75 @ 80% | 4.5% | 6.0% | 13.5% | 17.2% | 21.0% |
| **recommended 2 / 5 / 300 @ 80%** | 4.5% | 6.0% | 36.0% | 51.0% | 66.0% |

### Oracle outage and GnoSwap halts

While the TWAP is unavailable nothing can be liquidated, so an outage during
which the price moves behaves like the instant-crash column of the same size.
The simulations found one real gap here, now fixed in the realm (1797a59):
GnoSwap's halt blocks swaps but not price reads, so a halted pool would have
served a frozen but valid-looking price. The oracle now reports unavailable
while GnoSwap has halted its pools or router.

## Limits of the model

- One pool is the whole market. Real liquidators may sell elsewhere later,
  which would only help.
- No arbitrage and no borrower self-rescue (repaying or adding collateral),
  both conservative.
- GNS emissions and any correlation between GNS and GNOT are not modelled;
  the pair's own price path is the stress.
- 60 s steps against about 5 s blocks; fees are negligible over these horizons.
- The market 2 figures mirror market 1 on the same pool; the GNS side of the
  pool is thinner, which the simulation includes.
