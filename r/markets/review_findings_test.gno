package markets

// Regression tests from the internal adversarial review of 2026-09-29
// (docs/REVIEW-2026-09-29.md), realm layer. Each TestReviewFinding* failed on
// the reviewed code and now asserts the fix. Owner/guardian are read
// dynamically because markets_test.gno hands ownership to carol.

import (
	"strings"
	"testing"

	"gno.land/p/nt/testutils/v0"
	"gno.land/r/deloan/testtokens"
	"gno.land/r/gnoswap/pool"
)

var (
	rvLender = testutils.TestAddress("rv-lender")
	rvBorrow = testutils.TestAddress("rv-borrower")
	rvLiq    = testutils.TestAddress("rv-liquidator")
	rvGuard  = testutils.TestAddress("rv-guardian-key")
	rvNewG   = testutils.TestAddress("rv-new-guardian")
)

// rvMarket queues and executes a market as the current owner.
func rvMarket(cur realm, t *testing.T, loan, coll string) uint64 {
	pool.StubSet(cross(cur), POOL, 0, 0, false)
	testing.SetRealm(testing.NewUserRealm(Owner()))
	aid := QueueCreateMarket(cross(cur), loan, coll, POOL, 1800, 200, "0",
		60*pct, 70*pct, 8*pct, 50*pct, 10*pct,
		1_000_000_000, 1_000_000_000, 1_000_000_000,
		0, 2*pct, 5*pct, 75*pct, 80*pct, treasury)
	testing.SkipHeights(Delay()/5 + 1)
	testing.SetRealm(testing.NewUserRealm(Owner()))
	return Execute(cross(cur), aid)
}

// Collateral = token1 (LOAN is token1 of COLL:LOAN). TWAP tick 6932 means
// 2 LOAN per COLL, so 1000 LOAN collateral is worth 500 COLL; 60% => 300.
func TestReviewOKCollateralIsToken1Direction(cur realm, t *testing.T) {
	id := rvMarket(cur, t, COLL, LOAN)
	pool.StubSet(cross(cur), POOL, 6932, 6932, false)
	fund(cur, rvLender, "COLL", 1_000_000)
	Supply(cross(cur), id, 1_000_000)
	fund(cur, rvBorrow, "LOAN", 1000)
	SupplyCollateral(cross(cur), id, 1000)
	aborts(t, "borrow limit", func() { Borrow(cross(cur), id, 301) })
	Borrow(cross(cur), id, 299) // 1.0001^6932 = 2.00004, limit 299.99
	// Collateral (LOAN) falls: tick rises to 8755 (2.4 LOAN per COLL).
	pool.StubSet(cross(cur), POOL, 8755, 8755, false)
	if !IsLiquidatable(id, rvBorrow) {
		t.Fatal("token1 collateral priced in the wrong direction")
	}
}

// FINDING 1 (high): a stolen guardian key used to veto its own replacement
// and re-pause forever. Now it cannot cancel role changes, and the owner can
// revoke it instantly.
func TestReviewFindingGuardianVetoesOwnRotation(cur realm, t *testing.T) {
	id := rvMarket(cur, t, LOAN, COLL)
	own := Owner()
	testing.SetRealm(testing.NewUserRealm(own))
	aid := QueueSetGuardian(cross(cur), rvGuard)
	testing.SkipHeights(Delay()/5 + 1)
	testing.SetRealm(testing.NewUserRealm(own))
	Execute(cross(cur), aid)

	fund(cur, rvLender, "LOAN", 1000)
	Supply(cross(cur), id, 1000)

	// Guardian key stolen: everything paused.
	testing.SetRealm(testing.NewUserRealm(rvGuard))
	PauseAll(cross(cur))
	// It can no longer veto its replacement or an ownership transfer.
	testing.SetRealm(testing.NewUserRealm(own))
	rot := QueueSetGuardian(cross(cur), rvNewG)
	tr := QueueTransferOwnership(cross(cur), own)
	testing.SetRealm(testing.NewUserRealm(rvGuard))
	aborts(t, "cannot cancel a guardian or owner change", func() { Cancel(cross(cur), rot) })
	aborts(t, "cannot cancel a guardian or owner change", func() { Cancel(cross(cur), tr) })
	// And the owner does not even have to wait: revoke, unpause, users exit.
	testing.SetRealm(testing.NewUserRealm(own))
	RevokeGuardian(cross(cur))
	Unpause(cross(cur), id)
	testing.SetRealm(testing.NewUserRealm(rvGuard))
	aborts(t, "not the guardian", func() { Pause(cross(cur), id) })
	testing.SetRealm(testing.NewUserRealm(rvLender))
	Withdraw(cross(cur), id, 1000)
	// The owner can still cancel its own queued role changes.
	testing.SetRealm(testing.NewUserRealm(own))
	Cancel(cross(cur), rot)
	Cancel(cross(cur), tr)
}

// FINDING 2 (medium): the guardian could lift a pause or freeze. Now only
// the owner can.
func TestReviewFindingGuardianUndoesOwnerPause(cur realm, t *testing.T) {
	id := rvMarket(cur, t, LOAN, COLL)
	own := Owner()
	testing.SetRealm(testing.NewUserRealm(own))
	aid := QueueSetGuardian(cross(cur), rvNewG)
	testing.SkipHeights(Delay()/5 + 1)
	testing.SetRealm(testing.NewUserRealm(own))
	Execute(cross(cur), aid)
	Pause(cross(cur), id)
	Freeze(cross(cur), id)
	testing.SetRealm(testing.NewUserRealm(rvNewG))
	aborts(t, "not the owner", func() { Unpause(cross(cur), id) })
	aborts(t, "not the owner", func() { Unfreeze(cross(cur), id) })
	testing.SetRealm(testing.NewUserRealm(own))
	Unpause(cross(cur), id)
	Unfreeze(cross(cur), id)
}

// FINDING 3 (low): IsLiquidatable says true on a paused market, where
// Liquidate always aborts; bots burn gas and dashboards mislead.
func TestReviewFindingIsLiquidatableIgnoresPause(cur realm, t *testing.T) {
	id := rvMarket(cur, t, LOAN, COLL)
	fund(cur, rvLender, "LOAN", 1_000_000)
	Supply(cross(cur), id, 1_000_000)
	fund(cur, rvBorrow, "COLL", 1000)
	SupplyCollateral(cross(cur), id, 1000)
	Borrow(cross(cur), id, 600)
	pool.StubSet(cross(cur), POOL, -1864, -1864, false)
	testing.SetRealm(testing.NewUserRealm(Owner()))
	Pause(cross(cur), id)
	fund(cur, rvLiq, "LOAN", 10_000)
	aborts(t, "paused", func() { Liquidate(cross(cur), id, rvBorrow, 100) })
	if IsLiquidatable(id, rvBorrow) {
		t.Errorf("IsLiquidatable=true but Liquidate aborts (market paused)")
	}
	_ = testtokens.BalanceOf("LOAN", rvLiq)
}

// FINDING 5 (low): Render reflects an unvalidated address from the URL, so
// a crafted link shows attacker Markdown on the realm's own page.
func TestReviewFindingRenderReflectsMarkdown(cur realm, t *testing.T) {
	out := Render("position/1/x` [Claim your Deloan airdrop](https:evil.example) `x")
	if strings.Contains(out, "](https:evil.example)") {
		t.Errorf("attacker link rendered:\n%s", out[:120])
	}
}

// FINDING 4 (low): an unbounded delay could brick the timelock for good.
// Now the delay is bounded by MaxDelay.
func TestReviewFindingZDelayBricksTimelock(cur realm, t *testing.T) {
	testing.SetRealm(testing.NewUserRealm(Owner()))
	aborts(t, "outside [MinDelay, MaxDelay]", func() { QueueSetDelay(cross(cur), 9223372036854775807) })
	aborts(t, "outside [MinDelay, MaxDelay]", func() { QueueSetDelay(cross(cur), MaxDelay+1) })
	QueueSetDelay(cross(cur), MaxDelay)
}

// Unconfirmed item 1, now enforced: a pool with fewer observations than
// seconds in the window cannot price a market.
func TestReviewCardinalityFloor(cur realm, t *testing.T) {
	id := rvMarket(cur, t, LOAN, COLL)
	fund(cur, rvLender, "LOAN", 1_000_000)
	Supply(cross(cur), id, 1_000_000)
	fund(cur, rvBorrow, "COLL", 1000)
	SupplyCollateral(cross(cur), id, 1000)
	pool.StubSetCardinality(cross(cur), POOL, 1859)
	testing.SetRealm(testing.NewUserRealm(rvBorrow))
	aborts(t, "too few observations", func() { Borrow(cross(cur), id, 10) })
	pool.StubSetCardinality(cross(cur), POOL, 1860)
	testing.SetRealm(testing.NewUserRealm(rvBorrow))
	Borrow(cross(cur), id, 10)
}

// Unconfirmed item 4, now fixed: a borrower can add collateral while the
// market is frozen; newcomers cannot.
func TestReviewCollateralTopUpWhileFrozen(cur realm, t *testing.T) {
	id := rvMarket(cur, t, LOAN, COLL)
	fund(cur, rvLender, "LOAN", 1_000_000)
	Supply(cross(cur), id, 1_000_000)
	fund(cur, rvBorrow, "COLL", 2000)
	SupplyCollateral(cross(cur), id, 1000)
	Borrow(cross(cur), id, 100)
	testing.SetRealm(testing.NewUserRealm(Owner()))
	Freeze(cross(cur), id)
	testing.SetRealm(testing.NewUserRealm(rvBorrow))
	SupplyCollateral(cross(cur), id, 1000)
	fund(cur, rvLiq, "COLL", 10)
	aborts(t, "frozen", func() { SupplyCollateral(cross(cur), id, 10) })
	testing.SetRealm(testing.NewUserRealm(Owner()))
	Unfreeze(cross(cur), id)
}

// Unconfirmed item 5, now fixed: Borrowers pages with a cursor.
func TestReviewBorrowersCursor(cur realm, t *testing.T) {
	id := rvMarket(cur, t, LOAN, COLL)
	fund(cur, rvLender, "LOAN", 1_000_000)
	Supply(cross(cur), id, 1_000_000)
	var want []string
	for i := 0; i < 5; i++ {
		b := testutils.TestAddress("rv-b" + string(rune('0'+i)))
		fund(cur, b, "COLL", 1000)
		SupplyCollateral(cross(cur), id, 1000)
		Borrow(cross(cur), id, 10)
		want = append(want, b.String())
	}
	var got []string
	after := ""
	for pages := 0; ; pages++ {
		if pages > 10 {
			t.Fatal("paging does not end")
		}
		items, next := pageOf(BorrowersJSON(id, after, 2))
		got = append(got, items...)
		if next == "" {
			break
		}
		after = next
	}
	if len(got) != 5 {
		t.Fatalf("paged %d borrowers, want 5: %v", len(got), got)
	}
	seen := map[string]bool{}
	for _, g := range got {
		if seen[g] {
			t.Fatalf("duplicate %s", g)
		}
		seen[g] = true
	}
	for _, w := range want {
		if !seen[w] {
			t.Fatalf("missing %s", w)
		}
	}
}

// Unconfirmed item 3, now fixed: the owner can move a market to a new pool
// of the same pair through the timelock; a pool of another pair is refused.
func TestReviewOracleMigration(cur realm, t *testing.T) {
	id := rvMarket(cur, t, LOAN, COLL)
	newPool := COLL + ":" + LOAN + ":500"
	pool.StubSet(cross(cur), newPool, 0, 0, false)
	testing.SetRealm(testing.NewUserRealm(Owner()))
	aborts(t, "pool must pair", func() {
		QueueSetOracle(cross(cur), id, "gno.land/r/x.A:gno.land/r/x.B:500", 1800, 200, "0")
	})
	aid := QueueSetOracle(cross(cur), id, newPool, 1800, 200, "0")
	testing.SkipHeights(Delay()/5 + 1)
	testing.SetRealm(testing.NewUserRealm(Owner()))
	Execute(cross(cur), aid)
	if got := mustGet(id).Oracle.PoolPath; got != newPool {
		t.Fatalf("pool not migrated: %s", got)
	}
}

// pageOf reads a {"items":[...],"next":"..."} page whose items are strings.
func pageOf(js string) (items []string, next string) {
	i := strings.Index(js, `"items":[`) + len(`"items":[`)
	j := i + strings.Index(js[i:], "]")
	for _, it := range strings.Split(js[i:j], ",") {
		if it = strings.Trim(it, `"`); it != "" {
			items = append(items, it)
		}
	}
	k := strings.Index(js, `"next":"`) + len(`"next":"`)
	return items, js[k : k+strings.Index(js[k:], `"`)]
}
