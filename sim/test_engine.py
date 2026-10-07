"""The Python engine must reproduce the Gno engine exactly.

Golden values were produced by running p/market (Gno, mainnet toolchain) on
the same inputs on 2026-09-29. Run: python3 -m unittest sim/test_engine.py
"""
import unittest

from engine import FeeRate, Market, PRICE_SCALE, WAD, YEAR

PCT = WAD // 100


def fresh(now=1000):  # p/market fresh() creates the market at t=1000
    # Same as p/market market_test.gno params().
    cap = 1_000_000_000_000
    return Market(60 * PCT, 70 * PCT, 8 * PCT, 50 * PCT, 10 * PCT,
                  FeeRate(2 * PCT, 5 * PCT, 75 * PCT, 80 * PCT), cap, cap, cap, now)


def price(num, den):
    return num * PRICE_SCALE // den


P1 = price(1, 1)


class Golden(unittest.TestCase):
    def test_g1_fees_and_reserve(self):
        m = fresh()
        m.supply(0, "alice", 1_000_000_000)
        m.supply_collateral("bob", 10_000_000_000)
        m.borrow(0, "bob", 500_000_000, P1)
        m.accrue(YEAR)
        self.assertEqual(m.debt("bob"), 523013097)
        from engine import as_down
        self.assertEqual(as_down(m.pos["alice"][0], m.sa, m.ss), 1020711787)
        self.assertEqual(as_down(m.pos["treasury"][0], m.sa, m.ss), 2301308)
        self.assertEqual(m.ss, 1002254611955208)

    def test_g2_close_factor(self):
        m = fresh()
        m.supply(0, "alice", 1_000_000)
        m.supply_collateral("bob", 1000)
        m.borrow(0, "bob", 600, P1)
        self.assertEqual(m.liquidate(0, "bob", 600, price(83, 100)), (300, 390, 0))

    def test_g3_bad_debt(self):
        m = fresh()
        m.supply(0, "alice", 1_000_000)
        m.supply_collateral("bob", 1000)
        m.borrow(0, "bob", 600, P1)
        self.assertEqual(m.liquidate(0, "bob", 1 << 62, price(1, 4)), (232, 1000, 368))
        self.assertEqual(m.sa, 999632)

    def test_g4_full_liquidation_after_fees(self):
        m = fresh()
        m.supply(0, "alice", 300_000_000_000)
        m.supply_collateral("bob", 100_000_000_000)
        m.borrow(0, "bob", 190_000_000_000, price(40165, 10000))
        m.accrue(86400 * 45)
        self.assertEqual(m.liquidate(86400 * 45, "bob", 1 << 62, price(25, 10)),
                         (191213823523, 82604371761, 0))
        self.assertEqual(m.debt("bob"), 0)


if __name__ == "__main__":
    unittest.main()
