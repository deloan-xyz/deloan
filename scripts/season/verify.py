#!/usr/bin/env python3
"""Decide testnet season badges from Deloan's on-chain records.

Anyone can run this against any gno tx-indexer and get the same answer: it
reads only the markets realm's own events (Supply, SupplyCollateral, Borrow,
Repay, Liquidate), the stand-in pool's price changes (successful CreatePool
and SetTick calls, the storms' recorded price path) and the storm schedule
published by the season realm. Every indexer read is paged with a
(height, index) cursor, so no limit on one answer can cut the record short.

  verify.py --indexer http://HOST:8546/graphql/query --rpc http://HOST:26657 \\
            --markets gno.land/r/<ns>/deloan/markets \\
            --season  gno.land/r/<ns>/deloan/testnet/season
  ... --award --keyhome DIR --key NAME --chainid onyx-1   # owner only: record new badges

Rules (published with the season):
  explorer   Supply, SupplyCollateral, Borrow and Repay (own debt) done, and
             activity in every market.
  survivor   A storm moved the price of a market's pool by at least
             --min-move (10%) within the storm's announced window; the
             account had a loan in that market of at least the market's
             minimum debt from before the first price change to the last
             one, and was not liquidated from the first change to the end of
             the window. A storm that never moved the price makes no
             survivors, and cancelled storms count for nothing.
  liquidator At least one liquidation of someone else.
  bughunter  Awarded by hand after triage; this script never awards it.
Addresses count only with a registered gno.land username (r/sys/users) when
the season realm says so (usernameRequired, on by default), to blunt mass
farming with throwaway wallets; --require-username forces it on.

The survivor threshold is each market's own minimum debt (params.minDebt,
--min-debt overrides it): the faucets hand out far less than when a flat 50
tokens was chosen, and the minimum already rules out dust positions.
"""
import argparse, json, math, os, re, subprocess, sys, urllib.request
from collections import defaultdict
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "sim"))
import chain  # noqa: E402

ADDR_RE = re.compile(r"^g1[02-9ac-hj-np-z]{38}$")
REALM_RE = re.compile(r"^gno\.land/r/[a-z0-9_]+(/[a-z0-9_]+)*$")
AWARDABLE = ("explorer", "survivor", "liquidator")  # bughunter is awarded by hand only
PAGE = 200
TIMES_BATCH = 50
MAX_RESPONSE = 32 << 20


class VerifyError(Exception):
    pass


def gql(url, query):
    req = urllib.request.Request(url, json.dumps({"query": query}).encode(), {"content-type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=60) as r:
            body = r.read(MAX_RESPONSE + 1)
    except OSError as e:
        raise VerifyError(f"indexer: {type(e).__name__}: {e}")
    if len(body) > MAX_RESPONSE:
        raise VerifyError("indexer answer too large")
    try:
        out = json.loads(body)
    except ValueError:
        raise VerifyError("indexer answer is not JSON")
    if out.get("errors"):
        raise VerifyError(f"indexer error: {str(out['errors'])[:300]}")
    return out["data"]


def paged_transactions(indexer, where, fields, run=gql, page=PAGE):
    """Every transaction matching `where` (AND-only filter fields), in
    (height, index) order. Pages go by cursor: the rest of the last block
    seen (index above the last one), then the blocks above it, until an
    empty page. Raises if an answer repeats, goes backwards or strays."""
    out, last = [], (0, -1)

    def fetch(cursor, height=None):
        nonlocal last
        q = "{ getTransactions(where: { %s, %s }, order: { heightAndIndex: ASC }, limit: %d) { %s } }" % (
            where, cursor, page, fields)
        rows = run(indexer, q)["getTransactions"] or []
        for r in rows:
            pos = (r["block_height"], r["index"])
            if pos <= last or (height is not None and pos[0] != height):
                raise VerifyError(f"indexer answered {pos} after {last}: out of order, repeated or off the page")
            last = pos
        return rows

    rows = fetch("block_height: { gt: 0 }")
    while rows:
        out += rows
        h = last[0]
        while True:  # the rest of block h
            rest = fetch("block_height: { eq: %d }, index: { gt: %d }" % (h, last[1]), height=h)
            if not rest:
                break
            out += rest
        rows = fetch("block_height: { gt: %d }" % h)
    return out


def market_events(indexer, markets, run=gql):
    where = 'success: { eq: true }, response: { events: { GnoEvent: { pkg_path: { eq: "%s" } } } }' % markets
    fields = "block_height index response { events { ... on GnoEvent { type pkg_path attrs { key value } } } }"
    out = []
    for tx in paged_transactions(indexer, where, fields, run):
        for e in (tx.get("response") or {}).get("events") or []:
            if e.get("pkg_path") == markets and e.get("type"):
                out.append((tx["block_height"], tx["index"], e["type"], {a["key"]: a["value"] for a in e["attrs"]}))
    return out


def pool_calls(indexer, pool, run=gql):
    """[(height, index, message, func, pool path, tick)] for every successful
    CreatePool and SetTick call on the stand-in pool realm, in chain order."""
    where = 'success: { eq: true }, messages: { route: { eq: "vm" }, value: { MsgCall: { pkg_path: { eq: "%s" } } } }' % pool
    fields = "block_height index messages { route value { ... on MsgCall { pkg_path func args } } }"
    out = []
    for tx in paged_transactions(indexer, where, fields, run):
        for j, msg in enumerate(tx.get("messages") or []):
            v = msg.get("value") or {}
            if msg.get("route") != "vm" or v.get("pkg_path") != pool or v.get("func") not in ("CreatePool", "SetTick"):
                continue
            args = v.get("args") or []
            if len(args) != 2 or not re.fullmatch(r"-?\d+", args[1]):
                raise VerifyError(f"unreadable {v.get('func')} call at height {tx['block_height']}: {args!r}")
            out.append((tx["block_height"], tx["index"], j, v["func"], args[0], int(args[1])))
    return out


def block_time(text):
    """Unix seconds (UTC, whole seconds as the chain's time.Now().Unix())."""
    m = re.fullmatch(r"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(\.\d+)?Z", text or "")
    if not m:
        raise VerifyError(f"unreadable block time {text!r}")
    return int(datetime.strptime(m.group(1), "%Y-%m-%dT%H:%M:%S").replace(tzinfo=timezone.utc).timestamp())


def block_times(indexer, heights, run=gql):
    times = {}
    hs = sorted(set(heights))
    for i in range(0, len(hs), TIMES_BATCH):
        batch = hs[i:i + TIMES_BATCH]
        ors = ",".join("{ height: { eq: %d } }" % h for h in batch)
        q = "{ getBlocks(where: { _or: [%s] }, limit: %d) { height time } }" % (ors, len(batch))
        for b in run(indexer, q)["getBlocks"] or []:
            times[b["height"]] = block_time(b["time"])
    missing = [h for h in hs if h not in times]
    if missing:
        raise VerifyError(f"the indexer has no time for blocks {missing[:5]}")
    return times


def replay(events, upto, inclusive):
    """Approximate principal outstanding per (borrower, market) after the
    events before `upto` (a (height, index) position; at it too if inclusive)."""
    debt = defaultdict(int)
    for h, i, typ, a in events:
        if (h, i) > upto or ((h, i) == upto and not inclusive):
            break
        m = a.get("market", "")
        if typ == "Borrow":
            debt[(a["user"], m)] += int(a["assets"])
        elif typ == "Repay":
            debt[(a["borrower"], m)] = max(0, debt[(a["borrower"], m)] - int(a["assets"]))
        elif typ == "Liquidate":
            b = a["borrower"]
            debt[(b, m)] = max(0, debt[(b, m)] - int(a["repaid"]) - int(a.get("bad_debt", "0")))
    return debt


def price_path(calls, times, pool_path, start, end):
    """(starting tick, the changes inside [start, end]) of one pool, or None
    when no price is known for it before `start`."""
    mine = [c for c in calls if c[4] == pool_path]
    before = [c for c in mine if times[c[0]] < start]
    if not before:
        return None
    return before[-1][5], [c for c in mine if start <= times[c[0]] <= end]


def decide(events, times, storms, markets, calls, now, min_move=0.10):
    """{address: {badge: reason}}. `markets` maps the 10-digit market key of
    the events to {"pool": oracle pool path, "min_debt": base units}."""
    acts = defaultdict(set)
    markets_used = defaultdict(set)
    liquidator = {}
    liquidated = defaultdict(list)  # borrower -> [time]
    for h, _, typ, a in events:
        m = a.get("market", "")
        if typ in ("Supply", "SupplyCollateral", "Borrow", "Withdraw", "WithdrawCollateral"):
            acts[a["user"]].add(typ)
            markets_used[a["user"]].add(m)
        elif typ == "Repay":
            if a["borrower"] == a["payer"]:
                acts[a["borrower"]].add("Repay")
                markets_used[a["borrower"]].add(m)
        elif typ == "Liquidate":
            b, liq = a["borrower"], a["liquidator"]
            if liq != b and liq not in liquidator:
                liquidator[liq] = f"liquidated {b} in market {int(m)} at height {h}"
            liquidated[b].append(times[h])

    awards = defaultdict(dict)
    need = {"Supply", "SupplyCollateral", "Borrow", "Repay"}
    for u, done in acts.items():
        if need <= done and set(markets) <= markets_used[u]:
            awards[u]["explorer"] = "supplied, posted collateral, borrowed and repaid in markets " + \
                ", ".join(str(int(x)) for x in sorted(markets))
    for u, why in liquidator.items():
        awards[u]["liquidator"] = why

    for s in storms:
        if s.get("cancelled") or s["end"] > now:
            continue  # cancelled storms count for nothing; only finished ones count
        for m, info in sorted(markets.items()):
            path = price_path(calls, times, info["pool"], s["start"], s["end"])
            if not path:
                continue
            base, inside = path
            moved = [c for c in inside if c[5] != base]
            if not moved:
                continue
            depth = max(abs(1.0001 ** (c[5] - base) - 1) for c in inside)
            if depth < min_move:
                continue
            first, last = moved[0][:2], inside[-1][:2]
            before, after = replay(events, first, False), replay(events, last, True)
            hit_from = times[moved[0][0]]
            for (b, mk), d in sorted(before.items()):
                if mk != m or d < info["min_debt"] or after.get((b, mk), 0) < info["min_debt"]:
                    continue
                if any(hit_from <= t <= s["end"] for t in liquidated[b]):
                    continue
                awards[b].setdefault("survivor", f"held a loan in market {int(m)} through storm {s['id']} "
                                                 f"({s.get('title', '')}), a {depth:.0%} price move")
    return awards


def clean_reason(text, limit=200):
    """Plain printable text for an Award reason: no quotes, backslashes or
    control characters, single spaces, at most `limit` characters."""
    t = re.sub(r"[^A-Za-z0-9 .,:;()#%/+=_-]", "", text)
    return re.sub(r"\s+", " ", t).strip()[:limit]


def read_json(rpc, expr):
    try:
        return json.loads(chain.qeval_string(chain.qeval(rpc, expr)))
    except ValueError as e:
        raise VerifyError(f"{expr}: {e}")


def has_username(rpc, addr):
    """True if r/sys/users resolves `addr` (nil answers False; anything
    unreadable raises, so a failed check never counts as registered)."""
    return chain.first_bool(chain.qeval(rpc, f'gno.land/r/sys/users.ResolveAddress("{addr}") != nil'))


def badges_of(rpc, season, addr):
    try:
        text = chain.qeval_string(chain.qeval(rpc, f'{season}.BadgesOf("{addr}")'))
    except ValueError as e:
        raise VerifyError(f"BadgesOf {addr}: {e}")
    held = set(filter(None, text.split(",")))
    if not all(re.fullmatch(r"[a-z]+", b) for b in held):
        raise VerifyError(f"BadgesOf {addr}: unexpected answer {text[:100]!r}")
    return held


def season_doc(rpc, season):
    """SeasonJSON, checked: anything unexpected stops the run."""
    doc = read_json(rpc, f"{season}.SeasonJSON(0)")
    try:
        ok = isinstance(doc["finalized"], bool) and isinstance(doc["now"], int) and isinstance(doc["storms"], list)
        for s in doc["storms"]:
            ok = ok and isinstance(s.get("cancelled", False), bool) and \
                all(isinstance(s.get(k), int) for k in ("id", "start", "end"))
    except (KeyError, TypeError, AttributeError):
        ok = False
    if not ok:
        raise VerifyError(f"unreadable SeasonJSON: {json.dumps(doc)[:200]}")
    return doc


def market_table(rpc, markets, min_debt=None):
    table = {}
    try:
        for m in read_json(rpc, f"{markets}.MarketsJSON()"):
            key = str(int(m["id"])).zfill(10)
            md = min_debt if min_debt is not None else (m.get("params") or {}).get("minDebt")
            if md is None:
                raise VerifyError(f"market {m['id']} has no params.minDebt in MarketsJSON; pass --min-debt")
            table[key] = {"pool": str(m["oracle"]["pool"]), "min_debt": int(str(md))}
    except (KeyError, TypeError, ValueError, AttributeError) as e:
        raise VerifyError(f"unreadable MarketsJSON: {e!r}")
    return table


def main(argv=None):
    ap = argparse.ArgumentParser()
    ap.add_argument("--indexer", required=True)
    ap.add_argument("--rpc", required=True, help="http(s) RPC of a node")
    ap.add_argument("--markets", required=True)
    ap.add_argument("--season", required=True)
    ap.add_argument("--pool", help="the stand-in pool realm (default: testnet/pool beside the markets)")
    ap.add_argument("--min-move", type=float, default=0.10, help="smallest price move that makes a storm")
    ap.add_argument("--min-debt", type=int, help="survivor threshold for every market (default: each market's minDebt)")
    ap.add_argument("--require-username", action="store_true")
    ap.add_argument("--award", action="store_true")
    ap.add_argument("--keyhome"); ap.add_argument("--key"); ap.add_argument("--chainid")
    ap.add_argument("--gas-wanted", type=int, default=50_000_000)
    ap.add_argument("--gnokey", default=os.environ.get("DELOAN_GNOKEY", "gnokey"))
    a = ap.parse_args(argv)
    a.pool = a.pool or a.markets.rsplit("/", 1)[0] + "/testnet/pool"
    for name in ("markets", "season", "pool"):
        if not REALM_RE.match(getattr(a, name)):
            ap.error(f"--{name} is not a realm path")
    if a.award and not (a.keyhome and a.key and a.chainid):
        ap.error("--award needs --keyhome, --key and --chainid")
    try:
        return run(a)
    except (VerifyError, chain.RPCError) as e:
        print(f"STOP: {e}", file=sys.stderr)
        return 1


def run(a):
    rpc = a.rpc.rstrip("/")
    season = season_doc(rpc, a.season)
    if season["finalized"]:
        print("season is finalized; nothing to do")
        return 0
    markets = market_table(rpc, a.markets, a.min_debt)
    storms = [s for s in season["storms"] if not s.get("cancelled", False)]
    events = market_events(a.indexer, a.markets)
    calls = pool_calls(a.indexer, a.pool)
    times = block_times(a.indexer, [e[0] for e in events] + [c[0] for c in calls])
    awards = decide(events, times, storms, markets, calls, season["now"], a.min_move)

    todo, bad = [], []
    need_name = a.require_username or season.get("usernameRequired")
    for addr in sorted(awards):
        if not ADDR_RE.match(addr):
            bad.append(addr)
            continue
        if need_name and not has_username(rpc, addr):
            continue
        held = badges_of(rpc, a.season, addr)
        for badge, why in awards[addr].items():
            if badge in AWARDABLE and badge not in held:
                todo.append((addr, badge, clean_reason(why)))
    print(f"{len(events)} market events, {len(calls)} pool price changes, {len(awards)} qualifying addresses, "
          f"{len(todo)} new badges")
    for addr in bad:
        print(f"  skipped: {addr[:60]!r} is not an address")
    for addr, badge, why in todo:
        print(f"  {badge:<10} {addr}  {why}")
    if not a.award:
        return 0
    fee = f"{chain.fee_for(a.gas_wanted, chain.gas_price(rpc))}ugnot"
    remote = a.rpc.replace("http://", "tcp://") if a.rpc.startswith("http://127") else a.rpc
    failed = 0
    for addr, badge, why in todo:
        cmd = [a.gnokey, "maketx", "call", "-pkgpath", a.season, "-func", "Award", "-args", addr, "-args", badge,
               "-args", why, "-gas-fee", fee, "-gas-wanted", str(a.gas_wanted), "-broadcast",
               "-chainid", a.chainid, "-remote", remote, "-home", a.keyhome, "-insecure-password-stdin", a.key]
        try:
            r = subprocess.run(cmd, input=os.environ.get("DELOAN_KEY_PASSWORD", "") + "\n",
                               capture_output=True, text=True, timeout=120)
            ok = r.returncode == 0 and re.search(r"^OK!$", r.stdout, re.M)
        except subprocess.TimeoutExpired:
            ok = False
        failed += not ok
        print(("awarded " if ok else "FAILED  ") + f"{badge} {addr}")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
