package tickprice

import (
	"testing"

	u256 "gno.land/p/onbloc/uint256/v0"

	"gno.land/p/deloan/wmath"
)

// Reference values from Uniswap V3's TickMath test vectors.
func TestSqrtRatioKnownValues(t *testing.T) {
	cases := []struct {
		tick int32
		want string
	}{
		{0, "79228162514264337593543950336"}, // exactly 2^96
		{-MaxTick, "4295128739"},             // MIN_SQRT_RATIO
		{MaxTick, "1461446703485210103287273052203988822378723970342"}, // MAX_SQRT_RATIO
		{50, "79426470787362580746886972461"},
		{-50, "79030349367926598376800521322"},
	}
	for _, c := range cases {
		if got := SqrtRatioAtTick(c.tick).Dec(); got != c.want {
			t.Errorf("tick %d: got %s want %s", c.tick, got, c.want)
		}
	}
}

func TestOutOfRangePanics(t *testing.T) {
	for _, tk := range []int32{MaxTick + 1, -MaxTick - 1} {
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("tick %d accepted", tk)
				}
			}()
			SqrtRatioAtTick(tk)
		}()
	}
}

func TestPriceAtZeroIsOne(t *testing.T) {
	if !Price(0).Eq(PriceScale) {
		t.Fatalf("Price(0) = %s", Price(0).Dec())
	}
}

func TestPriceMainnetGnotGns(t *testing.T) {
	// wugnot/GNS on gnoland-1 sat at tick 13905 on 2026-09-29:
	// 1.0001^13905 = 4.0165.. GNS per GNOT.
	p := Price(13905)
	lo := wmath.MulDivDown(PriceScale, wmath.U(40160), wmath.U(10000))
	hi := wmath.MulDivDown(PriceScale, wmath.U(40170), wmath.U(10000))
	if p.Lt(lo) || p.Gt(hi) {
		t.Fatalf("Price(13905) = %s", p.Dec())
	}
	// The inverse direction multiplies back to ~1.
	prod := wmath.MulDivDown(p, Price(-13905), PriceScale)
	diff := new(u256.Uint)
	if prod.Gt(PriceScale) {
		diff = wmath.Sub(prod, PriceScale)
	} else {
		diff = wmath.Sub(PriceScale, prod)
	}
	if diff.Gt(u256.MustFromDecimal("1000000000000000000000")) { // 1e-15 relative
		t.Fatalf("p * p^-1 off by %s", diff.Dec())
	}
}

func TestPriceMonotonic(t *testing.T) {
	prev := u256.Zero()
	for tk := int32(-400000); tk <= 400000; tk += 9973 {
		p := Price(tk)
		if p.Lt(prev) {
			t.Fatalf("price fell at tick %d", tk)
		}
		prev = p
	}
}

func TestPriceExtremesStayInRange(t *testing.T) {
	// Top of the range must not overflow; bottom rounds to zero, which the
	// oracle rejects.
	if Price(MaxTick).IsZero() {
		t.Error("max tick priced at zero")
	}
	if !Price(-MaxTick).IsZero() {
		t.Error("min tick expected to round to zero")
	}
}

func TestMeanTickRounding(t *testing.T) {
	// Mainnet sample: cumulatives 1800 s apart.
	if got := MeanTick(12587788720, 12612817720, 1800); got != 13905 {
		t.Errorf("mainnet sample: %d", got)
	}
	if got := MeanTick(0, -7, 2); got != -4 {
		t.Errorf("negative rounds down: %d", got)
	}
	if got := MeanTick(0, 7, 2); got != 3 {
		t.Errorf("positive rounds down: %d", got)
	}
}

// Values read from GnoSwap's own TickMathGetSqrtRatioAtTick on gnoland-1
// (p/gnoswap/gnsmath/v1) on 2026-09-29. Ours must agree bit for bit.
func TestMatchesGnoSwapMainnet(t *testing.T) {
	cases := []struct {
		tick int32
		want string
	}{
		{13905, "158784361180581018192678653503"},
		{-13905, "39532241643419204970873279511"},
		{1, "79232123823359799118286999568"},
		{-1, "79224201403219477170569942574"},
		{123457, "37982211131736002307691248219731"},
		{-300001, "24253048804634864820863"},
	}
	for _, c := range cases {
		if got := SqrtRatioAtTick(c.tick).Dec(); got != c.want {
			t.Errorf("tick %d: got %s, GnoSwap has %s", c.tick, got, c.want)
		}
	}
}
