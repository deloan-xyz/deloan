#!/usr/bin/env python3
"""Decide testnet season badges from Deloan's on-chain events.

Anyone can run this against any gno tx-indexer and get the same answer: it
reads only the markets realm's own events (Supply, SupplyCollateral, Borrow,
Repay, Liquidate) plus the storm schedule published by the season realm.

  verify.py --indexer http://HOST:8546/graphql/query --rpc http://HOST:26657 \
            --markets gno.land/r/<ns>/deloan/markets \
            --season  gno.land/r/<ns>/deloan/testnet/season
  ... --award --keyhome DIR --key NAME --chainid onyx-1   # owner only: record new badges

Rules (published with the season):
  explorer   Supply, SupplyCollateral, Borrow and Repay (own debt) done, and
             activity in every market.
  survivor   An open loan of at least MIN_DEBT base units at a storm's start,
             not liquidated during the storm, still open at its end.
  liquidator At least one liquidation of someone else.
  bughunter  Awarded by hand after triage; this script never awards it.
Addresses count only with a registered gno.land username (r/sys/users) when
the season realm says so (usernameRequired, on by default), to blunt mass
farming with throwaway wallets; --require-username forces it on.
"""
import argparse, base64, json, os, subprocess, sys, urllib.request
from collections import defaultdict
from datetime import datetime

MIN_DEBT = 50_000_000  # 50 tokens (6 decimals): dust loans do not count as surviving a storm


def gql(url, query):
    req = urllib.request.Request(url, json.dumps({"query": query}).encode(), {"content-type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        out = json.load(r)
    if out.get("errors"):
        raise SystemExit(f"indexer error: {out['errors']}")
    return out["data"]


def qeval(rpc, expr):
    url = f"{rpc}/abci_query?path=%22vm/qeval%22&data=0x{expr.encode().hex()}"
    with urllib.request.urlopen(url, timeout=30) as r:
        base = json.load(r)["result"]["response"]["ResponseBase"]
    if base.get("Error"):
        raise SystemExit(f"query failed: {expr}: {base.get('Log')}")
    return base64.b64decode(base["Data"]).decode()


def gno_string(text):
    s = text[text.index('("') + 2: text.rindex('" string)')]
    return json.loads(f'"{s}"')


def market_events(indexer, markets):
    q = '{ getTransactions(where: { success: { eq: true }, response: { events: { GnoEvent: { pkg_path: { eq: "%s" } } } } }) ' \
        '{ block_height index response { events { ... on GnoEvent { type pkg_path attrs { key value } } } } } }' % markets
    out = []
    for tx in gql(indexer, q)["getTransactions"] or []:
        for e in tx["response"]["events"]:
            if e.get("pkg_path") == markets and e.get("type"):
                out.append((tx["block_height"], tx["index"], e["type"], {a["key"]: a["value"] for a in e["attrs"]}))
    out.sort(key=lambda x: (x[0], x[1]))
    return out


def block_times(indexer, heights):
    times = {}
    hs = sorted(set(heights))
    for i in range(0, len(hs), 50):
        ors = ",".join('{ height: { eq: %d } }' % h for h in hs[i:i + 50])
        for b in gql(indexer, '{ getBlocks(where: { _or: [%s] }) { height time } }' % ors)["getBlocks"] or []:
            t = b["time"].rstrip("Z")
            whole, _, frac = t.partition(".")
            times[b["height"]] = datetime.fromisoformat(whole).timestamp()
    return times


def decide(events, times, storms, market_ids):
    acts = defaultdict(set)
    markets_used = defaultdict(set)
    liquidator = {}
    debt = defaultdict(int)  # (borrower, market) -> approximate principal outstanding
    liquidated = defaultdict(list)  # borrower -> [time]
    open_at = {}  # (storm id) -> {(borrower, market): debt}
    storm_marks = sorted([(s["start"], "start", s["id"]) for s in storms] + [(s["end"], "end", s["id"]) for s in storms])
    snaps = {}
    mi = 0
    for h, _, typ, a in events:
        t = times.get(h, 0)
        while mi < len(storm_marks) and storm_marks[mi][0] <= t:
            snaps[(storm_marks[mi][2], storm_marks[mi][1])] = dict(debt)
            mi += 1
        m = a.get("market", "")
        if typ in ("Supply", "SupplyCollateral", "Borrow", "Withdraw", "WithdrawCollateral"):
            u = a["user"]
            acts[u].add(typ)
            markets_used[u].add(m)
            if typ == "Borrow":
                debt[(u, m)] += int(a["assets"])
        elif typ == "Repay":
            b, payer = a["borrower"], a["payer"]
            if b == payer:
                acts[b].add("Repay")
                markets_used[b].add(m)
            debt[(b, m)] = max(0, debt[(b, m)] - int(a["assets"]))
        elif typ == "Liquidate":
            b, liq = a["borrower"], a["liquidator"]
            if liq != b and liq not in liquidator:
                liquidator[liq] = f"liquidated {b} in market {int(m)} at height {h}"
            debt[(b, m)] = max(0, debt[(b, m)] - int(a["repaid"]) - int(a.get("bad_debt", "0")))
            liquidated[b].append(t)
    while mi < len(storm_marks):
        snaps[(storm_marks[mi][2], storm_marks[mi][1])] = dict(debt)
        mi += 1

    awards = defaultdict(dict)
    need = {"Supply", "SupplyCollateral", "Borrow", "Repay"}
    for u, done in acts.items():
        if need <= done and market_ids <= markets_used[u]:
            awards[u]["explorer"] = "supplied, posted collateral, borrowed and repaid in markets " + \
                ", ".join(str(int(x)) for x in sorted(market_ids))
    for u, why in liquidator.items():
        awards[u]["liquidator"] = why
    now = datetime.now().timestamp()
    for s in storms:
        if s["end"] > now:
            continue  # only finished storms count
        start, end = snaps.get((s["id"], "start"), {}), snaps.get((s["id"], "end"), {})
        for (b, m), d in start.items():
            if d < MIN_DEBT or end.get((b, m), 0) < MIN_DEBT:
                continue
            if any(s["start"] <= lt <= s["end"] for lt in liquidated[b]):
                continue
            awards[b].setdefault("survivor", f"held a loan in market {int(m)} through storm {s['id']} ({s['title']})")
    return awards


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--indexer", required=True)
    ap.add_argument("--rpc", required=True)
    ap.add_argument("--markets", required=True)
    ap.add_argument("--season", required=True)
    ap.add_argument("--require-username", action="store_true")
    ap.add_argument("--award", action="store_true")
    ap.add_argument("--keyhome"); ap.add_argument("--key"); ap.add_argument("--chainid")
    ap.add_argument("--gnokey", default=os.environ.get("DELOAN_GNOKEY", "gnokey"))
    a = ap.parse_args()

    season = json.loads(gno_string(qeval(a.rpc, f"{a.season}.SeasonJSON(0)")))
    if season["finalized"]:
        sys.exit("season is finalized; nothing to do")
    market_ids = {m["id"] for m in json.loads(gno_string(qeval(a.rpc, f"{a.markets}.MarketsJSON()")))}
    market_ids = {str(i).zfill(10) for i in market_ids}
    events = market_events(a.indexer, a.markets)
    times = block_times(a.indexer, [e[0] for e in events])
    awards = decide(events, times, season["storms"], market_ids)

    todo = []
    for addr in sorted(awards):
        held = set(filter(None, gno_string(qeval(a.rpc, f'{a.season}.BadgesOf("{addr}")')).split(",")))
        if (a.require_username or season.get("usernameRequired")) and \
                "nil" in qeval(a.rpc, f'gno.land/r/sys/users.ResolveAddress("{addr}")'):
            continue
        for badge, why in awards[addr].items():
            if badge not in held:
                todo.append((addr, badge, why))
    print(f"{len(events)} market events, {len(awards)} qualifying addresses, {len(todo)} new badges")
    for addr, badge, why in todo:
        print(f"  {badge:<10} {addr}  {why}")
    if not a.award:
        return
    for addr, badge, why in todo:
        cmd = [a.gnokey, "maketx", "call", "-pkgpath", a.season, "-func", "Award", "-args", addr, "-args", badge,
               "-args", why, "-gas-fee", "2000000ugnot", "-gas-wanted", "50000000", "-broadcast",
               "-chainid", a.chainid, "-remote", a.rpc.replace("http://", "tcp://") if a.rpc.startswith("http://127") else a.rpc,
               "-home", a.keyhome, "-insecure-password-stdin", a.key]
        r = subprocess.run(cmd, input=os.environ.get("DELOAN_KEY_PASSWORD", "") + "\n", capture_output=True, text=True)
        print(("awarded " if "OK!" in r.stdout else "FAILED  ") + f"{badge} {addr}")


if __name__ == "__main__":
    main()
