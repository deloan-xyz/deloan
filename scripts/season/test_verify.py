#!/usr/bin/env python3
"""Offline checks for verify.py (no indexer, no chain, nothing sent):
survivors come from the recorded price path, cancelled storms count for
nothing, indexer reads are paged, and nothing unchecked reaches a chain
expression or an Award.

    python3 scripts/season/test_verify.py
"""
import io, json, os, sys, types, unittest
from contextlib import redirect_stdout

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import verify  # noqa: E402

T0 = 1_800_000_000
P1 = "gno.land/r/g1x/deloan/testnet/tgns.TGNS:gno.land/r/gnoland/wugnot.wugnot:3000"
P2 = "gno.land/r/g1x/deloan/testnet/tusd.TUSD:gno.land/r/gnoland/wugnot.wugnot:3000"
M1, M2, M3 = "0000000001", "0000000002", "0000000003"
MARKETS = {M1: {"pool": P1, "min_debt": 40_000_000}, M2: {"pool": P1, "min_debt": 10_000_000},
           M3: {"pool": P2, "min_debt": 1_000_000}}
STORM = {"id": 1, "start": T0 + 1000, "end": T0 + 3000, "title": "first storm", "cancelled": False}
NOW = T0 + 10_000


def addr(c):
    return "g1" + c * 38


ALICE, BOB, CAROL, DAVE, ERIN, FRANK, GINA, LIAM = (addr(c) for c in "acdefghj")


def times_for(heights):
    return {h: T0 + 10 * h for h in heights}  # one block every 10 s


def borrow(h, who, market, amount):
    return (h, 0, "Borrow", {"market": market, "user": who, "assets": str(amount), "shares": "1"})


def repay(h, who, market, amount):
    return (h, 0, "Repay", {"market": market, "borrower": who, "payer": who, "assets": str(amount)})


def liquidate(h, who, market, by=LIAM):
    return (h, 1, "Liquidate", {"market": market, "borrower": who, "liquidator": by, "repaid": "1",
                                "seized": "1", "bad_debt": "0"})


EVENTS = sorted([
    borrow(50, ALICE, M1, 50_000_000),      # survives
    borrow(51, BOB, M1, 20_000_000),        # below market 1's minimum debt
    borrow(120, CAROL, M2, 15_000_000),     # opened after the price started moving
    borrow(52, DAVE, M2, 15_000_000), repay(200, DAVE, M2, 15_000_000),  # repaid before the last change
    borrow(53, ERIN, M2, 15_000_000), liquidate(280, ERIN, M2),          # liquidated in the window
    borrow(54, FRANK, M3, 5_000_000),       # its pool had no storm
    borrow(55, GINA, M2, 15_000_000), liquidate(310, GINA, M2),          # liquidated after the window
], key=lambda e: (e[0], e[1]))

STORM_PATH = [(10, 0, 0, "CreatePool", P1, -13905), (11, 0, 0, "CreatePool", P2, 26594),
              (110, 0, 0, "SetTick", P1, -14500), (150, 0, 0, "SetTick", P1, -19014),
              (250, 0, 0, "SetTick", P1, -13905)]


def decide(storms=(STORM,), calls=STORM_PATH, now=NOW, min_move=0.10):
    heights = [e[0] for e in EVENTS] + [c[0] for c in calls]
    return verify.decide(EVENTS, times_for(heights), list(storms), MARKETS, calls, now, min_move)


def survivors(awards):
    return sorted(a for a, b in awards.items() if "survivor" in b)


class Survivors(unittest.TestCase):
    def test_from_the_price_path(self):
        self.assertEqual(survivors(decide()), [ALICE, GINA])
        self.assertIn("40% price move", decide()[ALICE]["survivor"])

    def test_a_storm_that_never_moved_the_price_makes_none(self):
        self.assertEqual(survivors(decide(calls=STORM_PATH[:2])), [])

    def test_a_small_move_is_not_a_storm(self):
        small = STORM_PATH[:2] + [(110, 0, 0, "SetTick", P1, -14100), (250, 0, 0, "SetTick", P1, -13905)]
        self.assertEqual(survivors(decide(calls=small)), [])  # 2% < 10%
        self.assertEqual(survivors(decide(calls=small, min_move=0.01)), [ALICE, GINA])

    def test_cancelled_and_unfinished_storms_count_for_nothing(self):
        self.assertEqual(survivors(decide(storms=[dict(STORM, cancelled=True)])), [])
        self.assertEqual(survivors(decide(now=STORM["end"] - 1)), [])

    def test_no_known_price_before_the_storm(self):
        late = [c for c in STORM_PATH if c[3] == "SetTick"]
        self.assertEqual(survivors(decide(calls=late)), [])


class OtherBadges(unittest.TestCase):
    def test_liquidator_and_explorer(self):
        awards = decide()
        self.assertIn("liquidated", awards[LIAM]["liquidator"])
        explorer = [(i, 0, t, {"market": m, "user": ALICE, "borrower": ALICE, "payer": ALICE, "assets": "1"})
                    for i, (t, m) in enumerate([(t, m) for m in MARKETS for t in
                                                ("Supply", "SupplyCollateral", "Borrow", "Repay")], start=400)]
        heights = [e[0] for e in explorer]
        got = verify.decide(explorer, times_for(heights), [], MARKETS, [], NOW)
        self.assertIn("explorer", got[ALICE])


class Indexer(unittest.TestCase):
    def fake(self, rows, page_cap=None):
        """A tx-indexer over `rows` [(height, index)] honouring the cursor filters."""
        asked = []

        def run(url, q):
            asked.append(q)
            import re
            limit = int(re.search(r"limit: (\d+)", q).group(1))
            if page_cap:
                limit = min(limit, page_cap)
            eq = re.search(r"block_height: \{ eq: (\d+) \}, index: \{ gt: (\d+) \}", q)
            gt = re.search(r"block_height: \{ gt: (\d+) \}", q)
            if eq:
                sel = [r for r in rows if r[0] == int(eq.group(1)) and r[1] > int(eq.group(2))]
            else:
                sel = [r for r in rows if r[0] > int(gt.group(1))]
            return {"getTransactions": [{"block_height": h, "index": i} for h, i in sorted(sel)[:limit]] or None}
        return run, asked

    def test_paging_reads_everything_in_order(self):
        rows = [(h, i) for h in (5, 6, 9) for i in range(3)] + [(12, 0)]
        run, asked = self.fake(rows)
        got = verify.paged_transactions("x", "success: { eq: true }", "block_height index", run, page=2)
        self.assertEqual([(r["block_height"], r["index"]) for r in got], rows)
        run, _ = self.fake(rows, page_cap=1)  # an indexer that silently caps pages lower
        got = verify.paged_transactions("x", "success: { eq: true }", "block_height index", run, page=100)
        self.assertEqual(len(got), len(rows))

    def test_a_repeating_indexer_is_refused(self):
        def run(url, q):
            return {"getTransactions": [{"block_height": 5, "index": 0}]}
        with self.assertRaises(verify.VerifyError):
            verify.paged_transactions("x", "success: { eq: true }", "block_height index", run, page=2)

    def test_block_times_are_utc(self):
        self.assertEqual(verify.block_time("2026-09-28T00:56:04.346384734Z"), 1790556964)
        self.assertEqual(verify.block_time("2026-09-28T00:56:04Z"), 1790556964)
        for bad in ("2026-09-28 00:56:04", "2026-09-28T00:56:04+02:00", None):
            with self.assertRaises(verify.VerifyError):
                verify.block_time(bad)

    def test_pool_calls_are_read_from_messages(self):
        tx = {"block_height": 7, "index": 2, "messages": [
            {"route": "bank", "value": {}},
            {"route": "vm", "value": {"pkg_path": "gno.land/r/g1x/deloan/testnet/pool", "func": "SetTick",
                                      "args": [P1, "-14500"]}},
            {"route": "vm", "value": {"pkg_path": "gno.land/r/other/pool", "func": "SetTick", "args": [P1, "1"]}}]}

        def run(url, q):
            return {"getTransactions": [tx] if "gt: 0" in q else None}
        self.assertEqual(verify.pool_calls("x", "gno.land/r/g1x/deloan/testnet/pool", run),
                         [(7, 2, 1, "SetTick", P1, -14500)])


class Checks(unittest.TestCase):
    def test_reasons_are_cleaned(self):
        self.assertEqual(verify.clean_reason('held a loan "in" market 1\n\\ (storm) \x00'),
                         "held a loan in market 1 (storm)")
        self.assertEqual(len(verify.clean_reason("x" * 500)), 200)

    def test_username_check_is_strict(self):
        saved = verify.chain.qeval
        self.addCleanup(setattr, verify.chain, "qeval", saved)
        for text, want in (("(true bool)", True), ("(false bool)", False)):
            verify.chain.qeval = lambda rpc, expr, t=text: t
            self.assertEqual(verify.has_username("http://x", ALICE), want)
        verify.chain.qeval = lambda rpc, expr: "(nil *gno.land/r/sys/users.UserData)"
        with self.assertRaises(verify.chain.RPCError):
            verify.has_username("http://x", ALICE)


def go_string(doc):
    s = json.dumps(doc)
    return '("' + s.replace("\\", "\\\\").replace('"', '\\"') + '" string)'


class Run(unittest.TestCase):
    def test_only_checked_addresses_and_known_badges_go_out(self):
        bad = 'g1") || true || ("'
        asked = []

        def qeval(rpc, expr):
            asked.append(expr)
            if expr.endswith("SeasonJSON(0)"):
                return go_string({"finalized": False, "now": NOW, "usernameRequired": True,
                                  "storms": [STORM, dict(STORM, id=2, cancelled=True)]})
            if expr.endswith("MarketsJSON()"):
                return go_string([{"id": int(k), "oracle": {"pool": v["pool"]},
                                   "params": {"minDebt": str(v["min_debt"])}} for k, v in MARKETS.items()])
            if "ResolveAddress" in expr:
                return "(true bool)"
            if "BadgesOf" in expr:
                return '("survivor" string)' if ALICE in expr else '("" string)'
            raise AssertionError(expr)
        saved = (verify.chain.qeval, verify.market_events, verify.pool_calls, verify.block_times)
        self.addCleanup(self.restore, saved)
        verify.chain.qeval = qeval
        verify.market_events = lambda ix, m: EVENTS + [liquidate(400, BOB, M1, by=bad)]
        verify.pool_calls = lambda ix, p: STORM_PATH
        verify.block_times = lambda ix, hs: times_for(hs)
        a = types.SimpleNamespace(rpc="http://node", season="gno.land/r/g1x/deloan/testnet/season",
                                  markets="gno.land/r/g1x/deloan/markets", pool="gno.land/r/g1x/deloan/testnet/pool",
                                  indexer="http://ix", min_move=0.10, min_debt=None, require_username=False,
                                  award=False)
        out = io.StringIO()
        with redirect_stdout(out):
            self.assertEqual(verify.run(a), 0)
        text = out.getvalue()
        self.assertFalse(any(bad in e for e in asked))      # never in a chain expression
        self.assertIn("is not an address", text)
        self.assertIn(f"survivor   {GINA}", text)
        self.assertNotIn(f"survivor   {ALICE}", text)       # already holds it
        self.assertIn(f"liquidator {LIAM}", text)

    def test_an_unreadable_storm_stops_the_run(self):
        saved = verify.chain.qeval
        self.addCleanup(setattr, verify.chain, "qeval", saved)
        for storm in (dict(STORM, cancelled="no"), dict(STORM, end=None), "storm"):
            verify.chain.qeval = lambda rpc, expr, st=storm: go_string(
                {"finalized": False, "now": NOW, "usernameRequired": True, "storms": [st]})
            with self.assertRaises(verify.VerifyError):
                verify.run(types.SimpleNamespace(rpc="http://node", season="gno.land/r/g1x/deloan/testnet/season",
                                                 markets="gno.land/r/g1x/deloan/markets", min_debt=None))

    @staticmethod
    def restore(saved):
        verify.chain.qeval, verify.market_events, verify.pool_calls, verify.block_times = saved

    def test_missing_min_debt_is_an_error(self):
        saved = verify.chain.qeval
        self.addCleanup(setattr, verify.chain, "qeval", saved)
        verify.chain.qeval = lambda rpc, expr: go_string([{"id": 1, "oracle": {"pool": P1}, "params": {}}])
        with self.assertRaises(verify.VerifyError):
            verify.market_table("http://node", "gno.land/r/g1x/deloan/markets")
        self.assertEqual(verify.market_table("http://node", "gno.land/r/g1x/deloan/markets", 5)[M1]["min_debt"], 5)
        for doc in ({"id": 1}, ["x"], [{"id": "one", "oracle": {"pool": P1}, "params": {"minDebt": "1"}}]):
            verify.chain.qeval = lambda rpc, expr, d=doc: go_string(d)
            with self.assertRaises(verify.VerifyError):
                verify.market_table("http://node", "gno.land/r/g1x/deloan/markets")


if __name__ == "__main__":
    unittest.main()
