package market

// Regression tests for the internal adversarial review of 2026-09-29
// (docs/REVIEW-2026-09-29.md). Each failed on the engine as reviewed.

import (
	"testing"

	u256 "gno.land/p/onbloc/uint256/v0"

	"gno.land/p/deloan/wmath"
)

// F1: Accrue advances LastUpdate even when the interest rounds to zero, so
// anyone calling the public Accrue every few seconds erases all interest on a
// small market. 100 GNOT (1e8 ugnot) borrowed at 50% utilization owes ~513
// units per hour when accrued once, and exactly 0 when accrued every 5 s.
func TestReviewF1_InterestErasedByFrequentAccrue(t *testing.T) {
	once, often := fresh(), fresh()
	for _, m := range []*Market{once, often} {
		m.Supply(1000, alice, 200_000_000)
		m.SupplyCollateral(bob, 1_000_000_000)
		m.Borrow(1000, bob, 100_000_000, p1)
	}
	for ts := int64(1005); ts <= 1000+3600; ts += 5 {
		often.Accrue(ts)
	}
	once.Accrue(1000 + 3600)
	owedOnce := wmath.Sub(once.TotalBorrowAssets, wmath.U(100_000_000))
	owedOften := wmath.Sub(often.TotalBorrowAssets, wmath.U(100_000_000))
	t.Logf("interest after 1h: accrued once = %s, accrued every 5s = %s", owedOnce.Dec(), owedOften.Dec())
	diff := owedOnce
	if owedOften.Gt(owedOnce) {
		diff = wmath.Sub(owedOften, owedOnce)
	} else {
		diff = wmath.Sub(owedOnce, owedOften)
	}
	if owedOnce.IsZero() || diff.GtUint64(1) {
		t.Fatalf("interest depends on accrual frequency: once=%s every-5s=%s", owedOnce.Dec(), owedOften.Dec())
	}
}

// F2: Params.Validate computes WAD+LiquidationBonus in uint64. A bonus above
// 2^64-1e18 wraps to a small number, passes the LLTV*(1+bonus)<1 guard, and
// the engine then pays liquidators LESS collateral value than they repay.
func TestReviewF2_LiquidationBonusWrapsPastValidate(t *testing.T) {
	p := params()
	p.LiquidationBonus = 18_446_744_073_709_551_615 - wmath.WAD + 1 + wmath.WAD/2 // WAD+bonus wraps to 0.5e18
	if err := p.Validate(); err != ErrParamBonus {
		t.Errorf("absurd bonus: Validate returned %v, want ErrParamBonus", err)
	}
	if err := p.Validate(); err == nil {
		m := New(p, treasury, 1000)
		m.Supply(1000, alice, 1_000_000)
		m.SupplyCollateral(bob, 1_000_000)
		m.Borrow(1000, bob, 600_000, p1)
		res := m.Liquidate(1000, bob, 100_000, price(8, 10)) // HF = 0.933
		t.Fatalf("absurd bonus %d accepted; liquidator repaid %d and got collateral worth %d",
			p.LiquidationBonus, res.Repaid, res.Seized*8/10)
	}
}

// F3: when one collateral unit is worth more than maxRepay*(1+bonus), the
// seize rounds to zero and Liquidate panics for every amount, yet the
// exhausted-collateral branch never runs because seized (0) is not greater
// than the collateral (1). The position is unhealthy and unliquidatable.
func TestReviewF3_UnhealthyButUnliquidatable(t *testing.T) {
	m := fresh()
	m.Supply(1000, alice, 1_000_000)
	m.SupplyCollateral(bob, 1)                 // one indivisible unit ...
	m.Borrow(1000, bob, 600, price(1000, 1))  // ... worth 1000 loan units
	px := price(800, 1)                        // HF = 800*0.7/600 = 0.93 -> full liquidation allowed
	if !m.IsLiquidatable(bob, px) {
		t.Fatal("setup: expected liquidatable")
	}
	t.Logf("HF = %s, debt = %s, collateral worth 800", m.HealthFactor(bob, px).Dec(), m.Debt(bob).Dec())
	// An offer too small to buy one whole unit is refused ...
	if tryDo(func() { m.Liquidate(1000, bob, 1, px) }) {
		t.Error("an offer of 1 cannot buy a unit worth 800 and should be refused")
	}
	// ... but a sufficient offer now liquidates (the unit is worth 800, the
	// debt 600, so the liquidator pays the whole debt and clears it).
	for _, a := range []int64{600, 1_000_000} {
		mm := fresh()
		mm.Supply(1000, alice, 1_000_000)
		mm.SupplyCollateral(bob, 1)
		mm.Borrow(1000, bob, 600, price(1000, 1))
		var res LiquidationResult
		if !tryDo(func() { res = mm.Liquidate(1000, bob, a, px) }) {
			t.Fatalf("Liquidate(%d) refused on a liquidatable position whose collateral covers its debt", a)
		}
		if res.Seized != 1 || res.Repaid > a || res.Repaid != 600 || !mm.Debt(bob).IsZero() {
			t.Fatalf("Liquidate(%d): %+v, debt left %s", a, res, mm.Debt(bob).Dec())
		}
	}
}

// F4: in the collateral-exhausted branch the liquidator is charged from the
// collateral value, not from the amount offered: Repaid can exceed `assets`
// (and the close-factor cap), although the doc says "repay up to assets".
func TestReviewF4_RepaidExceedsOffered(t *testing.T) {
	m := fresh()
	m.TotalSupplyAssets = wmath.U(1_000_000)
	m.TotalBorrowAssets = wmath.U(6)
	m.TotalBorrowShares = wmath.U(3397573)
	m.TotalCollateral = wmath.U(88)
	m.positions.Set(bob.String(), &Position{SupplyShares: u256.Zero(), BorrowShares: wmath.U(1655657), Collateral: wmath.U(88)})
	px := u256.MustFromDecimal("1024590163934426229508196721311475")
	res := m.Liquidate(1000, bob, 1, px)
	if res.Repaid > 1 {
		t.Fatalf("offered 1, charged %d (seized %d)", res.Repaid, res.Seized)
	}
}
