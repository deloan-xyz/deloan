# Rehearsal helpers. Source me.
R=${REHEARSAL_DIR:?set REHEARSAL_DIR to the rehearsal working dir}
GK=${DELOAN_GNOKEY:-gnokey}
RPC=${REHEARSAL_RPC:-tcp://127.0.0.1:26857}
WUGNOT=gno.land/r/gnoland/wugnot.wugnot
GNS=gno.land/r/gnoswap/gns.GNS
POOLP="$WUGNOT:$GNS:3000"
POOL_ADDR=g1dexaf6aqkkyr9yfy9d5up69lsn7ra80af34g5v
POS_ADDR=g1y3uyaa63sjxvah2cx3c2usavwvx97kl8m2v7ye
ROUTER_ADDR=g1vc883gshu5z7ytk5cdynhc8c2dh67pdp4cszkp
MKT=gno.land/r/deloan/markets
MKT_ADDR=$(python3 "$(dirname "${BASH_SOURCE[0]}")/../pkgaddr.py" $MKT | cut -d" " -f1)
# Throwaway keys live in $R/keys (created by setup.sh); never real keys.
addr_of() { $GK list -home $R/keys 2>/dev/null | sed -n "s/^[0-9]*\. $1 (local) - addr: \(g1[a-z0-9]*\).*/\1/p"; }
RADMIN=$(addr_of radmin); ALICE=$(addr_of alice); BOB=$(addr_of bob); LIQ=$(addr_of liq)

# call KEY PKG FUNC [args...]   (SEND=... for coins). Prints a one-line
# result and leaves gnokey's whole output in OUT (see returned_id).
call() {
  local key=$1 pkg=$2 fn=$3; shift 3
  local args=(); for a in "$@"; do args+=(-args "$a"); done
  local send=(); [ -n "$SEND" ] && send=(-send "$SEND")
  local i
  for i in 1 2 3 4; do
    OUT=$(printf '\n' | $GK maketx call -pkgpath "$pkg" -func "$fn" "${args[@]}" "${send[@]}" \
      -gas-fee 10000000ugnot -gas-wanted 3000000000 -broadcast -chainid dev -remote $RPC \
      -home $R/keys -insecure-password-stdin "$key" 2>&1) || true
    echo "$OUT" | grep -q 'signature verification failed' || break
    sleep 3
  done
  if echo "$OUT" | grep -q '^OK!'; then
    echo "ok   $key $fn gas=$(echo "$OUT" | sed -n 's/GAS USED: *//p') $(echo "$OUT" | sed -n 's/^\(([^)]*)\).*/\1/p' | head -3 | tr '\n' ' ')"
  else
    echo "FAIL $key $fn: $(echo "$OUT" | grep -m1 -E 'Data:|panic|Error:' ) $(echo "$OUT" | grep -m2 -iE 'panic|markets:|market:|message' | tr '\n' ' ' | cut -c1-300)"
    return 1
  fi
}
# The uint64 the last call returned: "(5 uint64)" gives 5; nothing if none.
returned_id() { echo "$OUT" | sed -n 's/^(\([0-9][0-9]*\) uint64)$/\1/p' | head -1; }
q() { $GK query vm/qeval -data "$1" -remote $RPC 2>&1 | sed -n 's/^data: //p'; }
render() { $GK query vm/qrender -data "$1" -remote $RPC 2>&1 | sed '1d;s/^data: //'; }
