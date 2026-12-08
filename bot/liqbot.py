#!/usr/bin/env python3
"""Reference liquidation bot for Deloan.

Liquidation must not depend on any single operator: this bot exists so
anyone can run one. Each round it pages through every market's own list of
liquidatable positions (LiquidatableJSON, until its cursor comes back
empty) and liquidates each position listed. Its key must hold the market's
loan token and have approved the markets realm on it.

Usage:
  liqbot.py --remote tcp://HOST:PORT --chainid ID --home KEYHOME --key NAME \
            --realm gno.land/r/<ns>/deloan/markets --markets 1,2 [--interval 10] [--once]
  liqbot.py ... --list    # print every borrower (BorrowersJSON) and exit

Both views page the same way: a page visits a bounded number of positions,
so it can hold fewer items than asked, even none, while more follow; only an
empty `next` ends the walk.

The password is read from DELOAN_KEY_PASSWORD (empty if unset). Each
liquidation pays --gas-wanted at the chain's current gas price (auth/gasprice)
unless --gas-fee is given. A page that cannot be read, or a cursor that does
not move forward, skips that market for the round with a log line; it is
never taken for "nothing to liquidate". A liquidation that fails is retried
after a growing pause (up to --max-backoff seconds), not every round, since
every attempt pays its fee.
"""
import argparse, json, os, re, subprocess, sys, time

GNOKEY = os.environ.get("DELOAN_GNOKEY", "gnokey")  # built from the target chain's gno tree
ADDR_RE = re.compile(r"^g1[02-9ac-hj-np-z]{38}$")
PAGE = 100         # items asked per page (the realm returns at most 200)
MAX_PAGES = 10000  # per market and round: no answer can keep the bot paging forever
QUERY_TIMEOUT = 60
TX_TIMEOUT = 180


class QueryError(Exception):
    pass


def log(msg):
    print(time.strftime("%H:%M:%S"), msg, flush=True)


# go_unquote and qeval_string are the same code as in sim/chain.py (a test
# checks it), copied so that this file runs on its own.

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


def gnokey_query(a, path, data=None):
    """Everything after "data: " in a gnokey query's output. Raises QueryError."""
    cmd = [GNOKEY, "query", path] + (["-data", data] if data is not None else []) + ["-remote", a.remote]
    try:
        r = subprocess.run(cmd, capture_output=True, text=True, timeout=QUERY_TIMEOUT)
    except subprocess.TimeoutExpired:
        raise QueryError(f"{path} {data or ''}: no answer within {QUERY_TIMEOUT} s")
    except OSError as e:
        raise QueryError(f"cannot run {GNOKEY}: {e}")
    m = re.search(r"^data: ", r.stdout, re.M)
    if r.returncode != 0 or not m:
        raise QueryError(f"{path} {data or ''}: {(r.stdout + r.stderr).strip()[-300:]}")
    return r.stdout[m.end():]


def qeval(a, expr):
    return gnokey_query(a, "vm/qeval", f"{a.realm}.{expr}")


def gas_fee(a):
    """--gas-fee, or --gas-wanted at the chain's current price, e.g. "500000ugnot"."""
    if a.gas_fee:
        return a.gas_fee
    try:
        j = json.loads(gnokey_query(a, "auth/gasprice"))
        gas, price = int(j["gas"]), re.fullmatch(r"(\d+)ugnot", j["price"])
        if gas <= 0 or not price:
            raise ValueError(j)
    except (ValueError, KeyError, TypeError) as e:
        raise QueryError(f"unreadable gas price: {e}")
    return f"{-(-a.gas_wanted * int(price.group(1)) // gas)}ugnot"


def walk(a, market, view, item_ok):
    """(every item of a paged view, its last page). Pages `view` (BorrowersJSON
    or LiquidatableJSON) until `next` is empty. Raises QueryError on any page
    it cannot read, on an item that is not what the view lists, and on a
    cursor that does not move forward, so a bad answer is never taken for
    the end of the list."""
    items, after = [], ""
    for _ in range(MAX_PAGES):
        text = qeval(a, f'{view}({market}, "{after}", {PAGE})')
        try:
            page = json.loads(qeval_string(text))
            batch, nxt = page["items"], page["next"]
            if not isinstance(batch, list) or not isinstance(nxt, str):
                raise ValueError("items or next missing")
            for it in batch:
                if not item_ok(it):
                    raise ValueError(f"bad item {str(it)[:100]}")
        except (ValueError, KeyError, TypeError) as e:
            raise QueryError(f"market {market}: unreadable {view} page after {after!r}: {e}")
        items += batch
        if nxt == "":
            return items, page
        if not ADDR_RE.match(nxt) or nxt <= after:
            raise QueryError(f"market {market}: {view} cursor {nxt[:60]!r} does not move past {after!r}")
        after = nxt
    raise QueryError(f"market {market}: {view} still paging after {MAX_PAGES} pages")


def borrowers(a, market):
    """Every account with debt in `market` (BorrowersJSON)."""
    return walk(a, market, "BorrowersJSON", lambda it: isinstance(it, str) and bool(ADDR_RE.match(it)))[0]


def liquidatable(a, market):
    """(the positions the realm lists as liquidatable in `market`, the last
    page of LiquidatableJSON, which carries the oracle and pause state)."""
    return walk(a, market, "LiquidatableJSON",
                lambda it: isinstance(it, dict) and bool(ADDR_RE.match(str(it.get("account")))))


def liquidate(a, market, addr, fee):
    cmd = [GNOKEY, "maketx", "call", "-pkgpath", a.realm, "-func", "Liquidate",
           "-args", str(market), "-args", addr, "-args", str(a.max_repay),
           "-gas-fee", fee, "-gas-wanted", str(a.gas_wanted), "-broadcast",
           "-chainid", a.chainid, "-remote", a.remote, "-home", a.home,
           "-insecure-password-stdin", a.key]
    try:
        r = subprocess.run(cmd, input=os.environ.get("DELOAN_KEY_PASSWORD", "") + "\n",
                           capture_output=True, text=True, timeout=TX_TIMEOUT)
    except subprocess.TimeoutExpired:
        log(f"liquidation of {addr} in market {market}: gnokey did not return within {TX_TIMEOUT} s")
        return False
    out = r.stdout + r.stderr
    if r.returncode == 0 and re.search(r"^OK!$", out, re.M):
        ev = re.search(r'"type":"Liquidate".*?"attrs":(\[.*?\])', out)
        log(f"LIQUIDATED market {market} {addr} {ev.group(1) if ev else ''}")
        return True
    err = re.search(r"Data: ([^\n]+)", out)
    log(f"liquidation of {addr} in market {market} failed: {err.group(1) if err else out[-300:]}")
    return False


def run_round(a, markets, failures, now=time.time, send=liquidate):
    """One pass over every market. `failures` maps (market, account) to
    (failed attempts, earliest next attempt) and persists across rounds."""
    try:
        fee = gas_fee(a)
    except QueryError as e:
        log(f"{e}; no liquidations this round")
        return
    for m in markets:
        try:
            items, page = liquidatable(a, m)
        except QueryError as e:
            log(f"{e}; skipping market {m} this round")
            continue
        if page.get("oracle") != "ok" or page.get("paused"):
            log(f"market {m}: oracle {page.get('oracle')}, paused {page.get('paused')}")
        listed = {it["account"] for it in items}
        for key in [k for k in failures if k[0] == m and k[1] not in listed]:
            del failures[key]  # no longer liquidatable
        for it in items:
            key = (m, it["account"])
            tries, next_try = failures.get(key, (0, 0))
            if now() < next_try:
                continue
            if send(a, m, it["account"], fee):
                failures.pop(key, None)
            else:
                tries += 1
                pause = min(a.interval * 2 ** tries, a.max_backoff)
                failures[key] = (tries, now() + pause)
                log(f"market {m} {it['account']}: {tries} failed attempt(s); next try in {pause:.0f} s")


def main(argv=None):
    ap = argparse.ArgumentParser()
    for f in ("--remote", "--chainid", "--home", "--key", "--realm", "--markets"):
        ap.add_argument(f, required=True)
    ap.add_argument("--interval", type=float, default=10)
    ap.add_argument("--max-repay", type=int, default=(1 << 62))
    ap.add_argument("--gas-fee", help="fixed fee per liquidation, e.g. 500000ugnot (default: from the chain's gas price)")
    ap.add_argument("--gas-wanted", type=int, default=500_000_000)
    ap.add_argument("--max-backoff", type=float, default=600, help="longest pause before retrying a failed liquidation")
    ap.add_argument("--once", action="store_true")
    ap.add_argument("--list", action="store_true", help="print every borrower of each market and exit")
    a = ap.parse_args(argv)
    markets = [int(x) for x in a.markets.split(",")]
    if a.list:
        for m in markets:
            try:
                book = borrowers(a, m)
            except QueryError as e:
                log(str(e))
                return 1
            print(f"market {m}: {len(book)} borrowers")
            for addr in book:
                print(f"  {addr}")
        return 0
    log(f"watching markets {markets} on {a.realm}")
    failures = {}
    while True:
        run_round(a, markets, failures)
        if a.once:
            return
        time.sleep(a.interval)


if __name__ == "__main__":
    sys.exit(main())
