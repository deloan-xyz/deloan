package wmath

import (
	"testing"

	u256 "gno.land/p/onbloc/uint256/v0"
)

func eq(t *testing.T, name string, got *u256.Uint, want uint64) {
	t.Helper()
	if !got.Eq(U(want)) {
		t.Errorf("%s: got %s, want %d", name, got.Dec(), want)
	}
}

func mustPanic(t *testing.T, name string, f func()) {
	t.Helper()
	defer func() {
		if recover() == nil {
			t.Errorf("%s: expected panic", name)
		}
	}()
	f()
}

func TestMulDivRounding(t *testing.T) {
	eq(t, "down exact", MulDivDown(U(10), U(10), U(4)), 25)
	eq(t, "down 7/2", MulDivDown(U(7), U(1), U(2)), 3)
	eq(t, "up 7/2", MulDivUp(U(7), U(1), U(2)), 4)
	eq(t, "up exact", MulDivUp(U(8), U(1), U(2)), 4)
	eq(t, "up zero", MulDivUp(U(0), U(5), U(3)), 0)
}

func TestMulDivLargeIntermediate(t *testing.T) {
	// 1e18 * 1e18 / 1e18 would overflow uint64 in the intermediate.
	eq(t, "wad*wad/wad", MulDivDown(Wad(), Wad(), Wad()), WAD)
}

func TestDivisionByZeroPanics(t *testing.T) {
	// The uint256 library returns 0 here; wmath must not.
	mustPanic(t, "down", func() { MulDivDown(U(1), U(1), U(0)) })
	mustPanic(t, "up", func() { MulDivUp(U(1), U(1), U(0)) })
}

func TestSubUnderflowPanics(t *testing.T) {
	mustPanic(t, "sub", func() { Sub(U(1), U(2)) })
	eq(t, "sub ok", Sub(U(5), U(2)), 3)
}

func TestWadHelpers(t *testing.T) {
	half := U(WAD / 2)
	eq(t, "wmul", WMulDown(U(100), half), 50)
	eq(t, "wdiv", WDivDown(U(50), half), 100)
	eq(t, "wmulup", WMulUp(U(3), half), 2)
}

func TestSharesFirstDeposit(t *testing.T) {
	// Empty market: 100 assets mint 100 * 1e6 shares.
	s := ToSharesDown(U(100), U(0), U(0))
	eq(t, "first shares", s, 100*VirtualShares)
	// And they convert back to exactly 100.
	eq(t, "roundtrip", ToAssetsDown(s, U(100), s), 100)
}

func TestSharesRoundAgainstUser(t *testing.T) {
	ta, ts := U(1000), U(999_000_000)
	down := ToSharesDown(U(7), ta, ts)
	up := ToSharesUp(U(7), ta, ts)
	if !up.Gte(down) {
		t.Errorf("up %s < down %s", up.Dec(), down.Dec())
	}
	// A deposit then an immediate withdraw of the same shares never returns more.
	back := ToAssetsDown(down, Add(ta, U(7)), Add(ts, down))
	if back.GtUint64(7) {
		t.Errorf("deposit/withdraw roundtrip created assets: %s", back.Dec())
	}
}

func TestInflationAttackBlunted(t *testing.T) {
	// Attacker deposits 1 unit, then donates 1e12 directly to the market.
	attackerShares := ToSharesDown(U(1), U(0), U(0))
	totalAssets := U(1 + 1_000_000_000_000)
	// Victim deposits 1e9. Without virtual shares they would get 0 shares.
	victim := ToSharesDown(U(1_000_000_000), totalAssets, attackerShares)
	if victim.IsZero() {
		t.Fatal("victim received zero shares")
	}
}

func TestTaylorCompounded(t *testing.T) {
	// 10% APR held for one year: e^0.1 - 1 = 0.10517...
	rate := new(u256.Uint).Div(U(WAD/10), U(SecondsPerYear))
	g := WTaylorCompounded(rate, SecondsPerYear)
	lo, hi := U(105_160_000_000_000_000), U(105_171_000_000_000_000)
	if g.Lt(lo) || g.Gt(hi) {
		t.Errorf("growth %s outside [%s,%s]", g.Dec(), lo.Dec(), hi.Dec())
	}
	eq(t, "zero dt", WTaylorCompounded(rate, 0), 0)
}
