#!/usr/bin/env bash
# Seed the rehearsal chain with a pool, both markets and demo positions.
#
#   REHEARSAL_DIR=<dir> ./seed.sh pool       # pool + liquidity + cardinality
#   (wait until the TWAP window of history exists, ~11 min)
#   REHEARSAL_DIR=<dir> ./seed.sh markets    # queue, wait 60 s, execute
#   REHEARSAL_DIR=<dir> ./seed.sh positions  # lenders and borrowers
#   REHEARSAL_DIR=<dir> ./seed.sh stress     # push GNS down so one borrower becomes liquidatable
#
# Uses the launch parameters from docs/RISK-SIMULATIONS.md except the TWAP
# window, which is the 600 s minimum so the preview warms up quickly.
set -e  # lib.sh is not written for nounset or pipefail
source "$(dirname "$0")/lib.sh"

WINDOW=600
MINLIQ=1   # liquidity floor; the rehearsal pool is tiny, mainnet uses the floor in docs/ORACLE.md
CARD=700   # >= WINDOW + 60, the realm's floor

case "${1:-}" in
pool)
  SEND=20000000000000ugnot call radmin gno.land/r/gnoland/wugnot Deposit
  for sp in $POOL_ADDR $POS_ADDR $ROUTER_ADDR; do
    call radmin gno.land/r/gnoland/wugnot Approve "$sp" 9000000000000000
    call radmin gno.land/r/gnoswap/gns Approve "$sp" 9000000000000000
  done
  call radmin gno.land/r/gnoswap/pool CreatePool "$WUGNOT" "$GNS" 3000 158784361180581018192678653503
  call radmin gno.land/r/gnoswap/position Mint "$WUGNOT" "$GNS" 3000 -887220 887220 3500000000000 14000000000000 0 0 9999999999 "$RADMIN" ""
  call radmin gno.land/r/gnoswap/pool IncreaseObservationCardinalityNext "$WUGNOT" "$GNS" 3000 $CARD
  # The new size takes effect on the next observation write: a small swap.
  call radmin gno.land/r/gnoswap/router ExactInSingleSwapRoute "$WUGNOT" "$GNS" 1000000 "$POOLP" 1 0 9999999999 ""
  echo "pool ready; markets can price it about $WINDOW s from now ($(date -u -d "+$((WINDOW + 30)) sec" +%T) UTC)"
  ;;
markets)
  RISK=(400000000000000000 550000000000000000 100000000000000000 500000000000000000 100000000000000000)
  RATE=(20000000000000000 50000000000000000 3000000000000000000 800000000000000000)
  # m1: lend GNS against GNOT; m2: lend GNOT against GNS (caps from the risk
  # report, then the minimum open debt per position: 10 GNS, 1 GNOT).
  # Execute takes the ids the Queue calls returned, never assumed ones.
  call radmin $MKT QueueCreateMarket "$GNS" "$WUGNOT" "$POOLP" $WINDOW 200 "$MINLIQ" "${RISK[@]}" 500000000000 225000000000 250000000000 10000000 "${RATE[@]}" "$RADMIN"
  A1=$(returned_id)
  call radmin $MKT QueueCreateMarket "$WUGNOT" "$GNS" "$POOLP" $WINDOW 200 "$MINLIQ" "${RISK[@]}" 100000000000 35000000000 600000000000 1000000 "${RATE[@]}" "$RADMIN"
  A2=$(returned_id)
  [ -n "$A1" ] && [ -n "$A2" ] || { echo "a QueueCreateMarket call returned no action id; see AdminJSON" >&2; exit 1; }
  sleep 65
  call radmin $MKT Execute "$A1"
  M1=$(returned_id)
  call radmin $MKT Execute "$A2"
  M2=$(returned_id)
  printf 'M1=%s\nM2=%s\n' "$M1" "$M2" > "$R/markets.ids"
  echo "actions $A1 and $A2 executed: markets $M1 and $M2 (recorded in $R/markets.ids)"
  ;;
positions)
  M1=$(sed -n 's/^M1=\([0-9][0-9]*\)$/\1/p' "$R/markets.ids" 2>/dev/null) || true
  M2=$(sed -n 's/^M2=\([0-9][0-9]*\)$/\1/p' "$R/markets.ids" 2>/dev/null) || true
  [ -n "$M1" ] && [ -n "$M2" ] || { echo "no market ids in $R/markets.ids: run markets first" >&2; exit 1; }
  SEND=200000000000ugnot call bob gno.land/r/gnoland/wugnot Deposit
  SEND=200000000000ugnot call alice gno.land/r/gnoland/wugnot Deposit
  call radmin gno.land/r/gnoswap/gns Transfer "$ALICE" 1000000000000
  call radmin gno.land/r/gnoswap/gns Transfer "$LIQ" 500000000000
  SEND=100000000000ugnot call liq gno.land/r/gnoland/wugnot Deposit
  for who in alice bob radmin liq; do
    call $who gno.land/r/gnoland/wugnot Approve "$MKT_ADDR" 9000000000000000
    call $who gno.land/r/gnoswap/gns Approve "$MKT_ADDR" 9000000000000000
  done
  call alice $MKT Supply $M1 400000000000        # 400k GNS to lend
  call alice $MKT Supply $M2 80000000000         # 80k GNOT to lend
  call bob $MKT SupplyCollateral $M1 100000000000 # 100k GNOT
  call bob $MKT Borrow $M1 120000000000           # 120k GNS, HF ~1.84
  call radmin $MKT SupplyCollateral $M2 200000000000 # 200k GNS (~49.8k GNOT)
  call radmin $MKT Borrow $M2 19000000000            # 19k GNOT, near the 40% limit
  ;;
stress)
  # Sell GNS into the pool: GNS falls against GNOT, market 2's GNS collateral
  # loses value. Liquidatable once the 600 s TWAP catches up.
  call radmin gno.land/r/gnoswap/router ExactInSingleSwapRoute "$GNS" "$WUGNOT" 4000000000000 "$GNS:$WUGNOT:3000" 1 0 9999999999 ""  # route runs input -> output
  echo "spot moved; the TWAP follows over $WINDOW s"
  ;;
*)
  echo "usage: $0 pool|markets|positions|stress" >&2; exit 2 ;;
esac
