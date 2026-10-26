"""Read gno.land state over a node's plain HTTP RPC (no gnokey, no keys)."""
import base64, json, re, urllib.parse, urllib.request

POOL_PATH = "gno.land/r/gnoland/wugnot.wugnot:gno.land/r/gnoswap/gns.GNS:3000"


class RPCError(Exception):
    pass


def qeval(rpc, expr, timeout=20):
    """Evaluate `pkgpath.Expr` read-only; returns the raw result text."""
    url = f"{rpc}/abci_query?path=%22vm/qeval%22&data=0x{expr.encode().hex()}"
    with urllib.request.urlopen(url, timeout=timeout) as r:
        base = json.load(r)["result"]["response"]["ResponseBase"]
    if base.get("Error") or not base.get("Data"):
        raise RPCError(f"{expr}: {base.get('Log') or base.get('Error')}")
    return base64.b64decode(base["Data"]).decode()


def first_int(text):
    m = re.search(r'\("?(-?\d+)"?\s', text)
    if not m:
        raise RPCError(f"no integer in {text!r}")
    return int(m.group(1))


def first_bool(text):
    return text.startswith("(true bool)")


def height(rpc):
    with urllib.request.urlopen(f"{rpc}/status", timeout=10) as r:
        return int(json.load(r)["result"]["sync_info"]["latest_block_height"])


def pool_snapshot(rpc, pool=POOL_PATH):
    """Everything the pool model needs, as the JSON shape in sim/data/."""
    P = "gno.land/r/gnoswap/pool"
    ticks_txt = qeval(rpc, f'{P}.GetInitializedTicksInRange("{pool}", -887272, 887272)')
    ticks = [int(t) for t in re.findall(r"\((-?\d+) int32\)", ticks_txt)]
    return {
        "pool": pool,
        "height": height(rpc),
        "tick": first_int(qeval(rpc, f'{P}.GetSlot0Tick("{pool}")')),
        "sqrtPriceX96": str(first_int(qeval(rpc, f'{P}.GetSlot0SqrtPriceX96("{pool}")'))),
        "liquidity": str(first_int(qeval(rpc, f'{P}.GetLiquidity("{pool}")'))),
        "ticks": [{"tick": t, "liquidityNet": str(first_int(qeval(rpc, f'{P}.GetTickLiquidityNet("{pool}", {t})')))}
                  for t in ticks],
    }


def observation_cardinality(rpc, pool=POOL_PATH):
    """Slot0 = (sqrtPrice, tick, feeProtocol, unlocked, obsIndex, obsCardinality, obsCardinalityNext)."""
    s = qeval(rpc, f'gno.land/r/gnoswap/pool.GetSlot0("{pool}")')
    tail = re.findall(r"\((\d+) uint16\)", s)
    return int(tail[1]), int(tail[2])


def gnoswap_halted(rpc):
    h = "gno.land/r/gnoswap/halt/v1"
    return first_bool(qeval(rpc, f"{h}.IsHaltedPool()")) or first_bool(qeval(rpc, f"{h}.IsHaltedRouter()"))


def pool_implementation(rpc):
    s = qeval(rpc, "gno.land/r/gnoswap/pool.GetImplementationPackagePath()")
    return re.search(r'\("([^"]*)" string\)', s).group(1)


def pool_unlocked(rpc, pool=POOL_PATH):
    return first_bool(qeval(rpc, f'gno.land/r/gnoswap/pool.GetSlot0Unlocked("{pool}")'))


def package_exists(rpc, path, timeout=20):
    """True if a package is deployed at `path` (False only on a clean "no such package")."""
    url = f"{rpc}/abci_query?path=%22vm/qfile%22&data=0x{path.encode().hex()}"
    with urllib.request.urlopen(url, timeout=timeout) as r:
        base = json.load(r)["result"]["response"]["ResponseBase"]
    if base.get("Error"):
        log = str(base.get("Log") or "") + str(base.get("Error"))
        if "InvalidPackage" in log or "InvalidPkgPath" in log:
            return False
        raise RPCError(f"qfile {path}: {log[:200]}")
    return bool(base.get("Data"))


def mean_liquidity(rpc, window=1800, pool=POOL_PATH):
    """Harmonic mean in-range liquidity over `window` s, as the markets compute it."""
    s = qeval(rpc, f'gno.land/r/gnoswap/pool.Observe("{pool}", []uint32{{{window}, 0}})')
    a, b = (int(x) for x in re.findall(r'\("(\d+)" string\)', s)[:2])
    return window * 2**128 // (b - a) if b > a else 0
