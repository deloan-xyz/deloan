package pool

import "testing"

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
