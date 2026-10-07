#!/usr/bin/env bash
# Lint + test every Deloan package against the MAINNET gno toolchain.
#
# Packages are staged into $GNOROOT/examples/gno.land/{p,r}/deloan/ because that
# is where their dependencies (p/onbloc/uint256, p/nt/*) resolve without a module
# cache. The stage is removed on exit, leaving the gno checkout as it was found.
#
# The source uses the placeholder namespace gno.land/{p,r}/deloan. The deploy
# script rewrites it to the dedicated deployer address; nothing else may.
#
# GNOROOT is PINNED to the mainnet tree: pearl runs an older gno and lacks
# p/onbloc/uint256, so a green run against an older tree proves nothing about mainnet.
set -euo pipefail

# Several clones may run this at once (reviewers, CI); they all stage into the
# same examples tree, so serialise on one lock instead of refusing to run.
if [ -z "${DELOAN_CHECK_LOCKED:-}" ]; then
  exec env DELOAN_CHECK_LOCKED=1 flock /tmp/deloan-check.lock "$0" "$@"
fi

GNOROOT=${DELOAN_GNOROOT:?set DELOAN_GNOROOT to a gno checkout on the mainnet line}
GNO=${DELOAN_GNO:-$(command -v gno)}
SRC=$(cd "$(dirname "$0")/.." && pwd)
PKGS=(p/wmath p/feerate p/market p/tickprice r/markets)   # dependency order

# Testnet-only stand-ins (deployed by testnet builds, never on mainnet),
# linted and tested like the rest. src:dest-under-examples.
TESTNET=(testnet/pool:gno.land/r/deloan/testnet/pool
         testnet/halt:gno.land/r/deloan/testnet/halt
         testnet/tgns:gno.land/r/deloan/testnet/tgns
         testnet/tusd:gno.land/r/deloan/testnet/tusd
         testnet/tdln:gno.land/r/deloan/testnet/tdln
         testnet/season:gno.land/r/deloan/testnet/season)

# Test-only stubs, staged but never deployed: a stand-in for GnoSwap's pool
# realm at its real path, and two mintable GRC20s. src:dest-under-examples.
STUBS=(test/stubs/gnoswap_pool:gno.land/r/gnoswap/pool
       test/stubs/gnoswap_halt:gno.land/r/gnoswap/halt/v1
       test/stubs/testtokens:gno.land/r/deloan/testtokens)

[ -d "$GNOROOT/gnovm/stdlibs/chain" ] || { echo "error: $GNOROOT is not a gno root" >&2; exit 1; }
[ -x "$GNO" ] || { echo "error: gno binary not found at $GNO" >&2; exit 1; }

STAGES=()
for d in "$GNOROOT/examples/gno.land/p/deloan" "$GNOROOT/examples/gno.land/r/deloan" \
         "$GNOROOT/examples/gno.land/r/gnoswap"; do
  [ -e "$d" ] && { echo "error: $d exists; refusing to clobber it" >&2; exit 1; }
  STAGES+=("$d")
done
cleanup() { rm -rf "${STAGES[@]}"; }
trap cleanup EXIT

for stub in "${STUBS[@]}"; do
  src=${stub%%:*}; dest="$GNOROOT/examples/${stub#*:}"
  mkdir -p "$dest" && cp "$SRC/$src"/*.gno "$SRC/$src"/gnomod.toml "$dest/"
done

for pkg in "${PKGS[@]}"; do
  kind=${pkg%%/*}; name=${pkg#*/}
  mkdir -p "$GNOROOT/examples/gno.land/$kind/deloan/$name"
  cp "$SRC/$pkg"/*.gno "$SRC/$pkg"/gnomod.toml "$GNOROOT/examples/gno.land/$kind/deloan/$name/"
done

for pkg in "${PKGS[@]}"; do
  kind=${pkg%%/*}; name=${pkg#*/}
  echo "== $pkg"
  (cd "$GNOROOT/examples/gno.land/$kind/deloan/$name" &&
    GNOROOT="$GNOROOT" "$GNO" lint . &&
    GNOROOT="$GNOROOT" "$GNO" test ${VERBOSE:+-v} .)
done

for tn in "${TESTNET[@]}"; do
  src=${tn%%:*}; dest="$GNOROOT/examples/${tn#*:}"
  mkdir -p "$dest" && cp "$SRC/$src"/*.gno "$SRC/$src"/gnomod.toml "$dest/"
  echo "== $src (testnet only)"
  (cd "$dest" && GNOROOT="$GNOROOT" "$GNO" lint . &&
    GNOROOT="$GNOROOT" "$GNO" test ${VERBOSE:+-v} .)
done

# Governance comes last: in source it votes with the TDLN stand-in token, so
# the testnet packages must be staged first.
GOV=(r/founders r/gov)
for pkg in "${GOV[@]}"; do
  kind=${pkg%%/*}; name=${pkg#*/}
  mkdir -p "$GNOROOT/examples/gno.land/$kind/deloan/$name"
  cp "$SRC/$pkg"/*.gno "$SRC/$pkg"/gnomod.toml "$GNOROOT/examples/gno.land/$kind/deloan/$name/"
done
for pkg in "${GOV[@]}"; do
  kind=${pkg%%/*}; name=${pkg#*/}
  echo "== $pkg"
  (cd "$GNOROOT/examples/gno.land/$kind/deloan/$name" &&
    GNOROOT="$GNOROOT" "$GNO" lint . &&
    GNOROOT="$GNOROOT" "$GNO" test ${VERBOSE:+-v} .)
done
