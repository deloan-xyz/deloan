#!/usr/bin/env bash
# Create the stand-in pools and the four markets on a testnet build.
#
#   RPC=https://rpc.onyx.testnets.gno.land:443 CHAINID=onyx-1 KEYHOME=<dir> KEY=<name> \
#     ./setup-markets.sh pool      # stand-in pools (GNOT/GNS at today's price, GNOT/TUSD)
#   ... ./setup-markets.sh queue   # queue the markets (testnet timelock: 10 min)
#   ... ./setup-markets.sh execute # after the delay
#
# A stand-in pool starts with one observation, like a new GnoSwap pool, and
# the markets price it only once it keeps WINDOW + 60 observations and holds
# WINDOW seconds of history. So `pool` creates each pool (unless it exists;
# one that already keeps enough is left alone), raises its cardinality with
# IncreaseObservationCardinalityNext, and writes the same price again in a
# later block, which applies the rise; it then reads the cardinality back
# (POOL_WAIT, default 3 s, is the pause before that write). `queue` may run
# at once: a queued market executes only after the timelock, which is no
# shorter than the window.
#
# Action ids are never guessed: each Queue call's returned id is recorded in
# a state file, one line per step ("queued NAME ID", then "executed NAME
# RESULT"), and execute and handover act only on recorded ids. The file is
# $STATE, by default setup-markets.<chain id>.<deployer>.state in the
# current directory; keep it with the run's console log. A re-run skips what
# the file shows as done. If an action expired or was cancelled, delete its
# lines and queue it again.
#
# Not part of the onyx flow: onyx is built with --no-gov (no gov, founders or
# TDLN), so the next four refuse, sending nothing, on a chain where those
# realms are not deployed. On a build with governance:
# handing the markets to governance (a separate guardian first, so the
# emergency brake never lapses; governance refuses to take over without one):
#   GUARDIAN=g1... ./setup-markets.sh handover-queue   # queues guardian + owner change
#   ./setup-markets.sh handover                        # after the delay; gov accepts
# Founding NFTs (lines "address,mints", e.g. the season's AllowlistCSV):
#   ALLOWLIST=file ./setup-markets.sh allowlist ; ./setup-markets.sh seal
#
# Fees: GAS_WANTED per call (default 400M; QueueCreateMarket used about 31M
# in the rehearsal) at the chain's current gas price (auth/gasprice), so
# 0.4 GNOT a call at 1 ugnot per 1000 gas. GAS_FEE overrides the fee.
#
# Minimum open debt per position: 40 TGNS when lending TGNS, 10 GNOT when
# lending GNOT, 1 TUSD when lending TUSD (faucet draws: 500 TGNS and 10 TUSD
# a day per address).
#
# The pool pairs TGNS (the testnet stand-in for GNS) with wugnot. TGNS's
# path sorts before wugnot's, so it is token0 and the tick is GNOT per TGNS:
# -13905 is 1 GNOT = 4.0165 TGNS, mainnet's price on 2026-09-29.
#
# TUSD (a test dollar) also sorts before wugnot, so the tick is GNOT per TUSD:
# 26594 is 1 GNOT = 0.07 TUSD, about GNOT's US dollar price on 2026-10-06.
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
CARD=$((WINDOW + 60))     # observations the markets require (the window plus their 60 s margin)
POOL_WAIT=${POOL_WAIT:-3} # seconds before each price write that applies a cardinality rise
STATE=${STATE:-./setup-markets.$CHAINID.$NS.state}
GAS_WANTED=${GAS_WANTED:-400000000}

# The fee for GAS_WANTED at the chain's current price, e.g. 400000ugnot.
fee() {
  if [ -n "${GAS_FEE:-}" ]; then echo "$GAS_FEE"; return; fi
  local gp gas price
  gp=$($GK query auth/gasprice -remote "$RPC" 2>&1) || true
  gas=$(echo "$gp" | sed -n 's/^ *"gas": *"\([0-9][0-9]*\)".*/\1/p')
  price=$(echo "$gp" | sed -n 's/^ *"price": *"\([0-9][0-9]*\)ugnot".*/\1/p')
  if [ -z "$gas" ] || [ -z "$price" ] || [ "$gas" -eq 0 ]; then
    echo "cannot read the chain's gas price from $RPC; set GAS_FEE (e.g. 400000ugnot)" >&2
    return 1
  fi
  echo "$(( (GAS_WANTED * price + gas - 1) / gas ))ugnot"
}

# call PKG FUNC [args...]: one transaction; its whole output is left in OUT.
call() {
  local pkg=$1 fn=$2; shift 2
  local args=(); for a in "$@"; do args+=(-args "$a"); done
  OUT=$(printf '\n' | $GK maketx call -pkgpath "$pkg" -func "$fn" "${args[@]}" \
    -gas-fee "$FEE" -gas-wanted "$GAS_WANTED" -broadcast -chainid "$CHAINID" -remote "$RPC" \
    -home "$KEYHOME" -insecure-password-stdin "$KEY" 2>&1) || true
  if echo "$OUT" | grep -q '^OK!'; then
    echo "ok   $fn $(echo "$OUT" | sed -n 's/GAS USED: *//p') $(echo "$OUT" | sed -n 's/^\(([^)]*)\).*/\1/p' | head -2 | tr '\n' ' ')"
  else
    echo "FAIL $fn: $(echo "$OUT" | grep -m1 -E 'Data:|Error|error' | cut -c1-300)"; return 1
  fi
}

# qeval EXPR: the first line of a read-only evaluation's answer.
qeval() { $GK query vm/qeval -data "$1" -remote "$RPC" 2>&1 | sed -n 's/^data: //p' | head -1; }

# deployed PKGPATH: true if the chain serves the package (a parked one is not).
deployed() { $GK query vm/qfile -data "$1" -remote "$RPC" 2>/dev/null | grep -q 'gnomod\.toml'; }

# need_gov REALM...: refuse, sending nothing, unless each realm is deployed.
need_gov() {
  local r
  for r in "$@"; do
    deployed "$BASE/$r" && continue
    echo "$BASE/$r is not live on $CHAINID ($RPC does not serve it): this build has no governance" \
      "(onyx ships with --no-gov), so ${CMD} is not part of its flow; nothing sent" >&2
    exit 1
  done
}

# make_pool PATH TOKEN0 TOKEN1 TICK: create the pool unless it exists, raise
# its observation cardinality to CARD, and write its price again in a later
# block so the rise applies; then read the cardinality back.
make_pool() {
  local path=$1 t0=$2 t1=$3 tick=$4 card="" ans i
  if [ "$(qeval "$BASE/testnet/pool.ExistsPoolPath(\"$path\")")" = "(true bool)" ]; then
    card=$(qeval "$BASE/testnet/pool.GetSlot0(\"$path\")" | sed -n 's/^(struct{(\([0-9][0-9]*\) uint16).*/\1/p')
    if [ "${card:-0}" -ge "$CARD" ]; then echo "skip $path: exists and keeps $card observations"; return; fi
    tick=$(qeval "$BASE/testnet/pool.GetSlot0Tick(\"$path\")" | sed -n 's/^(\(-\{0,1\}[0-9][0-9]*\) int32)$/\1/p')
    [ -n "$tick" ] || { echo "cannot read the price of $path" >&2; exit 1; }
    echo "skip CreatePool: $path exists, at tick $tick"
  else
    call "$BASE/testnet/pool" CreatePool "$path" "$tick"
  fi
  call "$BASE/testnet/pool" IncreaseObservationCardinalityNext "$t0" "$t1" 3000 "$CARD"
  for i in 1 2 3; do
    sleep "$POOL_WAIT"   # the rise applies at a price write in a later block than the last one
    call "$BASE/testnet/pool" SetTick "$path" "$tick"
    # GetSlot0 answers (struct{(N uint16)} <pool>.Slot0).
    ans=$(qeval "$BASE/testnet/pool.GetSlot0(\"$path\")")
    card=$(echo "$ans" | sed -n 's/^(struct{(\([0-9][0-9]*\) uint16).*/\1/p')
    [ -n "$card" ] || { echo "cannot read the observation cardinality of $path: ${ans:-no answer}" >&2; exit 1; }
    if [ "$card" -ge "$CARD" ]; then echo "     $path keeps $card observations"; return; fi
  done
  echo "$path keeps $card observations after three price writes, fewer than $CARD: the markets would not price it" >&2
  exit 1
}

# The uint64 the last call returned: "(5 uint64)" gives 5; nothing if none.
returned_id() { echo "$OUT" | sed -n 's/^(\([0-9][0-9]*\) uint64)$/\1/p' | head -1; }

# recorded queued|executed NAME: the value recorded for NAME, if any.
recorded() {
  [ -f "$STATE" ] || return 0
  awk -v k="$1" -v n="$2" '$1 == k && $2 == n { v = $3 } END { if (v != "") print v }' "$STATE"
}

# queue NAME FUNC [args...]: queue one action and record the id it returned.
queue() {
  local name=$1 fn=$2 id; shift 2
  id=$(recorded queued "$name")
  if [ -n "$id" ]; then echo "skip $name: queued earlier as action $id ($STATE)"; return; fi
  call "$MKT" "$fn" "$@"
  id=$(returned_id)
  if [ -z "$id" ]; then
    echo "$fn for $name went through but returned no action id: find it in AdminJSON and add" \
      "the line \"queued $name <id>\" to $STATE before going on" >&2
    exit 1
  fi
  echo "queued $name $id" >> "$STATE"
  echo "     $name is action $id (recorded in $STATE)"
}

# execute NAME: execute the action recorded for NAME, once.
execute() {
  local name=$1 id done_as
  done_as=$(recorded executed "$name")
  if [ -n "$done_as" ]; then echo "skip $name: executed earlier (returned $done_as)"; return; fi
  id=$(recorded queued "$name")
  if [ -z "$id" ]; then
    echo "no action id recorded for $name in $STATE: queue it first (ids are never guessed)" >&2
    exit 1
  fi
  if ! call "$MKT" Execute "$id"; then
    echo "action $id ($name) did not execute. Too early: run again after the delay. Expired or" \
      "cancelled: delete the $name lines from $STATE and queue it again." >&2
    exit 1
  fi
  done_as=$(returned_id)
  echo "executed $name ${done_as:-?}" >> "$STATE"
}

MARKETS="tgns-gnot gnot-tgns tusd-gnot gnot-tusd"   # loan-collateral, in queue order
CMD=${1:-}
case "$CMD" in
handover-queue|handover) need_gov gov ;;
allowlist|seal) need_gov founders ;;
esac
case "$CMD" in
pool|queue|execute|handover-queue|handover|allowlist|seal) FEE=$(fee) ;;
esac
case "$CMD" in
pool)
  make_pool "$POOLP" "$TGNS" "$WUGNOT" -13905
  make_pool "$POOLU" "$TUSD" "$WUGNOT" 26594
  echo "pools ready; markets can price them once they hold $WINDOW s of history ($(date -u -d "+$WINDOW sec" +%T) UTC)"
  ;;
queue)
  RISK=(400000000000000000 550000000000000000 100000000000000000 500000000000000000 100000000000000000)
  RATE=(20000000000000000 50000000000000000 3000000000000000000 800000000000000000)
  # After the risk parameters: supply, borrow and collateral caps, then the
  # minimum open debt per position (40 TGNS, 10 GNOT, 1 TUSD, 10 GNOT).
  queue tgns-gnot QueueCreateMarket "$TGNS" "$WUGNOT" "$POOLP" $WINDOW 200 "$MINLIQ" "${RISK[@]}" 500000000000 225000000000 250000000000 40000000 "${RATE[@]}" "$NS"
  queue gnot-tgns QueueCreateMarket "$WUGNOT" "$TGNS" "$POOLP" $WINDOW 200 "$MINLIQ" "${RISK[@]}" 100000000000 35000000000 600000000000 10000000 "${RATE[@]}" "$NS"
  # Dollar markets: borrow TUSD against GNOT, and GNOT against TUSD.
  queue tusd-gnot QueueCreateMarket "$TUSD" "$WUGNOT" "$POOLU" $WINDOW 200 "$MINLIQ" "${RISK[@]}" 1000000000000 500000000000 2000000000000 1000000 "${RATE[@]}" "$NS"
  queue gnot-tusd QueueCreateMarket "$WUGNOT" "$TUSD" "$POOLU" $WINDOW 200 "$MINLIQ" "${RISK[@]}" 500000000000 250000000000 2000000000000 10000000 "${RATE[@]}" "$NS"
  echo "queued; executable in 10 min (ids in $STATE)"
  ;;
execute)
  for m in $MARKETS; do execute "$m"; done
  for m in $MARKETS; do echo "$m: market $(recorded executed "$m")"; done
  ;;
handover-queue)
  : "${GUARDIAN:?set GUARDIAN to a key other than the deployer}"
  [ "$GUARDIAN" != "$NS" ] || { echo "the guardian must not be the deployer" >&2; exit 1; }
  GOV=$(python3 "$(dirname "$0")/../pkgaddr.py" $BASE/gov | cut -d" " -f1)
  queue guardian QueueSetGuardian "$GUARDIAN"
  queue owner QueueTransferOwnership "$GOV"
  echo "queued; run handover after the delay (ids in $STATE)"
  ;;
handover)
  [ -z "${ACTIONS:-}" ] || { echo "ACTIONS is not read any more: handover executes the ids handover-queue recorded in $STATE" >&2; exit 2; }
  execute guardian
  execute owner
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
