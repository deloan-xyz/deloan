package markets

import (
	"strings"
	"testing"

	"gno.land/p/nt/testutils/v0"
	"gno.land/r/gnoswap/pool"
)

// Oracle hardening (2026-10-26): a locked pool is not a price, and new risk
// needs the pool to keep a minimum in-range liquidity. See docs/ORACLE.md.

var (
	ohLender = testutils.TestAddress("oh-lender")
	ohBorrow = testutils.TestAddress("oh-borrower")
	ohLiq    = testutils.TestAddress("oh-liquidator")
)

// ohMarket creates a COLL-collateral LOAN market with a liquidity floor.
func ohMarket(cur realm, t *testing.T, floor string) uint64 {
	pool.StubSet(cross(cur), POOL, 0, 0, false)
	testing.SetRealm(testing.NewUserRealm(Owner()))
	aid := QueueCreateMarket(cross(cur), LOAN, COLL, POOL, 1800, 200, floor,
		60*pct, 70*pct, 8*pct, 50*pct, 10*pct,
		1_000_000_000, 1_000_000_000, 1_000_000_000,
		0, 2*pct, 5*pct, 75*pct, 80*pct, treasury)
	testing.SkipHeights(Delay()/5 + 1)
	testing.SetRealm(testing.NewUserRealm(Owner()))
	return Execute(cross(cur), aid)
}

func ohReset(cur realm) {
	pool.StubSet(cross(cur), POOL, 0, 0, false)
	pool.StubSetLocked(cross(cur), POOL, false)
	pool.StubSetLiquidity(cross(cur), POOL, "1000000000000000000000")
}

func TestOracleRejectsBadLiquidityFloor(cur realm, t *testing.T) {
	pool.StubSet(cross(cur), POOL, 0, 0, false)
	for _, bad := range []string{"", "abc", "-1", "1.5"} {
		testing.SetRealm(testing.NewUserRealm(Owner()))
		aborts(t, "invalid minimum pool liquidity", func() {
			QueueCreateMarket(cross(cur), LOAN, COLL, POOL, 1800, 200, bad,
				60*pct, 70*pct, 8*pct, 50*pct, 10*pct,
				1_000_000_000, 1_000_000_000, 1_000_000_000,
				0, 2*pct, 5*pct, 75*pct, 80*pct, treasury)
		})
		if r := CheckOracle(POOL, LOAN, COLL, 1800, 200, bad); !strings.Contains(r, "invalid minimum pool liquidity") {
			t.Fatalf("CheckOracle(%q) = %q", bad, r)
		}
	}
}

func TestOracleThinPoolStopsNewRiskOnly(cur realm, t *testing.T) {
	id := ohMarket(cur, t, "5000")
	defer ohReset(cur)
	fund(cur, ohLender, "LOAN", 1_000_000)
	Supply(cross(cur), id, 1_000_000)
	fund(cur, ohBorrow, "COLL", 1000)
	SupplyCollateral(cross(cur), id, 1000)
	Borrow(cross(cur), id, 500)

	// Just below the floor: no new borrows, no collateral out.
	pool.StubSetLiquidity(cross(cur), POOL, "4999")
	testing.SetRealm(testing.NewUserRealm(ohBorrow))
	aborts(t, "below the market's floor", func() { Borrow(cross(cur), id, 1) })
	aborts(t, "below the market's floor", func() { WithdrawCollateral(cross(cur), id, 1) })
	if j := MarketJSON(id); !strings.Contains(j, `"status":"thin"`) || !strings.Contains(j, `"minLiquidity":"5000"`) {
		t.Fatalf("OracleJSON does not report the thin pool: %s", j)
	}
	if !strings.Contains(Render("market/"+key(id)), "thin pool") {
		t.Fatal("market page does not report the thin pool")
	}

	// Exits stay open: repaying and adding collateral still work.
	fund(cur, ohBorrow, "LOAN", 10)
	Repay(cross(cur), id, 10)
	fund(cur, ohBorrow, "COLL", 10)
	SupplyCollateral(cross(cur), id, 10)

	// Liquidations continue on the TWAP, so lenders stay protected.
	pool.StubSet(cross(cur), POOL, -4000, -4000, false)
	fund(cur, ohLiq, "LOAN", 10_000)
	testing.SetRealm(testing.NewUserRealm(ohLiq))
	Liquidate(cross(cur), id, ohBorrow, 10_000)

	// Liquidity that cannot be read counts as thin (fail closed).
	pool.StubSet(cross(cur), POOL, 0, 0, false)
	pool.StubSetLiquidity(cross(cur), POOL, "not a number")
	testing.SetRealm(testing.NewUserRealm(ohBorrow))
	aborts(t, "below the market's floor", func() { Borrow(cross(cur), id, 1) })

	// Back at the floor, borrowing resumes.
	pool.StubSetLiquidity(cross(cur), POOL, "5000")
	testing.SetRealm(testing.NewUserRealm(ohBorrow))
	Borrow(cross(cur), id, 1)
}

func TestOracleFloorOffIsVisible(cur realm, t *testing.T) {
	id := ohMarket(cur, t, "0")
	defer ohReset(cur)
	pool.StubSetLiquidity(cross(cur), POOL, "1")
	if j := MarketJSON(id); !strings.Contains(j, `"minLiquidity":"0 (off)"`) || !strings.Contains(j, `"status":"ok"`) {
		t.Fatalf("floor off should read ok and say so: %s", j)
	}
}

func TestOracleLockedPoolIsUnavailable(cur realm, t *testing.T) {
	id := ohMarket(cur, t, "1")
	defer ohReset(cur)
	fund(cur, ohLender, "LOAN", 1_000_000)
	Supply(cross(cur), id, 1_000_000)
	fund(cur, ohBorrow, "COLL", 1000)
	SupplyCollateral(cross(cur), id, 1000)
	Borrow(cross(cur), id, 500)

	pool.StubSet(cross(cur), POOL, -4000, -4000, false)
	pool.StubSetLocked(cross(cur), POOL, true)
	if IsLiquidatable(id, ohBorrow) {
		t.Fatal("a locked pool must not price a liquidation")
	}
	testing.SetRealm(testing.NewUserRealm(ohBorrow))
	aborts(t, "pool is locked", func() { Borrow(cross(cur), id, 1) })
	fund(cur, ohLiq, "LOAN", 10_000)
	testing.SetRealm(testing.NewUserRealm(ohLiq))
	aborts(t, "pool is locked", func() { Liquidate(cross(cur), id, ohBorrow, 10_000) })
	if j := MarketJSON(id); !strings.Contains(j, "pool is locked") {
		t.Fatalf("OracleJSON should give the reason: %s", j)
	}

	// Repaying still works while locked.
	fund(cur, ohBorrow, "LOAN", 10)
	Repay(cross(cur), id, 10)

	pool.StubSetLocked(cross(cur), POOL, false)
	if !IsLiquidatable(id, ohBorrow) {
		t.Fatal("unlocked again: the position should be liquidatable")
	}
}

// meanLiquidity on numbers read from the gnoland-1 wugnot/GNS pool
// (2026-10-26, 1800 s window): the pool held 2421482516087286 throughout.
func TestOracleMeanLiquidityMatchesMainnet(t *testing.T) {
	got := meanLiquidity("7172014133619948135356221408269", "7172267081248679067084126837501", 1800)
	if got == nil || got.Dec() != "2421482516087285" {
		t.Fatalf("meanLiquidity = %v", got)
	}
	// A harmonic mean barely sees a short top-up: 1000x the liquidity for 1 s
	// of the 1800 s window lifts it by about 0.06%, where the spot liquidity
	// would have shown 1000x.
	if meanLiquidity("5", "5", 1800) != nil || meanLiquidity("6", "5", 1800) != nil || meanLiquidity("x", "5", 1800) != nil {
		t.Fatal("no growth, a backwards or an unreadable accumulator must read as nil (thin)")
	}
}
