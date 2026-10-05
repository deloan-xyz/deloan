package markets

import (
	"strings"
	"testing"

	pool "gno.land/r/gnoswap/pool"
)

// The hard limits bind the owner, so they bind any governance that owns
// the markets: no vote can set parameters outside them.
func TestHardLimits(cur realm, t *testing.T) {
	id := rvMarket(cur, t, LOAN, COLL) // LLTV 70%, bonus 8%
	own := Owner()

	queueLLTV := func(lltv, bonus uint64) uint64 {
		testing.SetRealm(testing.NewUserRealm(own))
		return QueueSetParams(cross(cur), id, lltv-10*pct, lltv, bonus, 50*pct, 10*pct,
			1_000_000_000, 1_000_000_000, 1_000_000_000, 2*pct, 5*pct, 75*pct, 80*pct)
	}
	aborts(t, "hard limits", func() { queueLLTV(81*pct, 8*pct) })
	aborts(t, "hard limits", func() { queueLLTV(70*pct, 1*pct) })
	aborts(t, "hard limits", func() { queueLLTV(70*pct, 16*pct) })

	// CheckParams gives front ends the same answer without a transaction.
	if r := CheckParams(60*pct, 70*pct, 8*pct, 50*pct, 10*pct, 1, 1, 1, 2*pct, 5*pct, 75*pct, 80*pct); r != "" {
		t.Fatalf("valid params rejected: %s", r)
	}
	if r := CheckParams(70*pct, 81*pct, 8*pct, 50*pct, 10*pct, 1, 1, 1, 2*pct, 5*pct, 75*pct, 80*pct); !strings.Contains(r, "hard limits") {
		t.Fatalf("81%% LLTV accepted: %q", r)
	}

	// LLTV may fall at most 5 points per change, checked when queued...
	aborts(t, "at most 5 points", func() { queueLLTV(64*pct, 8*pct) })
	a1 := queueLLTV(65*pct, 8*pct)
	a2 := queueLLTV(65*pct, 8*pct)
	// ...and again when executed, so two queued cuts cannot stack.
	testing.SkipHeights(Delay()/5 + 1)
	testing.SetRealm(testing.NewUserRealm(own))
	Execute(cross(cur), a1)
	if got := mustGet(id).M.Params.LLTV; got != 65*pct {
		t.Fatalf("LLTV %d after the first cut", got)
	}
	testing.SetRealm(testing.NewUserRealm(own))
	Execute(cross(cur), a2) // 65 -> 65 is not a further cut
	a3 := queueLLTV(60*pct, 8*pct)
	a4 := queueLLTV(60*pct, 8*pct) // fine against 65 when queued
	testing.SkipHeights(Delay()/5 + 1)
	testing.SetRealm(testing.NewUserRealm(own))
	Execute(cross(cur), a3)
	testing.SetRealm(testing.NewUserRealm(own))
	Execute(cross(cur), a4) // 60 -> 60 again: allowed
	queueLLTV(55*pct, 8*pct) // 60 -> 55: allowed
	aborts(t, "at most 5 points", func() { queueLLTV(55*pct-1, 8*pct) })
	// Raising LLTV is not limited by the step (only by the 80% ceiling).
	queueLLTV(80*pct, 8*pct)
}

// After an unpause, liquidations wait LiquidationGrace so borrowers can act.
func TestLiquidationGraceAfterUnpause(cur realm, t *testing.T) {
	id := rvMarket(cur, t, LOAN, COLL)
	own := Owner()
	fund(cur, alice, "LOAN", 1_000_000)
	Supply(cross(cur), id, 1_000_000)
	fund(cur, bob, "COLL", 1000)
	SupplyCollateral(cross(cur), id, 1000)
	Borrow(cross(cur), id, 600)

	testing.SetRealm(testing.NewUserRealm(own))
	Pause(cross(cur), id)
	pool.StubSet(cross(cur), POOL, -1864, -1864, false) // COLL falls ~17%: bob is underwater
	testing.SetRealm(testing.NewUserRealm(own))
	Unpause(cross(cur), id)

	fund(cur, carol, "LOAN", 10_000)
	aborts(t, "one hour after an unpause", func() { Liquidate(cross(cur), id, bob, 100) })
	if strings.Contains(LiquidatableJSON(id, "", 10), bob.String()) {
		t.Fatal("bob listed as liquidatable during the grace period")
	}

	testing.SkipHeights(LiquidationGrace/5 + 1)
	if !strings.Contains(LiquidatableJSON(id, "", 10), bob.String()) {
		t.Fatal("bob not listed once the grace period is over")
	}
	testing.SetRealm(testing.NewUserRealm(carol))
	Liquidate(cross(cur), id, bob, 100)
}
