"""Deloan Phase 0 risk scenarios on the real gnoland-1 wugnot/GNS pool.

Two markets share one pool (token0 = GNOT, token1 = GNS):
  m1: lend GNS, collateral GNOT   (hurt by GNOT falling: price down)
  m2: lend GNOT, collateral GNS   (hurt by GNS falling: price up)

Crash model. An exogenous seller drives the pool's spot price along a path
(linear over T seconds, then flat). Every 60 s a rational liquidator checks
each position at the ORACLE price (pool TWAP over W seconds, the realm's exact
rule) and liquidates only if selling the seized collateral back into the same
pool, after the pool fee and GnoSwap's 15 bps router fee, returns at least
the loan tokens repaid plus a 0.5% margin. It picks the largest profitable
repay size. Its sales move the pool, which moves the TWAP (the cascade).
Nobody arbitrages the price back, which is realistic for a young chain and
conservative for the protocol.

Loss = debt written off by the engine plus, at the end, any remaining debt
not covered by its collateral at spot. Reported as % of the debt outstanding
before the crash; suppliers lose that times utilization.
"""
import argparse, itertools, math, sys, time

from engine import FeeRate, Market, PRICE_SCALE, Refused, WAD
from v3pool import Pool, ROUTER_FEE

SNAP = "data/wugnot_gns_3000.json"
PCT = WAD // 100
STEP = 60
MARGIN = 1.005


class Oracle:
    """Time-weighted mean tick over the last W seconds from a tick history."""

    def __init__(self, tick, start):
        self.hist = [(start - 10 ** 9, tick)]  # (time since which, tick)

    def record(self, t, tick):
        self.hist.append((t, tick))

    def twap_tick(self, now, window):
        lo, acc = now - window, 0.0
        for i, (t0, tk) in enumerate(self.hist):
            t1 = self.hist[i + 1][0] if i + 1 < len(self.hist) else now
            a, b = max(t0, lo), min(t1, now)
            if b > a:
                acc += tk * (b - a)
        return math.floor(acc / window)


def oracle_price(tick, collateral_is_token0):
    # loan units per collateral unit (both tokens have 6 decimals)
    p = 1.0001 ** (tick if collateral_is_token0 else -tick)
    return int(p * 1e18) * 10 ** 18


def sell_collateral(pool, amount, collateral_is_token0):
    """Collateral -> loan token through the router, returns loan tokens."""
    out = pool.sell0(amount) if collateral_is_token0 else pool.sell1(amount)
    return out * (1 - ROUTER_FEE)


def build_market(params, caps, supply, borrowers, collateral_is_token0, pool, now):
    """borrowers: list of (collateral, fraction of MaxLTV borrowed)."""
    max_ltv, lltv, bonus = params
    rate = FeeRate(2 * PCT, 5 * PCT, 75 * PCT, 80 * PCT)
    m = Market(max_ltv, lltv, bonus, 50 * PCT, 10 * PCT, rate, caps[0], caps[1], caps[2], now)
    m.supply(now, "lp", supply)
    px = oracle_price(pool.tick, collateral_is_token0)
    for i, (c, frac) in enumerate(borrowers):
        a = f"b{i}"
        m.supply_collateral(a, c)
        want = int(m.max_borrow(a, px) * frac)
        want = min(want, caps[1] - m.ba, m.sa - m.ba)
        if want > 0:
            m.borrow(now, a, want, px)
    return m


def try_liquidation(m, pool, addr, now, px, collateral_is_token0):
    """Largest profitable liquidation for addr, or None."""
    debt = m.debt(addr)
    best = None
    for frac in (1.0, 0.5, 0.25, 0.1, 0.05, 0.02):
        mm = _clone(m)
        try:
            repaid, seized, bad = mm.liquidate(now, addr, max(1, int(debt * frac)), px)
        except Refused:
            continue
        pp = pool.copy()
        got = sell_collateral(pp, seized, collateral_is_token0)
        if got >= repaid * MARGIN:
            best = (int(debt * frac), repaid, seized, bad)
            break
    return best


def _clone(m):
    import copy
    return copy.deepcopy(m)


def run_crash(drop, duration, window, params, coll_cap_tokens, depth_scale=1.0,
              market="m1", horizon_after=None, population=None):
    pool = Pool.from_snapshot(SNAP, liquidity_scale=depth_scale)
    now = 10 ** 6
    cti = market == "m1"
    p0 = pool.price
    # Borrower book: collateral cap filled, leverage spread up to the limit.
    unit = 10 ** 6
    if population is None:
        population = [(0.25, 1.0), (0.25, 0.9), (0.25, 0.75), (0.25, 0.5)]
    coll_total = int(coll_cap_tokens * unit)
    borrowers = [(int(coll_total * share), frac) for share, frac in population]
    loan_value = coll_total * (p0 if cti else 1 / p0)
    supply = int(loan_value * 2)  # ample liquidity: utilization is not the constraint here
    caps = (supply * 2, supply * 2, coll_total)
    m = build_market(params, caps, supply, borrowers, cti, pool, now)
    supplied0 = m.sa
    borrowed0 = m.ba

    orc = Oracle(pool.tick, now)
    target_end = p0 * (1 - drop) if cti else p0 / (1 - drop)  # m2: GNS falls = price up
    horizon_after = horizon_after if horizon_after is not None else 3 * window + 3600
    t_end = now + duration + horizon_after
    bad_total, liq_count, t = 0, 0, now
    while t <= t_end:
        # 1. exogenous market move toward the path's price
        frac = 1.0 if duration == 0 else min(1.0, (t - now) / duration)
        target = p0 + (target_end - p0) * frac
        if cti and pool.price > target:
            pool.sell0(pool.token0_to_move_price(target / pool.price))
        if not cti and pool.price < target:
            pool.sell1(pool.token1_to_move_price(target / pool.price))
        orc.record(t, pool.tick)
        # 2. liquidations at the oracle price
        px = oracle_price(orc.twap_tick(t, window), cti)
        for addr in sorted(a for a in list(m.pos) if a.startswith("b")):
            if not m.liquidatable(addr, px):
                continue
            best = try_liquidation(m, pool, addr, t, px, cti)
            if best is None:
                continue
            repaid, seized, bad = m.liquidate(t, addr, best[0], px)
            sell_collateral(pool, seized, cti)
            orc.record(t, pool.tick)
            bad_total += bad
            liq_count += 1
        t += STEP

    # Remaining shortfall at spot: debt not covered by collateral value.
    spot = pool.price if cti else 1 / pool.price
    residual = 0
    underwater = 0
    for a, pos in m.pos.items():
        if not a.startswith("b") or pos[1] == 0:
            continue
        d = m.debt(a)
        v = pos[2] * spot
        if d > v:
            residual += d - v
            underwater += 1
    loss = bad_total + residual
    return {
        "loss_pct": 100 * loss / borrowed0,  # of initial borrowed; x utilization = supplier loss
        "bad_debt": bad_total, "residual": residual, "underwater": underwater,
        "liquidations": liq_count, "borrowed0": borrowed0,
        "final_move_pct": 100 * (pool.price / p0 - 1),
    }


def manipulation(params, market="m1", target_hf=1.0, depth_scale=1.0, pool=None,
                 recoup_pool_fee=False):
    """Cheapest attack on a young chain: push the pool against borrowers for
    one TWAP window, liquidate them at the bonus, then unwind. Without
    arbitrageurs the round trip costs only fees (pool fee + router fee, twice).
    recoup_pool_fee models an attacker who owns the in-range liquidity and so
    earns the pool fee back, paying only the router fee.

    Borrowers are taken at exactly MaxLTV (the worst case). target_hf=1.0
    makes them liquidatable at the close factor (50%); target_hf=0.95 makes
    them fully liquidatable. Returns the push, its cost, and the borrowed
    amount above which the attack pays."""
    max_ltv, lltv, bonus = params
    pool = pool or Pool.from_snapshot(SNAP, liquidity_scale=depth_scale)
    cti = market == "m1"
    hf = lltv / max_ltv
    need = 1 - target_hf / hf
    fee_rt = 2 * (ROUTER_FEE if recoup_pool_fee else pool.fee + ROUTER_FEE)
    if cti:
        amt = pool.token0_to_move_price(1 - need)
        notional_loan = amt * pool.price  # GNS
    else:
        amt = pool.token1_to_move_price(1 / (1 - need))
        notional_loan = amt / pool.price  # GNOT
    cost = notional_loan * fee_rt
    share = 0.5 if target_hf >= 0.95 + 1e-9 else 1.0
    breakeven = cost / (share * bonus / WAD)
    return {"hf_at_limit": hf, "move_needed_pct": 100 * need, "tokens_sold": amt,
            "cost_loan_units": cost, "breakeven_borrowed": breakeven, "share": share}


PARAMS = {
    "A 50/65/8": (50 * PCT, 65 * PCT, 8 * PCT),
    "B 40/55/10": (40 * PCT, 55 * PCT, 10 * PCT),
    "C 60/75/7": (60 * PCT, 75 * PCT, 7 * PCT),
    "D 33/50/10": (33 * PCT, 50 * PCT, 10 * PCT),
}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("which", choices=["crash", "manip", "all"])
    ap.add_argument("--quick", action="store_true")
    ap.add_argument("--workers", type=int, default=16)
    a = ap.parse_args()
    if a.which in ("manip", "all"):
        print("## TWAP manipulation (no arbitrage, borrowers at MaxLTV)\n")
        print("| Market | Params | Liquidated | Move needed | Tokens to sell | Round-trip cost | Break-even borrowed |")
        print("|---|---|---|---|---|---|---|")
        for mk, (name, pr), hf in itertools.product(("m1", "m2"), PARAMS.items(), (1.0, 0.949)):
            r = manipulation(pr, mk, hf)
            unit = "GNS" if mk == "m1" else "GNOT"
            sold = "GNOT" if mk == "m1" else "GNS"
            print(f"| {mk} | {name} | {int(r['share']*100)}% | {r['move_needed_pct']:.1f}% | {r['tokens_sold']/1e6:,.0f} {sold} | "
                  f"{r['cost_loan_units']/1e6:,.0f} {unit} | {r['breakeven_borrowed']/1e6:,.0f} {unit} |")
        print()
    if a.which in ("crash", "all"):
        drops = [0.10, 0.25, 0.50, 0.75]
        durations = [0, 3600, 6 * 3600] if a.quick else [0, 600, 3600, 6 * 3600]
        windows = [1800] if a.quick else [600, 1800, 3600]
        caps = [250_000, 1_000_000] if a.quick else [100_000, 250_000, 500_000, 1_000_000, 2_000_000]
        jobs = []
        for mk in ("m1", "m2"):
            for name, w, cap in itertools.product(PARAMS, windows, caps if mk == "m1" else [c * 4 for c in caps]):
                for d, dur in itertools.product(drops, durations):
                    jobs.append((mk, name, w, cap, d, dur))
        from multiprocessing import Pool as Procs
        with Procs(a.workers) as procs:
            res = dict(zip(jobs, procs.map(_cell, jobs, chunksize=4)))
        for mk in ("m1", "m2"):
            unit = "GNOT" if mk == "m1" else "GNS"
            print(f"## Crash losses, {mk} (collateral {unit}); loss as % of debt before the crash\n")
            for name in PARAMS:
                for w in windows:
                    print(f"### {name}, TWAP {w}s\n")
                    print("| Collateral cap | " + " | ".join(
                        f"-{int(d*100)}% in {dur//60}m" for d in drops for dur in durations) + " |")
                    print("|---|" + "---|" * (len(drops) * len(durations)))
                    for cap in (caps if mk == "m1" else [c * 4 for c in caps]):
                        row = [f"{res[(mk, name, w, cap, d, dur)]:.2f}" for d, dur in itertools.product(drops, durations)]
                        print(f"| {cap:,} | " + " | ".join(row) + " |")
                    print()


def _cell(job):
    mk, name, w, cap, d, dur = job
    return run_crash(d, dur, w, PARAMS[name], cap, market=mk)["loss_pct"]

if __name__ == "__main__":
    main()
