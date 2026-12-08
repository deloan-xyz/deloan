#!/usr/bin/env bash
# Build a private rehearsal chain: the mainnet gno tree, the REAL GnoSwap
# source mirrored from a gnoland-1 node, and Deloan.
#
#   REHEARSAL_DIR=/some/scratch ./setup.sh           # prepare trees + keys
#   (then start gnodev with the command it prints, in its own terminal)
#   REHEARSAL_DIR=/some/scratch ./setup.sh deploy    # deploy GnoSwap + Deloan
#
# What is changed from mainnet, and only here:
#   - GnoSwap's hard-coded ADMIN / DEV_OPS and the two GNS premint addresses
#     point at a throwaway local key, so the rehearsal can create pools.
#   - Deloan's timelock is cut to 60 s so a run takes minutes, not days.
#     The real 48 h / 24 h values are covered by the unit tests.
# Keys created here are throwaway and must never hold real funds.
set -euo pipefail

R=${REHEARSAL_DIR:?set REHEARSAL_DIR}
MAINNET_RPC=${MAINNET_RPC:-https://rpc.gno.land:443}
GK=${DELOAN_GNOKEY:-gnokey}
GNODEV=${DELOAN_GNODEV:-gnodev}
GNOROOT=${DELOAN_GNOROOT:?set DELOAN_GNOROOT to a gno checkout on the mainnet line}
SRC=$(cd "$(dirname "$0")/../.." && pwd)
mkdir -p "$R"

if [ "${1:-}" = deploy ]; then
  source "$SRC/scripts/rehearsal/lib.sh"
  # --rehearsal: no release manifest; refused for any chain but a loopback "dev" one.
  "$SRC/scripts/deploy_tree.py" --rehearsal --remote "$RPC" --chainid dev --home "$R/keys" --key radmin "$R/gnoswap"
  "$SRC/scripts/deploy_tree.py" --rehearsal --remote "$RPC" --chainid dev --home "$R/keys" --key radmin "$R/deloan"
  exit 0
fi

# 1. throwaway keys
mkdir -p "$R/keys"
for k in radmin alice bob liq; do
  $GK list -home "$R/keys" 2>/dev/null | grep -q " $k (local)" ||
    printf '\n\n' | $GK add "$k" -home "$R/keys" -insecure-password-stdin >/dev/null 2>&1
done
addr() { $GK list -home "$R/keys" | sed -n "s/^[0-9]*\. $1 (local) - addr: \(g1[a-z0-9]*\).*/\1/p"; }
RADMIN=$(addr radmin)

# 2. mirror GnoSwap from mainnet (qfile prefixes line 1 with "data: ")
rm -rf "$R/gnoswap"; mkdir -p "$R/gnoswap"
for prefix in gno.land/p/gnoswap gno.land/r/gnoswap; do
  for p in $($GK query vm/qpaths -data $prefix -remote "$MAINNET_RPC" | grep -oE 'gno.land/[a-z]/gnoswap[^ ]*'); do
    d="$R/gnoswap/${p#gno.land/}"; mkdir -p "$d"
    for f in $($GK query vm/qfile -data "$p" -remote "$MAINNET_RPC" | sed '1d;s/^data: //'); do
      $GK query vm/qfile -data "$p/$f" -remote "$MAINNET_RPC" | sed '1d' | sed '1s/^data: //' > "$d/$f"
    done
  done
done
find "$R/gnoswap" -name '*_test.gno' -delete
find "$R/gnoswap" -type d -name filetests -prune -exec rm -rf {} +
find "$R/gnoswap" -name gnomod.toml -exec sed -i '/^\[addpkg\]/,$d' {} +
sed -i -E "s/(ADMIN|DEV_OPS)( +address = )\"g1[a-z0-9]+\"/\1\2\"$RADMIN\"/" "$R/gnoswap/r/gnoswap/rbac/v1/consts.gno"
sed -i -E "s/privateLedger.Mint\(\"g1[a-z0-9]+\"/privateLedger.Mint(\"$RADMIN\"/" "$R/gnoswap/r/gnoswap/gns/setup.gno"

# 3. Deloan, rehearsal-patched
rm -rf "$R/deloan"
for pkg in p/wmath p/feerate p/market p/tickprice r/markets; do
  kind=${pkg%%/*}; name=${pkg#*/}; d="$R/deloan/$kind/deloan/$name"; mkdir -p "$d"
  cp "$SRC/$pkg"/*.gno "$SRC/$pkg/gnomod.toml" "$d/"; rm -f "$d"/*_test.gno
done
sed -i "s/g1v3jkcmmpdckkzerdd9h97h6lta047h6lffak4g/$RADMIN/" "$R/deloan/r/deloan/markets/config.gno"
sed -i -E 's|^(\tMinDelay +int64 = ).*|\160 // REHEARSAL ONLY|; s|^(\tLaunchDelay int64 = ).*|\160 // REHEARSAL ONLY|' \
  "$R/deloan/r/deloan/markets/admin.gno"

accts=""; for k in radmin alice bob liq; do accts+=" -add-account $(addr $k)=100000000000000ugnot"; done
cat <<EOF
Prepared $R. Start the chain in its own terminal:

  cd $R && $GNODEV local -root $GNOROOT -no-watch -empty-blocks \\
    -node-rpc-listener 127.0.0.1:26857 -web-listener 127.0.0.1:8897 -home $R/keys$accts

then: REHEARSAL_DIR=$R $0 deploy
(gnodev's own bulk loader fails on GnoSwap; deploy_tree.py deploys it in import order.)
EOF
