package market

// Regression tests from the independent third pass (docs/REVIEW-2026-09-29.md,
// "Third pass"). Each failed on 009d9fa; the FINDING notes below describe the
// original defect, and the assertions now check the fix.

// Third-pass audit tests (docs/AUDIT-THIRD-PASS.md), engine layer.

import (
	"testing"

	u256 "gno.land/p/onbloc/uint256/v0"

	"gno.land/p/deloan/wmath"
)

// FINDING (low): review F3 made a FULLY liquidatable coarse-collateral position
// sellable one unit at a time, but a position in the close-factor band
// (0.95 <= HF < 1) with collateral so coarse that half its debt buys less than
// one unit is still refused for every offer. It is unhealthy, IsLiquidatable
// says true, and nobody can act until it gets worse.
// Regression (third pass #4): coarse collateral in the close-factor band.
func TestThirdPassCoarseCollateralStallsInCloseFactorBand(t *testing.T) {
	m := fresh()
	m.Supply(1000, alice, 1_000_000)
	m.SupplyCollateral(bob, 2)                // two indivisible units ...
	m.Borrow(1000, bob, 1200, price(1000, 1)) // ... worth 2000; 60% = 1200
	px := price(830, 1)                       // worth 1660: HF = 1660*0.7/1200 = 0.968
	if !m.IsLiquidatable(bob, px) {
		t.Fatal("setup: expected liquidatable")
	}
	hf := m.HealthFactor(bob, px)
	if !hf.GtUint64(FullLiquidationHF-1) || !hf.LtUint64(wmath.WAD) {
		t.Fatalf("setup: HF %s not in [0.95, 1)", hf.Dec())
	}
	// One unit is worth 830; net of the 8% bonus a liquidator pays 769 for
	// it. An offer below that is refused (selling the unit for less would hand
	// the liquidator more than the bonus at the borrower's expense) ...
	mm := fresh()
	mm.Supply(1000, alice, 1_000_000)
	mm.SupplyCollateral(bob, 2)
	mm.Borrow(1000, bob, 1200, price(1000, 1))
	if tryDo(func() { mm.Liquidate(1000, bob, 600, px) }) {
		t.Error("Liquidate(600) sold a unit worth 830 below its value net of the bonus")
	}
	// ... and any offer that covers it buys exactly one unit at that price,
	// even though 769 exceeds the close-factor amount (600) by less than a unit.
	for _, a := range []int64{769, 1200, 1_000_000} {
		mm := fresh()
		mm.Supply(1000, alice, 1_000_000)
		mm.SupplyCollateral(bob, 2)
		mm.Borrow(1000, bob, 1200, price(1000, 1))
		var res LiquidationResult
		if !tryDo(func() { res = mm.Liquidate(1000, bob, a, px) }) {
			t.Errorf("Liquidate(%d) refused on an unhealthy position (HF %s) with 2 units of collateral", a, hf.Dec())
			continue
		}
		if res.Seized != 1 || res.Repaid > a || res.Repaid < 768 || res.Repaid > 770 {
			t.Errorf("Liquidate(%d): %+v", a, res)
		}
	}
}

// FINDING (informational): a supplier whose shares are worth less than one
// asset unit can never withdraw (ErrZeroAssets), so the position is stuck and
// unprunable. Reachable after a bad-debt wipe-out followed by a large deposit
// that dilutes the survivors' shares.
func TestThirdPassDustSupplierCannotExit(t *testing.T) {
	m := fresh()
	m.TotalSupplyAssets = wmath.U(1_000_000_000)
	m.TotalSupplyShares = u256.MustFromDecimal("1000000000000000000")
	m.positions.Set(alice.String(), &Position{SupplyShares: wmath.U(5), BorrowShares: u256.Zero(), Collateral: u256.Zero()})
	if got := m.SupplyBalance(alice); !got.IsZero() {
		t.Fatalf("setup: balance %s, want 0", got.Dec())
	}
	if !tryDo(func() { m.Withdraw(1000, alice, 1) }) {
		t.Errorf("a worthless position cannot be closed: Withdraw refuses and the position stays in the tree (%d positions)", m.PositionCount())
	}
}
