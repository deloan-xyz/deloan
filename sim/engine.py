"""Integer port of p/market for simulation.

Mirrors p/market/market.gno operation by operation (same rounding, same
virtual shares, same Taylor accrual) so simulated outcomes are what the
chain would compute. Cross-checked against golden values produced by the Gno
engine itself (tests in test_engine.py). If market.gno changes, this must
change with it.
"""
WAD = 10 ** 18
PRICE_SCALE = 10 ** 36
VS, VA = 10 ** 6, 1
YEAR = 365 * 24 * 3600
FULL_LIQ_HF = 950_000_000_000_000_000


def mdd(x, y, d):
    return x * y // d


def mdu(x, y, d):
    return -(-x * y // d)


def taylor(rate, dt):
    first = rate * dt
    second = mdd(first, first, 2 * WAD)
    third = mdd(second, first, 3 * WAD)
    return first + second + third


def sh_down(a, ta, ts): return mdd(a, ts + VS, ta + VA)
def sh_up(a, ta, ts): return mdu(a, ts + VS, ta + VA)
def as_down(s, ta, ts): return mdd(s, ta + VA, ts + VS)
def as_up(s, ta, ts): return mdu(s, ta + VA, ts + VS)


class Refused(Exception):
    pass


class IRM:
    def __init__(self, base, slope1, slope2, kink):
        self.base, self.s1, self.s2, self.kink = base, slope1, slope2, kink

    def util(self, sup, bor):
        return 0 if sup == 0 else min(mdd(bor, WAD, sup), WAD)

    def annual(self, u):
        if u <= self.kink:
            return self.base + mdd(u, self.s1, WAD)
        return self.base + mdd(self.kink, self.s1, WAD) + mdd(u - self.kink, self.s2, WAD)

    def rate(self, sup, bor):
        return self.annual(self.util(sup, bor)) // YEAR


class Market:
    def __init__(self, max_ltv, lltv, bonus, close, reserve, irm, supply_cap, borrow_cap, coll_cap, now=0):
        self.max_ltv, self.lltv, self.bonus, self.close, self.reserve = max_ltv, lltv, bonus, close, reserve
        self.irm = irm
        self.supply_cap, self.borrow_cap, self.coll_cap = supply_cap, borrow_cap, coll_cap
        self.sa = self.ss = self.ba = self.bs = self.coll = 0
        self.last = now
        self.rem = 0  # WAD-scaled interest fraction carried forward (market.gno InterestRemainder)
        self.pos = {}  # addr -> [supply_shares, borrow_shares, collateral]

    def p(self, a):
        return self.pos.setdefault(a, [0, 0, 0])

    def prune(self, a):
        if a in self.pos and self.pos[a] == [0, 0, 0]:
            del self.pos[a]

    def accrue(self, now):
        if now <= self.last:
            return
        dt, self.last = now - self.last, now
        if self.ba == 0:
            return
        scaled = self.ba * taylor(self.irm.rate(self.sa, self.ba), dt) + self.rem
        interest, self.rem = scaled // WAD, scaled % WAD
        if interest == 0:
            return
        self.ba += interest
        self.sa += interest
        if self.reserve == 0:
            return
        fee = mdd(interest, self.reserve, WAD)
        fs = sh_down(fee, self.sa - fee, self.ss)
        if fs:
            self.p("treasury")[0] += fs
            self.ss += fs

    def debt(self, a):
        return as_up(self.pos.get(a, [0, 0, 0])[1], self.ba, self.bs)

    def cval(self, a, price):
        return mdd(self.pos.get(a, [0, 0, 0])[2], price, PRICE_SCALE)

    def within(self, a, price, limit, ba=None, bs=None):
        pos = self.pos.get(a, [0, 0, 0])
        if pos[1] == 0:
            return True
        ba = self.ba if ba is None else ba
        bs = self.bs if bs is None else bs
        return as_up(pos[1], ba, bs) <= mdd(mdd(pos[2], price, PRICE_SCALE), limit, WAD)

    def hf(self, a, price):
        d = self.debt(a)
        return float("inf") if d == 0 else mdd(mdd(self.cval(a, price), self.lltv, WAD), WAD, d) / WAD

    def supply(self, now, a, assets):
        self.accrue(now)
        s = sh_down(assets, self.sa, self.ss)
        if s == 0:
            raise Refused("zero shares")
        if self.sa + assets > self.supply_cap:
            raise Refused("supply cap")
        self.sa += assets; self.ss += s; self.p(a)[0] += s
        return s

    def supply_collateral(self, a, amt):
        if self.coll + amt > self.coll_cap:
            raise Refused("collateral cap")
        self.coll += amt; self.p(a)[2] += amt

    def borrow(self, now, a, assets, price):
        self.accrue(now)
        pos = self.pos.get(a)
        if not pos or pos[2] == 0:
            raise Refused("no collateral")
        s = sh_up(assets, self.ba, self.bs)
        nba, nbs = self.ba + assets, self.bs + s
        if nba > self.borrow_cap:
            raise Refused("borrow cap")
        if nba > self.sa:
            raise Refused("liquidity")
        pos[1] += s
        if not self.within(a, price, self.max_ltv, nba, nbs):
            pos[1] -= s
            raise Refused("unhealthy")
        self.ba, self.bs = nba, nbs
        return s

    def max_borrow(self, a, price):
        """Largest borrow the MaxLTV check would accept (ignoring caps)."""
        pos = self.pos.get(a, [0, 0, 0])
        limit = mdd(mdd(pos[2], price, PRICE_SCALE), self.max_ltv, WAD)
        return max(0, limit - self.debt(a) - 2)

    def repay(self, now, a, assets):
        self.accrue(now)
        pos = self.pos.get(a)
        if not pos or pos[1] == 0:
            raise Refused("no position")
        d = as_up(pos[1], self.ba, self.bs)
        if assets >= d:
            s, assets = pos[1], d
        else:
            s = sh_down(assets, self.ba, self.bs)
        pos[1] -= s; self.bs -= s; self.ba = max(0, self.ba - assets)
        self.prune(a)
        return assets

    def liquidatable(self, a, price):
        pos = self.pos.get(a)
        return bool(pos and pos[1]) and not self.within(a, price, self.lltv)

    def liquidate(self, now, a, assets, price):
        """Returns (repaid, seized, bad_debt)."""
        self.accrue(now)
        pos = self.pos.get(a)
        if not pos or pos[1] == 0:
            raise Refused("no position")
        if self.within(a, price, self.lltv):
            raise Refused("healthy")
        debt = as_up(pos[1], self.ba, self.bs)
        hf = mdd(mdd(self.cval(a, price), self.lltv, WAD), WAD, debt)
        max_repay = debt if hf < FULL_LIQ_HF else mdu(debt, self.close, WAD)
        offered = assets
        assets = min(assets, max_repay)
        bonus = WAD + self.bonus
        s = min(sh_down(assets, self.ba, self.bs), pos[1])
        repaid = as_up(s, self.ba, self.bs)
        seized = mdd(mdd(repaid, bonus, WAD), PRICE_SCALE, price)
        full = max_repay == debt
        exhausted = seized > pos[2]
        indivisible = seized == 0 and pos[2] > 0
        if exhausted or indivisible:
            seized = pos[2] if exhausted else 1
            need = mdu(mdu(seized, price, PRICE_SCALE), WAD, bonus)
            s = min(sh_up(need, self.ba, self.bs), pos[1])
            repaid = as_up(s, self.ba, self.bs)
            limit = offered if indivisible else assets
            if repaid > limit:
                s = min(sh_down(limit, self.ba, self.bs), s)
                repaid = as_up(s, self.ba, self.bs)
                seized = min(mdd(mdd(repaid, bonus, WAD), PRICE_SCALE, price), seized)
        if s == 0 or seized == 0:
            raise Refused("too small")
        pos[1] -= s; self.bs -= s; self.ba = max(0, self.ba - repaid)
        pos[2] -= seized; self.coll -= seized
        bad = 0
        if pos[2] == 0 and pos[1] > 0:
            bad = min(as_up(pos[1], self.ba, self.bs), self.ba)
            self.ba -= bad; self.sa = max(0, self.sa - bad); self.bs -= pos[1]; pos[1] = 0
        self.prune(a)
        return repaid, seized, bad


def price_from_float(p):
    """Loan units per collateral unit (both 6-decimal tokens here) -> 1e36 scale."""
    return int(p * 1e18) * 10 ** 18
