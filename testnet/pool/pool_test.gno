package pool

import (
	"strings"
	"testing"

	"gno.land/p/nt/testutils/v0"
	"gno.land/p/nt/ufmt/v0"
)

var anyone = testutils.TestAddress("anyone")

func TestCumulativeIsTimeWeighted(t *testing.T) {
	pts := []point{{100, 10}, {160, 70}}
	// 60 s at tick 10, then 40 s at tick 70.
	if got := cumulative(pts, 200); got != 10*60+70*40 {
		t.Fatalf("cumulative: %d", got)
	}
	// A 100 s TWAP ending at 200 is (600 + 2800) / 100 = 34, between 10 and 70.
	if twap := (cumulative(pts, 200) - cumulative(pts, 100)) / 100; twap != 34 {
		t.Fatalf("twap: %d", twap)
	}
	if got := cumulative(pts, 100); got != 0 {
		t.Fatalf("start: %d", got)
	}
}

func aborts(t *testing.T, substr string, f func()) {
	t.Helper()
	r := revive(f)
	if r == nil {
		t.Fatalf("expected abort containing %q", substr)
	}
	if msg := ufmt.Sprintf("%v", r); !strings.Contains(msg, substr) {
		t.Fatalf("abort %q does not contain %q", msg, substr)
	}
}

const (
	tokA = "gno.land/r/test/a"
	tokB = "gno.land/r/test/b"
	path = tokA + ":" + tokB + ":3000"
)

// Fifth pass V33: ticks stay in GnoSwap's range, a pool starts at
// cardinality 1 and grows only through the GnoSwap call plus a later write,
// and the owner can rehearse an implementation upgrade.
func TestPoolLaunchSteps(cur realm, t *testing.T) {
	testing.SetRealm(testing.NewUserRealm(owner))
	aborts(t, "tick out of range", func() { CreatePool(cross(cur), path, MaxTick+1) })
	testing.SetRealm(testing.NewUserRealm(owner))
	CreatePool(cross(cur), path, MinTick)
	testing.SetRealm(testing.NewUserRealm(owner))
	aborts(t, "tick out of range", func() { SetTick(cross(cur), path, MinTick-1) })
	if s := GetSlot0(path); s.ObservationCardinality() != 1 {
		t.Fatalf("a new pool keeps %d observations, want 1", s.ObservationCardinality())
	}

	// Anyone raises it, tokens in either order; it applies at the next write.
	testing.SetRealm(testing.NewUserRealm(anyone))
	IncreaseObservationCardinalityNext(cross(cur), tokB, tokA, 3000, 1860)
	if s := GetSlot0(path); s.ObservationCardinality() != 1 {
		t.Fatal("cardinality grew before a write")
	}
	testing.SkipHeights(1)
	testing.SetRealm(testing.NewUserRealm(owner))
	SetTick(cross(cur), path, 0)
	if s := GetSlot0(path); s.ObservationCardinality() != 1860 {
		t.Fatalf("cardinality %d after the write, want 1860", s.ObservationCardinality())
	}
	IncreaseObservationCardinalityNext(cross(cur), tokA, tokB, 3000, 10) // never lowers
	testing.SkipHeights(1)
	testing.SetRealm(testing.NewUserRealm(owner))
	SetTick(cross(cur), path, 0)
	if s := GetSlot0(path); s.ObservationCardinality() != 1860 {
		t.Fatalf("cardinality fell to %d", s.ObservationCardinality())
	}

	was := GetImplementationPackagePath()
	testing.SetRealm(testing.NewUserRealm(anyone))
	aborts(t, "only the owner", func() { SetImplementation(cross(cur), "gno.land/r/test/pool/v2") })
	testing.SetRealm(testing.NewUserRealm(owner))
	SetImplementation(cross(cur), "gno.land/r/test/pool/v2")
	if GetImplementationPackagePath() != "gno.land/r/test/pool/v2" {
		t.Fatal("implementation path unchanged")
	}
	testing.SetRealm(testing.NewUserRealm(owner))
	SetImplementation(cross(cur), was)
}
