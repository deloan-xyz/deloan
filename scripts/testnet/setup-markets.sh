#!/usr/bin/env bash
# Create the stand-in pools and the four markets on a testnet build.
#
#   RPC=https://rpc.onyx.testnets.gno.land:443 CHAINID=onyx-1 KEYHOME=<dir> KEY=<name> \
#     ./setup-markets.sh pool      # stand-in pools (GNOT/GNS at today's price, GNOT/TUSD)
#   ... ./setup-markets.sh queue   # queue the markets (testnet timelock: 10 min)
#   ... ./setup-markets.sh execute # after the delay
#
# Handing the markets to governance (a separate guardian first, so the
# emergency brake never lapses; governance refuses to take over without one):
#   GUARDIAN=g1... ./setup-markets.sh handover-queue   # queues guardian + owner change
#   ACTIONS="5 6"  ./setup-markets.sh handover         # after the delay; gov accepts
# Founding NFTs (lines "address,mints", e.g. the season's AllowlistCSV):
#   ALLOWLIST=file ./setup-markets.sh allowlist ; ./setup-markets.sh seal
#
# The pool pairs TGNS (the testnet stand-in for GNS) with wugnot. TGNS's
# path sorts before wugnot's, so it is token0 and the tick is GNOT per TGNS:
# -13905 is 1 GNOT = 4.0165 TGNS, mainnet's price on 2026-09-29.
#
# TUSD (a test dollar) also sorts before wugnot, so the tick is GNOT per TUSD:
# 26594 is 1 GNOT = 0.07 TUSD, GNOT's USD price on CoinGecko on 2026-10-06.
# Markets 3 and 4 preview dollar lending; no stablecoin exists on gno.land
# mainnet yet, and on testnet TUSD is the site's dollar.
set -e
: "${RPC:?}" "${CHAINID:?}" "${KEYHOME:?}" "${KEY:?}"
GK=${DELOAN_GNOKEY:-gnokey}
NS=$($GK list -home "$KEYHOME" | sed -n "s/^[0-9]*\. $KEY (local) - addr: \(g1[a-z0-9]*\).*/\1/p")
[ -n "$NS" ] || { echo "no key $KEY in $KEYHOME" >&2; exit 1; }
BASE=gno.land/r/$NS/deloan
MKT=$BASE/markets
TGNS=$BASE/testnet/tgns.TGNS
WUGNOT=gno.land/r/gnoland/wugnot.wugnot
POOLP="$TGNS:$WUGNOT:3000"
TUSD=$BASE/testnet/tusd.TUSD
POOLU="$TUSD:$WUGNOT:3000"
WINDOW=600
MINLIQ=1000000000000000   # liquidity floor; the testnet pool stand-in reports 1e21 (SetLiquidity to test it)

call() {
  local pkg=$1 fn=$2; shift 2
  local args=(); for a in "$@"; do args+=(-args "$a"); done
  local out
  out=$(printf '\n' | $GK maketx call -pkgpath "$pkg" -func "$fn" "${args[@]}" \
    -gas-fee 2000000ugnot -gas-wanted 400000000 -broadcast -chainid "$CHAINID" -remote "$RPC" \
    -home "$KEYHOME" -insecure-password-stdin "$KEY" 2>&1)
  if echo "$out" | grep -q '^OK!'; then
    echo "ok   $fn $(echo "$out" | sed -n 's/GAS USED: *//p') $(echo "$out" | sed -n 's/^\(([^)]*)\).*/\1/p' | head -2 | tr '\n' ' ')"
  else
    echo "FAIL $fn: $(echo "$out" | grep -m1 'Data:')"; return 1
  fi
}

case "${1:-}" in
pool)
  call $BASE/testnet/pool CreatePool "$POOLP" -13905
  call $BASE/testnet/pool CreatePool "$POOLU" 26594
  echo "pools created; markets can price them after $WINDOW s"
  ;;
queue)
  RISK=(400000000000000000 550000000000000000 100000000000000000 500000000000000000 100000000000000000)
  RATE=(20000000000000000 50000000000000000 3000000000000000000 800000000000000000)
  call $MKT QueueCreateMarket "$TGNS" "$WUGNOT" "$POOLP" $WINDOW 200 "$MINLIQ" "${RISK[@]}" 500000000000 225000000000 250000000000 "${RATE[@]}" "$NS"
  call $MKT QueueCreateMarket "$WUGNOT" "$TGNS" "$POOLP" $WINDOW 200 "$MINLIQ" "${RISK[@]}" 100000000000 35000000000 600000000000 "${RATE[@]}" "$NS"
  # Dollar markets: borrow TUSD against GNOT, and GNOT against TUSD.
  call $MKT QueueCreateMarket "$TUSD" "$WUGNOT" "$POOLU" $WINDOW 200 "$MINLIQ" "${RISK[@]}" 1000000000000 500000000000 2000000000000 "${RATE[@]}" "$NS"
  call $MKT QueueCreateMarket "$WUGNOT" "$TUSD" "$POOLU" $WINDOW 200 "$MINLIQ" "${RISK[@]}" 500000000000 250000000000 2000000000000 "${RATE[@]}" "$NS"
  echo "queued; executable in 10 min"
  ;;
execute)
  for id in 1 2 3 4; do call $MKT Execute $id; done
  ;;
handover-queue)
  : "${GUARDIAN:?set GUARDIAN to a key other than the deployer}"
  [ "$GUARDIAN" != "$NS" ] || { echo "the guardian must not be the deployer" >&2; exit 1; }
  GOV=$(python3 "$(dirname "$0")/../pkgaddr.py" $BASE/gov | cut -d" " -f1)
  call $MKT QueueSetGuardian "$GUARDIAN"
  call $MKT QueueTransferOwnership "$GOV"
  echo "queued; run handover with ACTIONS=\"<guardian id> <owner id>\" after the delay"
  ;;
handover)
  : "${ACTIONS:?set ACTIONS to the two action ids from handover-queue}"
  for id in $ACTIONS; do call $MKT Execute $id; done
  call $BASE/gov AcceptMarketsOwnership
  ;;
allowlist)
  : "${ALLOWLIST:?set ALLOWLIST to a file of address,mints lines}"
  call $BASE/founders LoadAllowlist "$(cat "$ALLOWLIST")"
  ;;
seal)
  call $BASE/founders Seal
  ;;
*) echo "usage: $0 pool|queue|execute|handover-queue|handover|allowlist|seal" >&2; exit 2 ;;
esac
