package market

import (
	"testing"

	u256 "gno.land/p/onbloc/uint256/v0"

	"gno.land/p/deloan/feerate"
	"gno.land/p/deloan/wmath"
	"gno.land/p/nt/testutils/v0"
)

const pct = wmath.WAD / 100

var (
	alice    = testutils.TestAddress("alice")
	bob      = testutils.TestAddress("bob")
	carol    = testutils.TestAddress("carol")
	treasury = testutils.TestAddress("treasury")
)

func params() Params {
	return Params{
		MaxLTV:           60 * pct,
		LLTV:             70 * pct,
		LiquidationBonus: 8 * pct,
		CloseFactor:      50 * pct,
		ReserveFactor:    10 * pct,
		SupplyCap:        1_000_000_000_000,
		BorrowCap:        1_000_000_000_000,
		CollateralCap:    1_000_000_000_000,
		Rate:              feerate.Kinked{Base: 2 * pct, Slope1: 5 * pct, Slope2: 75 * pct, Kink: 80 * pct},
	}
}

// price returns a PriceScale price of num/den loan units per collateral unit.
func price(num, den uint64) *u256.Uint {
	return wmath.MulDivDown(wmath.U(num), PriceScale, wmath.U(den))
}

var p1 = price(1, 1)

func fresh() *Market { return New(params(), treasury, 1000) }

func mustPanic(t *testing.T, want error, f func()) {
	t.Helper()
	defer func() {
		r := recover()
		if r == nil {
			t.Fatalf("expected panic %v", want)
		}
		if want != nil && r != want {
			t.Fatalf("panic %v, want %v", r, want)
		}
	}()
	f()
}

func i64(v *u256.Uint) int64 { return int64(v.Uint64()) }

func TestParamsValidate(t *testing.T) {
	if err := params().Validate(); err != nil {
		t.Fatal(err)
	}
	bad := params()
	bad.MaxLTV = bad.LLTV
	if bad.Validate() != ErrParamLTV {
		t.Error("MaxLTV == LLTV accepted")
	}
	bad = params()
	bad.LLTV, bad.LiquidationBonus = 95*pct, 10*pct
	if bad.Validate() != ErrParamBonus {
		t.Error("LLTV*(1+bonus) >= 1 accepted")
	}
	bad = params()
	bad.ReserveFactor = 60 * pct
	if bad.Validate() != ErrParamReserve {
		t.Error("reserve factor 60% accepted")
	}
}

func TestSupplyWithdrawRoundTrip(t *testing.T) {
	m := fresh()
	m.Supply(1000, alice, 1_000_000)
	if got := i64(m.SupplyBalance(alice)); got != 1_000_000 {
		t.Fatalf("balance %d", got)
	}
	if out := m.Withdraw(1000, alice, 1<<62); out != 1_000_000 {
		t.Fatalf("withdraw-all returned %d", out)
	}
	if m.PositionCount() != 0 || !m.TotalSupplyShares.IsZero() {
		t.Fatal("empty position not pruned")
	}
}

func TestBorrowLimitIsMaxLTV(t *testing.T) {
	m := fresh()
	m.Supply(1000, alice, 1_000_000)
	m.SupplyCollateral(bob, 1000)
	// 1000 collateral at price 1 with a 60% MaxLTV allows exactly 600.
	mustPanic(t, ErrUnhealthy, func() { m.Borrow(1000, bob, 601, p1) })
	m.Borrow(1000, bob, 600, p1)
	// And the collateral cannot now be withdrawn.
	mustPanic(t, ErrUnhealthy, func() { m.WithdrawCollateral(1000, bob, 1, p1) })
}

func TestBorrowNeedsCollateralAndLiquidity(t *testing.T) {
	m := fresh()
	m.Supply(1000, alice, 100)
	mustPanic(t, ErrUnhealthy, func() { m.Borrow(1000, bob, 1, p1) })
	m.SupplyCollateral(bob, 1_000_000)
	mustPanic(t, ErrLiquidity, func() { m.Borrow(1000, bob, 101, p1) })
}

func TestWithdrawBlockedByBorrowedLiquidity(t *testing.T) {
	m := fresh()
	m.Supply(1000, alice, 1000)
	m.SupplyCollateral(bob, 10_000)
	m.Borrow(1000, bob, 900, p1)
	mustPanic(t, ErrLiquidity, func() { m.Withdraw(1000, alice, 101) })
	m.Withdraw(1000, alice, 100)
}

func TestCaps(t *testing.T) {
	p := params()
	p.SupplyCap, p.BorrowCap, p.CollateralCap = 1000, 100, 500
	m := New(p, treasury, 0)
	mustPanic(t, ErrSupplyCap, func() { m.Supply(0, alice, 1001) })
	m.Supply(0, alice, 1000)
	mustPanic(t, ErrCollateralCap, func() { m.SupplyCollateral(bob, 501) })
	m.SupplyCollateral(bob, 500)
	mustPanic(t, ErrBorrowCap, func() { m.Borrow(0, bob, 101, p1) })
	m.Borrow(0, bob, 100, p1)
}

func TestFeesAccrueToSuppliersAndTreasury(t *testing.T) {
	m := fresh()
	m.Supply(0, alice, 1_000_000_000)
	m.SupplyCollateral(bob, 10_000_000_000)
	m.Borrow(0, bob, 500_000_000, p1)
	m.Accrue(int64(wmath.SecondsPerYear))

	debt := i64(m.Debt(bob))
	// 50% utilization: 2% + 50% * 5% = 4.5% APR, continuously compounded ~4.60%.
	if debt < 522_900_000 || debt > 523_200_000 {
		t.Fatalf("debt after a year: %d", debt)
	}
	fees := debt - 500_000_000
	reserve := i64(m.SupplyBalance(treasury))
	gain := i64(m.SupplyBalance(alice)) - 1_000_000_000
	if reserve < fees*9/100 || reserve > fees*11/100 {
		t.Errorf("treasury reserve %d not ~10%% of %d", reserve, fees)
	}
	if gain+reserve > fees {
		t.Errorf("suppliers + treasury %d exceed fees %d", gain+reserve, fees)
	}
}

func TestRepayPartialAndFull(t *testing.T) {
	m := fresh()
	m.Supply(0, alice, 1_000_000)
	m.SupplyCollateral(bob, 1_000_000)
	m.Borrow(0, bob, 100_000, p1)
	m.Accrue(86400 * 30)
	if paid := m.Repay(86400*30, bob, 40_000); paid != 40_000 {
		t.Fatalf("partial repay took %d", paid)
	}
	owed := i64(m.Debt(bob))
	paid := m.Repay(86400*30, bob, 1<<62)
	if paid != owed || !m.Position(bob).BorrowShares.IsZero() {
		t.Fatalf("full repay took %d, owed %d", paid, owed)
	}
	// Anyone may repay for someone else; repaying nothing owed is refused.
	mustPanic(t, ErrNoPosition, func() { m.Repay(86400*30, bob, 1) })
}

func TestHealthyCannotBeLiquidated(t *testing.T) {
	m := fresh()
	m.Supply(0, alice, 1_000_000)
	m.SupplyCollateral(bob, 1000)
	m.Borrow(0, bob, 600, p1)
	mustPanic(t, ErrHealthy, func() { m.Liquidate(0, bob, 600, p1) })
}

func TestLiquidationCloseFactorAndBonus(t *testing.T) {
	m := fresh()
	m.Supply(0, alice, 1_000_000)
	m.SupplyCollateral(bob, 1000)
	m.Borrow(0, bob, 600, p1)
	// Collateral falls to 0.83: value 830, limit 581 < debt 600. HF ~0.968,
	// so only CloseFactor (50%) of the debt can be repaid.
	px := price(83, 100)
	if !m.IsLiquidatable(bob, px) {
		t.Fatal("should be liquidatable")
	}
	r := m.Liquidate(0, bob, 600, px)
	if r.Repaid != 300 {
		t.Fatalf("repaid %d, want 300 (close factor)", r.Repaid)
	}
	// 300 * 1.08 / 0.83 = 390.36 -> 390 seized.
	if r.Seized != 390 {
		t.Fatalf("seized %d, want 390", r.Seized)
	}
	if r.BadDebt != 0 {
		t.Fatalf("unexpected bad debt %d", r.BadDebt)
	}
	// The borrower is healthier after the liquidation, not sicker.
	if m.HealthFactor(bob, px).LtUint64(wmath.WAD) {
		t.Errorf("still unhealthy after liquidation: %s", m.HealthFactor(bob, px).Dec())
	}
}

func TestDeepUnderwaterLiquidatesFullyAndWritesOffBadDebt(t *testing.T) {
	m := fresh()
	m.Supply(0, alice, 1_000_000)
	m.SupplyCollateral(bob, 1000)
	m.Borrow(0, bob, 600, p1)
	// Collateral crashes 75%: worth 250 against 600 debt.
	px := price(1, 4)
	supplyBefore := i64(m.TotalSupplyAssets)
	r := m.Liquidate(0, bob, 1<<62, px)
	if r.Seized != 1000 {
		t.Fatalf("should seize all collateral, got %d", r.Seized)
	}
	// All 1000 collateral is worth 250; net of the 8% bonus the liquidator pays ~232.
	if r.Repaid < 231 || r.Repaid > 233 {
		t.Fatalf("repaid %d", r.Repaid)
	}
	if r.Repaid+r.BadDebt != 600 {
		t.Fatalf("repaid %d + bad debt %d != 600", r.Repaid, r.BadDebt)
	}
	if got := i64(m.TotalSupplyAssets); got != supplyBefore-r.BadDebt {
		t.Fatalf("suppliers not charged the bad debt: %d", got)
	}
	if m.PositionCount() != 1 || !m.TotalBorrowShares.IsZero() {
		t.Fatal("borrower position not cleared")
	}
}

func TestFreezeAndPause(t *testing.T) {
	m := fresh()
	m.Supply(0, alice, 1_000_000)
	m.SupplyCollateral(bob, 1000)
	m.Borrow(0, bob, 500, p1)

	m.Frozen = true
	mustPanic(t, ErrFrozen, func() { m.Supply(0, carol, 1) })
	mustPanic(t, ErrFrozen, func() { m.Borrow(0, bob, 1, p1) })
	mustPanic(t, ErrFrozen, func() { m.SupplyCollateral(carol, 1) })
	m.Repay(0, bob, 10)
	m.Withdraw(0, alice, 10)

	m.Frozen, m.Paused = false, true
	mustPanic(t, ErrPaused, func() { m.Withdraw(0, alice, 1) })
	mustPanic(t, ErrPaused, func() { m.WithdrawCollateral(0, bob, 1, p1) })
	mustPanic(t, ErrPaused, func() { m.Liquidate(0, bob, 1, price(1, 10)) })
	// Exits that only reduce risk stay open during a pause.
	m.Repay(0, bob, 10)
	m.SupplyCollateral(bob, 10)
}

func TestZeroAndNegativeAmountsRejected(t *testing.T) {
	m := fresh()
	mustPanic(t, ErrZeroAssets, func() { m.Supply(0, alice, 0) })
	mustPanic(t, ErrZeroAssets, func() { m.Supply(0, alice, -5) })
	mustPanic(t, ErrZeroAssets, func() { m.SupplyCollateral(alice, 0) })
}

func TestZeroPriceRejected(t *testing.T) {
	m := fresh()
	m.Supply(0, alice, 1000)
	m.SupplyCollateral(bob, 1000)
	mustPanic(t, ErrBadPrice, func() { m.Borrow(0, bob, 1, u256.Zero()) })
}

func TestViewsIncludeUnaccruedFees(t *testing.T) {
	m := fresh()
	m.Supply(1000, alice, 1_000_000)
	m.SupplyCollateral(bob, 1000)
	m.Borrow(1000, bob, 600, p1)
	// 70% LLTV on 1000 of collateral: liquidatable once debt passes 700.
	// A year at a ~5% fee rate cannot get there, but ten years can, and the
	// views must see it before any transaction accrues it.
	later := int64(1000 + 10*wmath.SecondsPerYear)
	if m.IsLiquidatable(bob, p1) {
		t.Fatal("stale view should not see the fees yet")
	}
	if !m.IsLiquidatableAt(later, bob, p1) {
		t.Fatalf("IsLiquidatableAt missed accrued debt %s", m.DebtAt(later, bob).Dec())
	}
	// The preview must equal what an actual accrual produces.
	preview := m.DebtAt(later, bob)
	m.Accrue(later)
	if !preview.Eq(m.Debt(bob)) {
		t.Fatalf("preview %s != accrued %s", preview.Dec(), m.Debt(bob).Dec())
	}
}

func TestPreviewsMatchAccrual(t *testing.T) {
	m := fresh()
	m.Supply(1000, alice, 1_000_000_000)
	m.SupplyCollateral(bob, 10_000_000_000)
	m.Borrow(1000, bob, 700_000_000, p1)
	later := int64(1000 + 90*86400)
	s, b := m.TotalsAt(later)
	bal := m.SupplyBalanceAt(later, alice)
	reserve := m.SupplyBalanceAt(later, treasury)
	m.Accrue(later)
	if !s.Eq(m.TotalSupplyAssets) || !b.Eq(m.TotalBorrowAssets) {
		t.Fatalf("totals preview %s/%s != accrued %s/%s", s.Dec(), b.Dec(), m.TotalSupplyAssets.Dec(), m.TotalBorrowAssets.Dec())
	}
	if !bal.Eq(m.SupplyBalance(alice)) || !reserve.Eq(m.SupplyBalance(treasury)) {
		t.Fatalf("balance preview %s/%s != accrued %s/%s", bal.Dec(), reserve.Dec(), m.SupplyBalance(alice).Dec(), m.SupplyBalance(treasury).Dec())
	}
}
