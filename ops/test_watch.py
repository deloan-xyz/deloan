#!/usr/bin/env python3
"""Offline checks for depthwatch.py's new oracle checks (no network, no keys).

    python3 ops/test_watch.py
"""
import os, sys, unittest

os.environ.setdefault("DRY_RUN", "1")
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import depthwatch as w  # noqa: E402


def reading(t, price=4.0, cex=None, liq=2_000_000_000_000_000, halt_new=()):
    return {"time": t, "height": 1, "tick": 0, "price_gns_per_gnot": price,
            "gnot_to_drop_7_4pct": 1, "gns_to_rise_8pct": 1,
            "safe_cap_m1_gns": 10**9, "safe_cap_m2_gnot": 10**9,
            "cardinality": 65535, "cardinality_next": 65535, "halted": False,
            "impl": w.POOL_IMPL, "unlocked": True, "liquidity": liq, "liquidity_mean": liq, "floor_suggest": 0,
            "halt_new": list(halt_new), "cex": cex if cex is not None else {"kraken": 0.058, "kucoin": 0.058}}


def keys(r):
    return sorted(k for k, _, _ in w.problems(r))


class CexChecks(unittest.TestCase):
    def setUp(self):
        w._STATE.clear()

    def at(self, t, **kw):
        r = reading(t, **kw)
        k = keys(r)
        w._STATE["cex_hist"] = r["_cex_hist"]
        return k

    def test_quiet_market(self):
        for i in range(8):
            self.assertEqual(self.at(900 * i), [])

    def test_exchanges_disagree(self):
        self.assertIn("cex_split", self.at(0, cex={"kraken": 0.058, "kucoin": 0.064}))
        self.assertNotIn("cex_split", self.at(900, cex={"kraken": 0.058}))  # one source: no comparison

    def test_crash_within_the_hour(self):
        self.at(0)
        self.assertEqual(self.at(1800, cex={"kraken": 0.045, "kucoin": 0.045}), [])  # under 45 min: no baseline yet
        self.assertIn("cex_crash", self.at(3600, price=3.2, cex={"kraken": 0.045, "kucoin": 0.045}))

    def test_pool_not_following(self):
        self.at(0)
        k = self.at(3600, price=4.02, cex={"kraken": 0.065, "kucoin": 0.065})  # +12% outside, +0.5% pool
        self.assertIn("pool_stale", k)
        self.assertNotIn("cex_crash", k)
        w._STATE.clear()
        self.at(0)
        self.assertEqual(self.at(3600, price=4.5, cex={"kraken": 0.065, "kucoin": 0.065}), [])  # pool followed

    def test_exchanges_down_is_not_a_problem(self):
        self.at(0)
        self.assertEqual(self.at(3600, cex={}), [])


class ChainChecks(unittest.TestCase):
    def setUp(self):
        w._STATE.clear()

    def test_new_halt_realm(self):
        self.assertIn("halt_new", keys(reading(0, halt_new=["gno.land/r/gnoswap/halt/v2"])))

    def test_liquidity_floor(self):
        old = w.MIN_LIQ
        try:
            w.MIN_LIQ = 1_600_000_000_000_000
            self.assertIn("below_floor", keys(reading(0, liq=1_500_000_000_000_000)))
            self.assertNotIn("below_floor", keys(reading(0, liq=1_700_000_000_000_000)))
        finally:
            w.MIN_LIQ = old


class AutoFreeze(unittest.TestCase):
    def test_off_without_key_or_launch(self):
        self.assertIsNone(w.freeze(None, "test"))

    def test_dry_run_freezes_the_right_markets(self):
        saved = (w.LAUNCHED, w.GUARDIAN_KEY, w.MARKETS_PKG)
        try:
            w.LAUNCHED, w.GUARDIAN_KEY, w.MARKETS_PKG = True, "guardian", "gno.land/r/x/markets"
            self.assertIn("froze market 1, 2", w.freeze(None, "cex_crash"))
            self.assertIn("froze market 2.", w.freeze(w.AUTO_FREEZE["depth_m2"], "depth_m2"))
        finally:
            w.LAUNCHED, w.GUARDIAN_KEY, w.MARKETS_PKG = saved


if __name__ == "__main__":
    unittest.main()
