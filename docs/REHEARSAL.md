# Local-chain rehearsal

Run on a private chain built from the mainnet gno tree, with the real GnoSwap
code mirrored from gnoland-1 (35 packages). Reproduce with
`scripts/rehearsal/setup.sh`. The only changes from mainnet are GnoSwap's
hard-coded admin and premint addresses (pointed at a throwaway key) and the
Deloan timelock (60 s instead of 48 h).

## First run: 2026-09-29

Setup: a wugnot/GNS 0.3% pool at the mainnet tick (13905, about 4.02 GNS per
GNOT) with full-range liquidity of about 3.49M GNOT and 7M GNS. Observation
cardinality raised to 200. Market 1 lends GNS against GNOT, market 2 lends GNOT
against GNS. MaxLTV 50%, LLTV 65%, bonus 8%, close factor 50%, 600 s TWAP,
200-tick deviation gate.

| Step | Expected | Observed |
|---|---|---|
| Execute a market before its delay | refused | refused ("still inside its timelock") |
| Borrow on a pool younger than the TWAP window | refused | refused ("oracle unavailable") until the pool had 600 s of history |
| TWAP once readable | tick 13905 | (8440335 - 97335) / 600 = 13905 |
| Borrow 1.9M GNS on 1M GNOT | allowed, HF = 4.0165 x 0.65 / 1.9 = 1.374 | HF 1.3741 |
| Borrow above available liquidity | refused | refused |
| Sell 900k GNOT into the pool | spot about -37% | tick 13905 to 9323 |
| New borrow right after the crash | refused by the deviation gate | refused ("spot price too far from TWAP") |
| Liquidation right after the crash | not yet: the TWAP lags | not liquidatable; HF drifted 1.37, then 1.27 |
| Bot liquidation once the TWAP crosses about 2.92 GNS/GNOT | half the debt repaid | 02:35:36: repaid 950,002 GNS (close factor), seized 351,524 GNOT, i.e. 2.919 GNS/GNOT with the bonus |
| Books versus tokens held | exact | realm GNS 1,050,002.218883 = supplied - borrowed; realm wugnot = Bob's collateral |
| Bob after the partial liquidation | healthy | HF 1.28 |

## Gas (mainnet-tree VM)

| Transaction | Gas |
|---|---|
| Deploy r/markets | 76.8M |
| Deploy p/market | 39.8M |
| QueueCreateMarket / Execute | 30.6M / 30.3M |
| Supply | 21.7M |
| SupplyCollateral | 18.7M |
| Borrow | 58.9M |

## Findings fixed from this run

- wugnot registers 0 decimals (it is ugnot 1:1), so Render showed GNOT in ugnot. Now shown as GNOT with 6 decimals.
- Per-account views computed debt as of the last transaction. They now preview interest up to the current block.
- The admin page showed raw unix times and rounded delays under 1 h to "0 h". Now UTC dates and readable durations.

## Operational facts learned

- A new pool, or a newly grown observation buffer, cannot serve a TWAP until it has a full window of history. Plan market launches at least one window after the cardinality increase.
- `IncreaseObservationCardinalityNext` is permissionless on mainnet. The wugnot/GNS pool is at cardinality 1 today and must be grown before launch.
- gnokey must be built from the same gno tree as the chain. A mismatch fails with a misleading "signature verification failed".

## Note for the next run

Since ff7a42c the oracle requires at least one observation per second of the
window, so grow the rehearsal pool to at least the market's window (600 for a
600 s window, 1800 for 1800 s), not 200 as in the first run.
