#!/usr/bin/env python3
"""Reference liquidation bot for Deloan.

Liquidation must not depend on any single operator: this bot exists so
anyone can run one. It polls each market, lists borrowers, and liquidates
any position the realm itself reports as liquidatable. Its key must hold the
market's loan token and have approved the markets realm on it.

Usage:
  liqbot.py --remote tcp://HOST:PORT --chainid ID --home KEYHOME --key NAME \
            --realm gno.land/r/<ns>/markets --markets 1,2 [--interval 10] [--once]

The password is read from DELOAN_KEY_PASSWORD (empty if unset).
"""
import argparse, os, re, subprocess, sys, time

GNOKEY = os.environ.get("DELOAN_GNOKEY", "gnokey")  # built from the target chain's gno tree


def log(msg):
    print(time.strftime("%H:%M:%S"), msg, flush=True)


def qeval(a, expr):
    r = subprocess.run([GNOKEY, "query", "vm/qeval", "-data", f"{a.realm}.{expr}", "-remote", a.remote],
                       capture_output=True, text=True)
    m = re.search(r"^data: (.*)$", r.stdout, re.M)
    return m.group(1) if m else None


def borrowers(a, market):
    """All borrowers, paging with the realm's cursor. Raises if any page
    cannot be read, so a failed query is never mistaken for the end."""
    out, after, page = [], "", 50
    while True:
        v = qeval(a, f'Borrowers({market}, "{after}", {page})')
        m = re.match(r'\("(.*)" string\)', v or "")
        if not m:
            raise RuntimeError(f"Borrowers query failed: {v!r}")
        batch = [x for x in m.group(1).split(",") if x]
        out += batch
        if len(batch) < page:
            return out
        after = batch[-1]


def liquidatable(a, market, addr):
    return qeval(a, f'IsLiquidatable({market}, "{addr}")') == "(true bool)"


def liquidate(a, market, addr):
    cmd = [GNOKEY, "maketx", "call", "-pkgpath", a.realm, "-func", "Liquidate",
           "-args", str(market), "-args", addr, "-args", str(a.max_repay),
           "-gas-fee", a.gas_fee, "-gas-wanted", str(a.gas_wanted), "-broadcast",
           "-chainid", a.chainid, "-remote", a.remote, "-home", a.home,
           "-insecure-password-stdin", a.key]
    r = subprocess.run(cmd, input=os.environ.get("DELOAN_KEY_PASSWORD", "") + "\n",
                       capture_output=True, text=True)
    out = r.stdout + r.stderr
    if "OK!" in out:
        ev = re.search(r'"type":"Liquidate".*?"attrs":(\[.*?\])', out)
        log(f"LIQUIDATED market {market} {addr} {ev.group(1) if ev else ''}")
        return True
    err = re.search(r"Data: ([^\n]+)", out)
    log(f"liquidation of {addr} in market {market} failed: {err.group(1) if err else out[-300:]}")
    return False


def main():
    ap = argparse.ArgumentParser()
    for f in ("--remote", "--chainid", "--home", "--key", "--realm", "--markets"):
        ap.add_argument(f, required=True)
    ap.add_argument("--interval", type=float, default=10)
    ap.add_argument("--max-repay", type=int, default=(1 << 62))
    ap.add_argument("--gas-fee", default="10000000ugnot")
    ap.add_argument("--gas-wanted", type=int, default=500_000_000)
    ap.add_argument("--once", action="store_true")
    a = ap.parse_args()
    markets = [int(x) for x in a.markets.split(",")]
    log(f"watching markets {markets} on {a.realm}")
    while True:
        for m in markets:
            try:
                book = borrowers(a, m)
            except RuntimeError as e:
                log(f"market {m}: {e}; skipping this round")
                continue
            for addr in book:
                if liquidatable(a, m, addr):
                    liquidate(a, m, addr)
        if a.once:
            return
        time.sleep(a.interval)


if __name__ == "__main__":
    main()
