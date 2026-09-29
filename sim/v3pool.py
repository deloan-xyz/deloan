"""Uniswap V3 / GnoSwap concentrated-liquidity pool model for risk simulation.

Exact integer maths is not needed here: the questions are "how far does the
price move if X is sold" and "what does a liquidator get for it", where float
precision is far below the effects measured. The model is validated against
a real GnoSwap swap (see validate()).

Conventions follow the pool: token0 = wugnot (GNOT), token1 = GNS,
price = token1 per token0 = 1.0001^tick, sqrt price in plain floats (not X96).
"""
import bisect, copy, json, math

Q96 = 2 ** 96

# GnoSwap's router takes 15 bps of the OUTPUT on top of the pool's fee tier
# (mainnet router render, 2026-09-29). Liquidators swap through the router.
ROUTER_FEE = 0.0015


def tick_to_sqrt(t):
    return 1.0001 ** (t / 2)


def sqrt_to_tick(s):
    return math.floor(math.log(s * s) / math.log(1.0001))


class Pool:
    def __init__(self, sqrt_price, liquidity, ticks, fee=0.003):
        """ticks: {tick: liquidityNet}; liquidity: active L at sqrt_price."""
        self.s = float(sqrt_price)
        self.L = float(liquidity)
        self.fee = fee
        self.ticks = sorted(ticks)
        self.net = {t: float(n) for t, n in ticks.items()}

    @classmethod
    def from_snapshot(cls, path, liquidity_scale=1.0):
        return cls.from_dict(json.load(open(path)), liquidity_scale)

    @classmethod
    def from_dict(cls, d, liquidity_scale=1.0):
        ticks = {t["tick"]: int(t["liquidityNet"]) * liquidity_scale for t in d["ticks"]}
        return cls(int(d["sqrtPriceX96"]) / Q96, int(d["liquidity"]) * liquidity_scale, ticks)

    @classmethod
    def full_range(cls, tick, liquidity, fee=0.003):
        return cls(tick_to_sqrt(tick), liquidity, {-887220: liquidity, 887220: -liquidity}, fee)

    def copy(self):
        return copy.deepcopy(self)

    @property
    def price(self):
        return self.s * self.s

    @property
    def tick(self):
        return sqrt_to_tick(self.s)

    def sell0(self, amount_in):
        """Sell token0 (GNOT) for token1 (GNS). Price falls. Returns token1 out."""
        rem = amount_in * (1 - self.fee)
        out = 0.0
        while rem > 0:
            i = bisect.bisect_right(self.ticks, self.tick) - 1
            if i < 0:
                break  # ran out of liquidity
            nxt = self.ticks[i]
            s_next = tick_to_sqrt(nxt)
            if self.L > 0:
                # token0 needed to move from s down to s_next: L*(1/s_next - 1/s)
                need = self.L * (1 / s_next - 1 / self.s)
                if rem < need:
                    s_new = 1 / (1 / self.s + rem / self.L)
                    out += self.L * (self.s - s_new)
                    self.s = s_new
                    rem = 0
                    break
                out += self.L * (self.s - s_next)
                rem -= need
            self.s = s_next * (1 - 1e-12)  # step just below the boundary
            self.L -= self.net[nxt]         # crossing downward removes liquidityNet
        return out

    def sell1(self, amount_in):
        """Sell token1 (GNS) for token0 (GNOT). Price rises. Returns token0 out."""
        rem = amount_in * (1 - self.fee)
        out = 0.0
        while rem > 0:
            i = bisect.bisect_right(self.ticks, self.tick)
            if i >= len(self.ticks):
                break
            nxt = self.ticks[i]
            s_next = tick_to_sqrt(nxt)
            if self.L > 0:
                need = self.L * (s_next - self.s)
                if rem < need:
                    s_new = self.s + rem / self.L
                    out += self.L * (1 / self.s - 1 / s_new)
                    self.s = s_new
                    rem = 0
                    break
                out += self.L * (1 / self.s - 1 / s_next)
                rem -= need
            self.s = s_next * (1 + 1e-12)
            self.L += self.net[nxt]         # crossing upward adds liquidityNet
        return out

    def token0_to_move_price(self, factor):
        """GNOT that must be sold to move the price to price*factor (factor < 1)."""
        target = self.s * math.sqrt(factor)
        p = self.copy()
        lo, hi = 0.0, 1.0
        while True:
            q = p.copy(); q.sell0(hi)
            if q.s <= target or hi > 1e18:
                break
            hi *= 2
        for _ in range(80):
            mid = (lo + hi) / 2
            q = p.copy(); q.sell0(mid)
            lo, hi = (lo, mid) if q.s <= target else (mid, hi)
        return hi

    def token1_to_move_price(self, factor):
        """GNS that must be sold to move the price to price*factor (factor > 1)."""
        target = self.s * math.sqrt(factor)
        lo, hi = 0.0, 1.0
        while True:
            q = self.copy(); q.sell1(hi)
            if q.s >= target or hi > 1e18:
                break
            hi *= 2
        for _ in range(80):
            mid = (lo + hi) / 2
            q = self.copy(); q.sell1(mid)
            lo, hi = (lo, mid) if q.s >= target else (mid, hi)
        return hi


def validate():
    """The local rehearsal on real GnoSwap: full-range L=6985538543926 at tick
    13905, sell 900e9 wugnot -> 2861915587955 GNS out, tick 9323."""
    p = Pool.full_range(13905, 6985538543926)
    p.s = 158784361180581018192678653503 / Q96  # exact sqrt at 13905, as created
    out = p.sell0(900_000_000_000) * (1 - ROUTER_FEE)
    return out, p.tick


if __name__ == "__main__":
    out, tick = validate()
    print(f"model: out={out:.0f} tick={tick}   GnoSwap: out=2861915587955 tick=9323")
