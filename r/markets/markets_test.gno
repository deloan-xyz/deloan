package markets

import (
	"strings"
	"testing"

	"chain"

	"gno.land/p/nt/testutils/v0"
	"gno.land/p/nt/ufmt/v0"
	"gno.land/r/deloan/testtokens"
	halt "gno.land/r/gnoswap/halt/v1"
	"gno.land/r/gnoswap/pool"
)

const (
	COLL = "gno.land/r/deloan/testtokens.COLL"
	LOAN = "gno.land/r/deloan/testtokens.LOAN"
	// GnoSwap orders tokens lexically: COLL is token0, LOAN token1, so tick t
	// means 1.0001^t LOAN per COLL.
	POOL = COLL + ":" + LOAN + ":3000"
	pct  = uint64(10_000_000_000_000_000)
)

var (
	admin    = testutils.TestAddress("deloan-admin")
	alice    = testutils.TestAddress("alice")
	bob      = testutils.TestAddress("bob")
	carol    = testutils.TestAddress("carol")
	mallory  = testutils.TestAddress("mallory")
	treasury = testutils.TestAddress("treasury")
	self     = chain.PackageAddress("gno.land/r/deloan/markets")
)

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

func fund(cur realm, who address, sym string, amount int64) {
	testtokens.Mint(cross(cur), sym, who, amount)
	testing.SetRealm(testing.NewUserRealm(who))
	testtokens.Approve(cross(cur), sym, self, amount)
}

// createMarket queues and executes a COLL-collateral LOAN market.
func createMarket(cur realm, t *testing.T) uint64 {
	pool.StubSet(cross(cur), POOL, 0, 0, false)
	testing.SetRealm(testing.NewUserRealm(admin))
	aid := QueueCreateMarket(cross(cur), LOAN, COLL, POOL, 1800, 200, "0",
		60*pct, 70*pct, 8*pct, 50*pct, 10*pct,
		1_000_000_000, 1_000_000_000, 1_000_000_000,
		0, 2*pct, 5*pct, 75*pct, 80*pct, treasury)
	aborts(t, "timelock", func() { Execute(cross(cur), aid) })
	testing.SkipHeights(LaunchDelay/5 + 1)
	testing.SetRealm(testing.NewUserRealm(admin))
	return Execute(cross(cur), aid)
}

func TestLifecycle(cur realm, t *testing.T) {
	id := createMarket(cur, t)

	// alice supplies loan liquidity.
	fund(cur, alice, "LOAN", 1_000_000)
	Supply(cross(cur), id, 1_000_000)
	if got := testtokens.BalanceOf("LOAN", self); got != 1_000_000 {
		t.Fatalf("realm holds %d LOAN", got)
	}

	// bob posts 1000 COLL and borrows up to 60% at price 1.0.
	fund(cur, bob, "COLL", 1000)
	SupplyCollateral(cross(cur), id, 1000)
	aborts(t, "borrow limit", func() { Borrow(cross(cur), id, 601) })
	Borrow(cross(cur), id, 600)
	if got := testtokens.BalanceOf("LOAN", bob); got != 600 {
		t.Fatalf("bob received %d", got)
	}
	aborts(t, "borrow limit", func() { WithdrawCollateral(cross(cur), id, 1) })

	// The oracle refuses new risk while spot runs away from the TWAP.
	pool.StubSet(cross(cur), POOL, 0, 500, false)
	testing.SetRealm(testing.NewUserRealm(bob))
	aborts(t, "too far from TWAP", func() { Borrow(cross(cur), id, 1) })

	// And refuses everything price-dependent when it cannot be read.
	pool.StubSet(cross(cur), POOL, 0, 0, true)
	testing.SetRealm(testing.NewUserRealm(bob))
	aborts(t, "oracle unavailable", func() { Borrow(cross(cur), id, 1) })
	testing.SetRealm(testing.NewUserRealm(carol))
	aborts(t, "oracle unavailable", func() { Liquidate(cross(cur), id, bob, 100) })

	// A GnoSwap halt makes the price unavailable, even though the pool
	// still answers reads; exits keep working.
	pool.StubSet(cross(cur), POOL, 0, 0, false)
	halt.StubSet(cross(cur), true, false)
	testing.SetRealm(testing.NewUserRealm(bob))
	aborts(t, "GnoSwap is halted", func() { Borrow(cross(cur), id, 1) })
	halt.StubSet(cross(cur), false, true)
	testing.SetRealm(testing.NewUserRealm(bob))
	aborts(t, "GnoSwap is halted", func() { Borrow(cross(cur), id, 1) })
	halt.StubSet(cross(cur), false, false)

	// Healthy positions cannot be liquidated.
	pool.StubSet(cross(cur), POOL, 0, 0, false)
	fund(cur, carol, "LOAN", 10_000)
	aborts(t, "healthy", func() { Liquidate(cross(cur), id, bob, 100) })

	// COLL falls ~17% (tick -1864 => 0.83): liquidatable, and the spot
	// deviation does NOT block liquidation.
	pool.StubSet(cross(cur), POOL, -1864, -1000, false)
	if !IsLiquidatable(id, bob) {
		t.Fatal("bob should be liquidatable")
	}
	testing.SetRealm(testing.NewUserRealm(carol))
	Liquidate(cross(cur), id, bob, 10_000)
	repaid := 10_000 - testtokens.BalanceOf("LOAN", carol)
	seized := testtokens.BalanceOf("COLL", carol)
	if repaid < 299 || repaid > 301 || seized < 385 || seized > 395 {
		t.Fatalf("liquidation repaid %d seized %d", repaid, seized)
	}

	// Money is conserved: the realm holds exactly what its books say.
	_, debt, coll := PositionOf(id, bob)
	if got := testtokens.BalanceOf("COLL", self); got != coll {
		t.Fatalf("realm COLL %d != bob's collateral %d", got, coll)
	}
	if got := testtokens.BalanceOf("LOAN", self); got != 1_000_000-600+repaid {
		t.Fatalf("realm LOAN %d", got)
	}

	// bob repays in full; offering more than owed pulls only the debt.
	fund(cur, bob, "LOAN", debt+100)
	Repay(cross(cur), id, debt+100)
	if _, d, _ := PositionOf(id, bob); d != 0 {
		t.Fatalf("debt left %d", d)
	}
	if got := testtokens.BalanceOf("LOAN", bob); got != 600+100 {
		t.Fatalf("repay pulled wrong amount; bob has %d", got)
	}
	pool.StubSet(cross(cur), POOL, -1864, -1864, false)
	testing.SetRealm(testing.NewUserRealm(bob))
	WithdrawCollateral(cross(cur), id, coll)

	// alice exits with everything she is owed.
	testing.SetRealm(testing.NewUserRealm(alice))
	Withdraw(cross(cur), id, 1<<62)
	if got := testtokens.BalanceOf("LOAN", alice); got < 1_000_000 {
		t.Fatalf("alice got back %d", got)
	}

	if !strings.Contains(Render(""), "LOAN / COLL") {
		t.Fatal("home render missing market")
	}
	_ = Render("market/1")
	_ = Render("admin")
	_ = Render("position/1/" + bob.String())
}

func TestGuardianAndTimelock(cur realm, t *testing.T) {
	id := createMarket(cur, t)

	// Only the guardian (or owner) can pause; nobody else.
	testing.SetRealm(testing.NewUserRealm(mallory))
	aborts(t, "not the guardian", func() { Pause(cross(cur), id) })
	aborts(t, "not the owner", func() { QueueSetGuardian(cross(cur), mallory) })

	fund(cur, alice, "LOAN", 5000)
	Supply(cross(cur), id, 5000)
	fund(cur, bob, "COLL", 1000)
	SupplyCollateral(cross(cur), id, 1000)
	Borrow(cross(cur), id, 100)

	testing.SetRealm(testing.NewUserRealm(admin))
	Pause(cross(cur), id)
	testing.SetRealm(testing.NewUserRealm(alice))
	aborts(t, "paused", func() { Withdraw(cross(cur), id, 1) })
	// Repaying stays open while paused.
	fund(cur, bob, "LOAN", 10)
	Repay(cross(cur), id, 10)
	testing.SetRealm(testing.NewUserRealm(admin))
	Unpause(cross(cur), id)

	// Frozen: no new exposure, exits still work.
	Freeze(cross(cur), id)
	fund(cur, carol, "LOAN", 10)
	aborts(t, "frozen", func() { Supply(cross(cur), id, 10) })
	testing.SetRealm(testing.NewUserRealm(alice))
	Withdraw(cross(cur), id, 100)
	testing.SetRealm(testing.NewUserRealm(admin))
	Unfreeze(cross(cur), id)

	// The guardian can veto a queued owner action.
	aid := QueueSetDelay(cross(cur), MinDelay)
	Cancel(cross(cur), aid)
	testing.SkipHeights(LaunchDelay/5 + 1)
	testing.SetRealm(testing.NewUserRealm(admin))
	aborts(t, "no such queued action", func() { Execute(cross(cur), aid) })

	// Delay can never drop below the minimum.
	aborts(t, "outside [MinDelay, MaxDelay]", func() { QueueSetDelay(cross(cur), MinDelay-1) })

	// A parameter change applies only after the delay, and expires if left.
	aid = QueueSetParams(cross(cur), id,
		50*pct, 70*pct, 8*pct, 50*pct, 10*pct,
		1_000_000_000, 1_000_000_000, 1_000_000_000,
		0, 2*pct, 5*pct, 75*pct, 80*pct)
	testing.SkipHeights((LaunchDelay+GracePeriod)/5 + 2)
	testing.SetRealm(testing.NewUserRealm(admin))
	aborts(t, "expired", func() { Execute(cross(cur), aid) })

	// Unsafe parameters are refused at queue time, not at execution.
	aborts(t, "MaxLTV", func() {
		QueueSetParams(cross(cur), id,
			80*pct, 70*pct, 8*pct, 50*pct, 10*pct,
			1_000_000_000, 1_000_000_000, 1_000_000_000,
			0, 2*pct, 5*pct, 75*pct, 80*pct)
	})

	// Ownership moves only when the new owner accepts.
	aid = QueueTransferOwnership(cross(cur), carol)
	testing.SkipHeights(LaunchDelay/5 + 1)
	testing.SetRealm(testing.NewUserRealm(admin))
	Execute(cross(cur), aid)
	if Owner() != admin {
		t.Fatal("owner changed before acceptance")
	}
	testing.SetRealm(testing.NewUserRealm(mallory))
	aborts(t, "pending owner", func() { AcceptOwnership(cross(cur)) })
	testing.SetRealm(testing.NewUserRealm(carol))
	AcceptOwnership(cross(cur))
	if Owner() != carol {
		t.Fatal("ownership not transferred")
	}
}

func TestMarketCreationValidation(cur realm, t *testing.T) {
	pool.StubSet(cross(cur), POOL, 0, 0, false)
	// TestGuardianAndTimelock hands ownership to carol; use whoever owns now.
	testing.SetRealm(testing.NewUserRealm(Owner()))
	aborts(t, "pool must pair", func() {
		QueueCreateMarket(cross(cur), LOAN, COLL, "gno.land/r/x.A:gno.land/r/x.B:3000", 1800, 200, "0",
			60*pct, 70*pct, 8*pct, 50*pct, 10*pct, 1, 1, 1, 0, 2*pct, 5*pct, 75*pct, 80*pct, treasury)
	})
	aborts(t, "window", func() {
		QueueCreateMarket(cross(cur), LOAN, COLL, POOL, 60, 200, "0",
			60*pct, 70*pct, 8*pct, 50*pct, 10*pct, 1, 1, 1, 0, 2*pct, 5*pct, 75*pct, 80*pct, treasury)
	})
	aborts(t, "bonus", func() {
		QueueCreateMarket(cross(cur), LOAN, COLL, POOL, 1800, 200, "0",
			60*pct, 95*pct, 10*pct, 50*pct, 10*pct, 1, 1, 1, 0, 2*pct, 5*pct, 75*pct, 80*pct, treasury)
	})
}

func TestAdminRenderIsReadable(cur realm, t *testing.T) {
	if got := duration(48 * 3600); got != "48 h" {
		t.Errorf("duration 48h: %q", got)
	}
	if got := duration(5400); got != "1 h 30 min" {
		t.Errorf("duration 90min: %q", got)
	}
	if got := duration(60); got != "1 min" {
		t.Errorf("duration 60s: %q", got)
	}
	if got := utc(1790648387); got != "2026-09-29 02:19 UTC" {
		t.Errorf("utc: %q", got)
	}
}

func TestJSONViews(cur realm, t *testing.T) {
	id := rvMarket(cur, t, LOAN, COLL)
	fund(cur, alice, "LOAN", 1_000_000)
	Supply(cross(cur), id, 1_000_000)
	fund(cur, bob, "COLL", 1000)
	SupplyCollateral(cross(cur), id, 1000)
	Borrow(cross(cur), id, 500)
	if realmAddress() != chain.PackageAddress("gno.land/r/deloan/markets") {
		t.Fatal("self address")
	}
	for name, js := range map[string]string{
		"markets":      MarketsJSON(),
		"position":     PositionJSON(id, bob),
		"wallet":       WalletJSON(bob),
		"liquidatable": LiquidatableJSON(id, "", 50),
		"admin":        AdminJSON(),
	} {
		if !strings.HasPrefix(js, "{") && !strings.HasPrefix(js, "[") || strings.Count(js, "{") != strings.Count(js, "}") {
			t.Errorf("%s: malformed JSON %s", name, js)
		}
	}
	p := PositionJSON(id, bob)
	for _, want := range []string{`"debt":"500"`, `"collateral":"1000"`, `"maxBorrow":"100"`, `"liquidatable":false`, `"liquidationPrice":"`} {
		if !strings.Contains(p, want) {
			t.Errorf("position JSON lacks %s: %s", want, p)
		}
	}
	if w := WalletJSON(bob); !strings.Contains(w, `"key":"`+COLL+`"`) {
		t.Errorf("wallet JSON: %s", w)
	}
	if got := jsonString("a\"b\\c\n"); got != `"a\"b\\c\u000a"` {
		t.Errorf("jsonString: %s", got)
	}
}
