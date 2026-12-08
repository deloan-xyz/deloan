"""Read gno.land state over a node's plain HTTP RPC (no gnokey, no keys).

Every answer is bounded: at most MAX_RESPONSE bytes and `timeout` seconds
for the whole read (not per socket operation), and anything that does not
parse exactly raises RPCError, so a strange answer is a failure the caller
handles rather than a wrong reading.
"""
import base64, json, re, time, urllib.parse, urllib.request

POOL_PATH = "gno.land/r/gnoland/wugnot.wugnot:gno.land/r/gnoswap/gns.GNS:3000"
MAX_RESPONSE = 8 << 20  # bytes; the largest real answer read here is a few kB
MAX_TICKS = 1000        # initialised ticks pool_snapshot reads one by one (mainnet pool: 144)
SNAPSHOT_DEADLINE = 200  # seconds for a whole pool_snapshot (deloan-watch allows 300)


class RPCError(Exception):
    pass


def get_json(url, timeout=20, limit=MAX_RESPONSE):
    """GET `url` and parse it as JSON: at most `limit` bytes, read within
    `timeout` seconds overall (plus at most one socket timeout)."""
    deadline = time.monotonic() + timeout
    body = bytearray()
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            while True:
                chunk = r.read(65536)
                if not chunk:
                    break
                body += chunk
                if len(body) > limit:
                    raise RPCError(f"answer larger than {limit} bytes, refused: {url[:120]}")
                if time.monotonic() > deadline:
                    raise RPCError(f"answer not complete after {timeout} s, refused: {url[:120]}")
    except OSError as e:  # URLError, timeouts, resets
        raise RPCError(f"{url[:120]}: {type(e).__name__}: {e}")
    try:
        return json.loads(body)
    except ValueError:
        raise RPCError(f"answer is not JSON: {url[:120]}")


def qeval(rpc, expr, timeout=20):
    """Evaluate `pkgpath.Expr` read-only; returns the raw result text."""
    url = f"{rpc}/abci_query?path=%22vm/qeval%22&data=0x{expr.encode().hex()}"
    try:
        base = get_json(url, timeout)["result"]["response"]["ResponseBase"]
    except (KeyError, TypeError):
        raise RPCError(f"{expr}: unexpected answer shape")
    if base.get("Error") or not base.get("Data"):
        raise RPCError(f"{expr}: {base.get('Log') or base.get('Error')}")
    try:
        return base64.b64decode(base["Data"], validate=True).decode()
    except ValueError:
        raise RPCError(f"{expr}: answer is not base64 UTF-8")


def abci(rpc, path, data=b"", timeout=20):
    """The bytes a read-only ABCI query answers (auth/gasprice, vm/qfile ...)."""
    url = f"{rpc}/abci_query?path=%22{urllib.parse.quote(path, safe='/:')}%22"
    if data:
        url += "&data=0x" + data.hex()
    try:
        base = get_json(url, timeout)["result"]["response"]["ResponseBase"]
    except (KeyError, TypeError):
        raise RPCError(f"{path}: unexpected answer shape")
    if base.get("Error"):
        raise RPCError(f"{path}: {str(base.get('Log') or base.get('Error'))[:300]}")
    try:
        return base64.b64decode(base.get("Data") or "", validate=True)
    except ValueError:
        raise RPCError(f"{path}: answer is not base64")


def gas_price(rpc):
    """The chain's current minimum gas price as (gas, ugnot): `ugnot` per `gas` units."""
    try:
        j = json.loads(abci(rpc, "auth/gasprice"))
        gas, price = int(j["gas"]), re.fullmatch(r"(\d+)ugnot", j["price"])
        if gas <= 0 or not price:
            raise ValueError(j)
    except (ValueError, KeyError, TypeError) as e:
        raise RPCError(f"auth/gasprice: unreadable answer {str(e)[:100]}")
    return gas, int(price.group(1))


def fee_for(gas_wanted, price):
    """The smallest fee in ugnot the chain takes for `gas_wanted` at `price` (gas, ugnot)."""
    gas, ugnot = price
    return max(1, -(-gas_wanted * ugnot // gas))


def http_rpc(remote):
    """The HTTP base of a gnokey -remote (tcp://host:port is plain HTTP)."""
    u = urllib.parse.urlsplit(remote)
    if u.scheme == "tcp":
        return f"http://{u.netloc}"
    if u.scheme in ("http", "https"):
        return f"{u.scheme}://{u.netloc}"
    raise RPCError(f"remote {remote!r}: expected tcp://, http:// or https://")


_ESCAPES = {"a": 7, "b": 8, "f": 12, "n": 10, "r": 13, "t": 9, "v": 11, "\\": 92, '"': 34}
_HEX = "0123456789abcdefABCDEF"


def go_unquote(lit):
    """Decode a Go double-quoted string literal exactly as strconv.Unquote
    does. qeval prints a string result with strconv.Quote, whose escapes
    (\\xNN bytes, \\uNNNN, \\UNNNNNNNN, \\a, \\v and the rest) neither JSON nor
    Python literals share. Raises ValueError for anything strconv.Unquote
    refuses, and for a result that is not valid UTF-8."""
    if len(lit) < 2 or lit[0] != '"' or lit[-1] != '"':
        raise ValueError("not a double-quoted Go string")
    body, out, i = lit[1:-1], bytearray(), 0
    while i < len(body):
        c = body[i]
        if c in '"\n':
            raise ValueError(f"unescaped {c!r} at {i}")
        if c != "\\":
            j = i + 1
            while j < len(body) and body[j] not in '\\"\n':
                j += 1
            out += body[i:j].encode("utf-8")
            i = j
            continue
        e = body[i + 1:i + 2]
        if e in _ESCAPES and e:
            out.append(_ESCAPES[e])
            i += 2
        elif e in ("x", "u", "U") and e:
            n = {"x": 2, "u": 4, "U": 8}[e]
            h = body[i + 2:i + 2 + n]
            if len(h) != n or any(ch not in _HEX for ch in h):
                raise ValueError(f"bad \\{e} escape at {i}")
            v = int(h, 16)
            if e == "x":
                out.append(v)
            elif v > 0x10FFFF or 0xD800 <= v <= 0xDFFF:
                raise ValueError(f"\\{e}{h} is not a valid code point")
            else:
                out += chr(v).encode("utf-8")
            i += 2 + n
        elif e and e in "01234567":
            o = body[i + 1:i + 4]
            if len(o) != 3 or any(ch not in "01234567" for ch in o) or int(o, 8) > 255:
                raise ValueError(f"bad octal escape at {i}")
            out.append(int(o, 8))
            i += 4
        else:
            raise ValueError(f"unknown escape \\{e} at {i}")
    return out.decode("utf-8")


def qeval_string(text):
    """The value of a qeval answer that is exactly one string, ("..." string).
    Raises ValueError for anything else: another type, more than one
    result, a malformed literal."""
    t = text.strip()
    if not (t.startswith('("') and t.endswith('" string)')):
        raise ValueError(f"not one string result: {t[:80]!r}")
    return go_unquote(t[1:-len(" string)")])


def first_int(text):
    m = re.match(r'\("?(-?\d+)"?\s', text)
    if not m:
        raise RPCError(f"no integer in {text[:120]!r}")
    return int(m.group(1))


def first_bool(text):
    """The bool a call returned: (true bool) or (false bool), followed at most
    by nil results. Anything else raises RPCError, so a malformed answer is
    never read as false (or true)."""
    lines = text.strip().split("\n")
    if lines[0] not in ("(true bool)", "(false bool)") or any(l != "(undefined)" for l in lines[1:]):
        raise RPCError(f"expected a bool, got {text[:120]!r}")
    return lines[0] == "(true bool)"


def height(rpc):
    try:
        return int(get_json(f"{rpc}/status", timeout=10)["result"]["sync_info"]["latest_block_height"])
    except (KeyError, TypeError, ValueError):
        raise RPCError(f"{rpc}/status: no block height in the answer")


def pool_snapshot(rpc, pool=POOL_PATH, max_ticks=MAX_TICKS, deadline=SNAPSHOT_DEADLINE):
    """Everything the pool model needs, as the JSON shape in sim/data/. One
    query per initialised tick, so the count is capped and the whole read
    has a deadline: a node cannot stretch it past the run's timeout."""
    P = "gno.land/r/gnoswap/pool"
    end = time.monotonic() + deadline
    ticks_txt = qeval(rpc, f'{P}.GetInitializedTicksInRange("{pool}", -887272, 887272)')
    ticks = [int(t) for t in re.findall(r"\((-?\d+) int32\)", ticks_txt)]
    if len(ticks) > max_ticks:
        raise RPCError(f"{len(ticks)} initialised ticks, more than the {max_ticks} this reader takes")
    snap = {
        "pool": pool,
        "height": height(rpc),
        "tick": first_int(qeval(rpc, f'{P}.GetSlot0Tick("{pool}")')),
        "sqrtPriceX96": str(first_int(qeval(rpc, f'{P}.GetSlot0SqrtPriceX96("{pool}")'))),
        "liquidity": str(first_int(qeval(rpc, f'{P}.GetLiquidity("{pool}")'))),
        "ticks": [],
    }
    for t in ticks:
        if time.monotonic() > end:
            raise RPCError(f"pool snapshot not complete after {deadline} s ({len(snap['ticks'])} of {len(ticks)} ticks)")
        snap["ticks"].append({"tick": t, "liquidityNet": str(first_int(qeval(rpc, f'{P}.GetTickLiquidityNet("{pool}", {t})')))})
    return snap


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
    try:
        return qeval_string(s)
    except ValueError as e:
        raise RPCError(f"GetImplementationPackagePath: {e}")


def pool_unlocked(rpc, pool=POOL_PATH):
    return first_bool(qeval(rpc, f'gno.land/r/gnoswap/pool.GetSlot0Unlocked("{pool}")'))


def package_exists(rpc, path, timeout=20):
    """True if a package is deployed at `path` (False only on a clean "no such package")."""
    url = f"{rpc}/abci_query?path=%22vm/qfile%22&data=0x{path.encode().hex()}"
    try:
        base = get_json(url, timeout)["result"]["response"]["ResponseBase"]
    except (KeyError, TypeError):
        raise RPCError(f"qfile {path}: unexpected answer shape")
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
