package feerate

import (
	"testing"

	"gno.land/p/deloan/wmath"
)

const pct = wmath.WAD / 100

// A typical conservative curve: 2% base, 5% slope to an 80% kink, then 75%.
var curve = Kinked{Base: 2 * pct, Slope1: 5 * pct, Slope2: 75 * pct, Kink: 80 * pct}

func annualAt(t *testing.T, supplied, borrowed uint64) uint64 {
	t.Helper()
	return curve.AnnualBorrowRate(Utilization(wmath.U(supplied), wmath.U(borrowed))).Uint64()
}

func TestValidate(t *testing.T) {
	if err := curve.Validate(); err != nil {
		t.Fatalf("valid curve rejected: %v", err)
	}
	if (Kinked{Kink: 0}).Validate() == nil {
		t.Error("zero kink accepted")
	}
	if (Kinked{Kink: wmath.WAD}).Validate() == nil {
		t.Error("kink of 100% accepted")
	}
	if (Kinked{Base: 9 * wmath.WAD, Slope1: 0, Slope2: 18 * wmath.WAD, Kink: 80 * pct}).Validate() == nil {
		t.Error("curve over the cap accepted")
	}
}

func TestUtilization(t *testing.T) {
	if !Utilization(wmath.U(0), wmath.U(0)).IsZero() {
		t.Error("empty market should be 0")
	}
	if got := Utilization(wmath.U(100), wmath.U(50)).Uint64(); got != 50*pct {
		t.Errorf("50%%: got %d", got)
	}
	// Bad debt can push borrowed above supplied; utilization caps at 100%.
	if got := Utilization(wmath.U(100), wmath.U(150)).Uint64(); got != wmath.WAD {
		t.Errorf("cap: got %d", got)
	}
}

func TestCurveShape(t *testing.T) {
	if got := annualAt(t, 100, 0); got != 2*pct {
		t.Errorf("0%%: got %d", got)
	}
	if got := annualAt(t, 100, 80); got != 6*pct {
		t.Errorf("at kink: got %d, want 6%%", got)
	}
	// 90%: 2 + 4 + 10% * 75% = 13.5%
	if got := annualAt(t, 100, 90); got != 135*pct/10 {
		t.Errorf("90%%: got %d, want 13.5%%", got)
	}
	if got := annualAt(t, 100, 100); got != 21*pct {
		t.Errorf("100%%: got %d, want 21%%", got)
	}
}

func TestMonotonic(t *testing.T) {
	prev := uint64(0)
	for b := uint64(0); b <= 100; b++ {
		r := annualAt(t, 100, b)
		if r < prev {
			t.Fatalf("rate fell at %d%%: %d < %d", b, r, prev)
		}
		prev = r
	}
}

func TestSupplyRateBelowBorrowRate(t *testing.T) {
	// Spec example: 8% borrow at 60% with a 10% reserve factor pays suppliers 4.32%.
	k := Kinked{Base: 8 * pct, Slope1: 0, Slope2: 0, Kink: 80 * pct}
	got := k.AnnualSupplyRate(wmath.U(100), wmath.U(60), 10*pct).Uint64()
	if got != 432*pct/100 {
		t.Errorf("supply rate: got %d, want 4.32%%", got)
	}
}
