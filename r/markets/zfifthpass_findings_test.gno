package markets

// Regression tests from the fifth pass (docs/audit/FIFTH-PASS-2026-12-07.md),
// realm layer. Each reproduces a finding's proof through the public entry
// points and asserts the fix. Owner and guardian are read dynamically.
//
// The leading z sorts this file last: gno runs test files in name order, and
// markets_test.gno expects a realm no other test has touched.

import (
	"strings"
	"testing"

	"gno.land/p/deloan/market"
	"gno.land/p/deloan/wmath"
	"gno.land/p/nt/testutils/v0"
	"gno.land/r/gnoswap/pool"
)

var (
	fpLender = testutils.TestAddress("fp-lender")
	fpBorrow = testutils.TestAddress("fp-borrower")
	fpLiq    = testutils.TestAddress("fp-liquidator")
	fpIdle   = testutils.TestAddress("fp-idle")
	fpQ      = testutils.TestAddress("fp-q")
	fpGuard  = testutils.TestAddress("fp-guardian")
	fpVictim = testutils.TestAddress("fp-victim")
)

// fpMarket queues and executes a LOAN market against COLL with the given
// collateral cap and minimum debt.
func fpMarket(cur realm, t *testing.T, collateralCap, minDebt int64) uint64 {
	pool.StubSet(cross(cur), POOL, 0, 0, false)
	testing.SetRealm(testing.NewUserRealm(Owner()))
	aid := QueueCreateMarket(cross(cur), LOAN, COLL, POOL, 1800, 200, "0",
		60*pct, 70*pct, 8*pct, 50*pct, 10*pct,
		1_000_000_000, 1_000_000_000, collateralCap, minDebt,
		2*pct, 5*pct, 75*pct, 80*pct, treasury)
	testing.SkipHeights(Delay()/5 + 1)
	testing.SetRealm(testing.NewUserRealm(Owner()))
	return Execute(cross(cur), aid)
}

// V1 through the realm: a lone borrower and a helper cycle tiny borrows and
// full repayments; afterwards an ordinary borrower can still repay and
// withdraw, and shares per asset stayed bounded throughout.
func TestFifthPassV1RealmShareInflation(cur realm, t *testing.T) {
	id := fpMarket(cur, t, 1_000_000_000, 0)
	fund(cur, fpLender, "LOAN", 1_000_000)
	Supply(cross(cur), id, 1_000_000)
	fund(cur, fpBorrow, "COLL", 100_000)
	SupplyCollateral(cross(cur), id, 100_000)
	Borrow(cross(cur), id, 50_000)
	testing.SkipHeights(6)
	fund(cur, fpBorrow, "LOAN", 60_000)
	Repay(cross(cur), id, PositionDebt(id, fpBorrow)-2)
	fund(cur, fpQ, "COLL", 1_000)
	SupplyCollateral(cross(cur), id, 1_000)
	fund(cur, fpQ, "LOAN", 10_000)
	for i := 0; i < 60; i++ {
		testing.SetRealm(testing.NewUserRealm(fpQ))
		Borrow(cross(cur), id, 1)
		testing.SetRealm(testing.NewUserRealm(fpQ))
		Repay(cross(cur), id, 1_000)
		testing.SetRealm(testing.NewUserRealm(fpBorrow))
		Borrow(cross(cur), id, 1)
		m := mustGet(id).M
		s := wmath.Add(m.TotalBorrowShares, wmath.U(wmath.VirtualShares))
		a := wmath.Add(m.TotalBorrowAssets, wmath.U(wmath.VirtualAssets))
		if s.Gt(wmath.MulDivDown(a, wmath.U(2*wmath.VirtualShares), wmath.U(1))) {
			t.Fatalf("cycle %d: shares %s against assets %s", i, m.TotalBorrowShares.Dec(), m.TotalBorrowAssets.Dec())
		}
	}
	fund(cur, fpVictim, "COLL", 10_000)
	SupplyCollateral(cross(cur), id, 10_000)
	Borrow(cross(cur), id, 5_000)
	fund(cur, fpVictim, "LOAN", 10_000)
	Repay(cross(cur), id, 10_000)
	testing.SetRealm(testing.NewUserRealm(fpVictim))
	WithdrawCollateral(cross(cur), id, 10_000)
}

// PositionDebt is a test shorthand for the debt PositionOf reports.
func PositionDebt(id uint64, a address) int64 {
	_, d, _ := PositionOf(id, a)
	return d
}

// V9: the owner pauses (instantly) and queues an oracle move; the change may
// not apply while the market is paused, nor until one full delay after the
// unpause, so suppliers always get the delay with withdrawals open.
func TestFifthPassV9PauseCannotTrapUsersThroughTheDelay(cur realm, t *testing.T) {
	id := fpMarket(cur, t, 1_000_000_000, 0)
	own := Owner()
	fund(cur, fpLender, "LOAN", 1_000_000)
	Supply(cross(cur), id, 1_000_000)
	other := COLL + ":" + LOAN + ":500"
	pool.StubSet(cross(cur), other, 0, 0, false)

	testing.SetRealm(testing.NewUserRealm(own))
	Pause(cross(cur), id)
	testing.SetRealm(testing.NewUserRealm(own))
	aid := QueueSetOracle(cross(cur), id, other, 600, 2000, "0")
	testing.SkipHeights(Delay()/5 + 2)
	testing.SetRealm(testing.NewUserRealm(own))
	aborts(t, "full delay", func() { Execute(cross(cur), aid) })

	testing.SetRealm(testing.NewUserRealm(own))
	Unpause(cross(cur), id)
	// The pause lasted over an hour, so withdrawals wait the full grace with
	// liquidations (fourth pass D1), and the delay counts from their reopening.
	testing.SetRealm(testing.NewUserRealm(fpLender))
	aborts(t, "withdrawals wait", func() { Withdraw(cross(cur), id, 1) })
	testing.SkipHeights(LiquidationGrace/5 + 1)
	testing.SetRealm(testing.NewUserRealm(fpLender))
	Withdraw(cross(cur), id, 1) // users can leave now ...
	testing.SetRealm(testing.NewUserRealm(own))
	aborts(t, "full delay", func() { Execute(cross(cur), aid) }) // ... and get the whole delay to do it
	testing.SkipHeights(Delay()/5 + 1)
	testing.SetRealm(testing.NewUserRealm(own))
	Execute(cross(cur), aid)
	if OraclePool(id) != other {
		t.Fatal("the change did not apply after the delay")
	}
	pool.StubSet(cross(cur), POOL, 0, 0, false)
}

// V9: revoking a separate guardian removes the only veto, so every queued
// change restarts a full delay from the revocation.
func TestFifthPassV9RevokeGuardianRestartsTheDelay(cur realm, t *testing.T) {
	id := fpMarket(cur, t, 1_000_000_000, 0)
	own := Owner()
	testing.SetRealm(testing.NewUserRealm(own))
	gid := QueueSetGuardian(cross(cur), fpGuard)
	testing.SkipHeights(Delay()/5 + 1)
	testing.SetRealm(testing.NewUserRealm(own))
	Execute(cross(cur), gid)
	if Guardian() != fpGuard {
		t.Fatal("setup: guardian not set")
	}
	testing.SetRealm(testing.NewUserRealm(own))
	aid := QueueSetParams(cross(cur), id, 60*pct, 70*pct, 8*pct, 50*pct, 10*pct,
		1_000_000_000, 1_000_000_000, 1_000_000_000, 0, 2*pct, 5*pct, 75*pct, 80*pct)
	testing.SkipHeights(Delay()/5 - 10) // nearly ready
	testing.SetRealm(testing.NewUserRealm(own))
	RevokeGuardian(cross(cur))
	testing.SkipHeights(12) // past the original ETA
	testing.SetRealm(testing.NewUserRealm(own))
	aborts(t, "timelock", func() { Execute(cross(cur), aid) })
	testing.SkipHeights(Delay() / 5)
	testing.SetRealm(testing.NewUserRealm(own))
	Execute(cross(cur), aid)
}

// V10: an oracle re-approval pins the implementation that was live when it
// was queued; if GnoSwap swaps it again inside the delay, Execute refuses.
func TestFifthPassV10ImplementationPinnedAtQueueTime(cur realm, t *testing.T) {
	id := fpMarket(cur, t, 1_000_000_000, 0)
	was := pool.GetImplementationPackagePath()
	pool.StubSetImpl(cross(cur), "gno.land/r/gnoswap/pool/v2")
	testing.SetRealm(testing.NewUserRealm(Owner()))
	aid := QueueSetOracle(cross(cur), id, "", 1800, 200, "0")
	if !strings.Contains(AdminJSON(), `"impl":"gno.land/r/gnoswap/pool/v2"`) {
		t.Fatalf("the queue does not show the implementation under review: %s", AdminJSON())
	}
	pool.StubSetImpl(cross(cur), "gno.land/r/evil/pool/impl")
	testing.SkipHeights(Delay()/5 + 1)
	testing.SetRealm(testing.NewUserRealm(Owner()))
	aborts(t, "implementation changed", func() { Execute(cross(cur), aid) })
	pool.StubSetImpl(cross(cur), "gno.land/r/gnoswap/pool/v2")
	testing.SetRealm(testing.NewUserRealm(Owner()))
	Execute(cross(cur), aid)
	if !strings.Contains(MarketJSON(id), `"status":"ok"`) {
		t.Fatalf("re-approved market not priced: %s", MarketJSON(id))
	}
	pool.StubSetImpl(cross(cur), was)
}

// V26: the grace after an unpause lasts as long as the pause did (at most
// LiquidationGrace), so Pause and Unpause in one transaction hold nothing off.
func TestFifthPassV26GraceNoLongerThanThePause(cur realm, t *testing.T) {
	id := fpMarket(cur, t, 1_000_000_000, 0)
	own := Owner()
	fund(cur, fpLender, "LOAN", 1_000_000)
	Supply(cross(cur), id, 1_000_000)
	fund(cur, fpBorrow, "COLL", 1000)
	SupplyCollateral(cross(cur), id, 1000)
	Borrow(cross(cur), id, 600)
	pool.StubSet(cross(cur), POOL, -1864, -1864, false) // underwater
	fund(cur, fpLiq, "LOAN", 100_000)

	testing.SetRealm(testing.NewUserRealm(own))
	Pause(cross(cur), id)
	testing.SetRealm(testing.NewUserRealm(own))
	Unpause(cross(cur), id)
	if !IsLiquidatable(id, fpBorrow) {
		t.Fatal("a pause and unpause in one block held liquidations off")
	}

	// A ten-minute pause buys ten minutes.
	testing.SetRealm(testing.NewUserRealm(own))
	Pause(cross(cur), id)
	testing.SkipHeights(120)
	testing.SetRealm(testing.NewUserRealm(own))
	Unpause(cross(cur), id)
	testing.SetRealm(testing.NewUserRealm(fpLiq))
	aborts(t, "after an unpause", func() { Liquidate(cross(cur), id, fpBorrow, 100) })
	testing.SkipHeights(121)
	testing.SetRealm(testing.NewUserRealm(fpLiq))
	Liquidate(cross(cur), id, fpBorrow, 100)
	pool.StubSet(cross(cur), POOL, 0, 0, false)
}

// V11 through the realm: an idle deposit fills the collateral cap, and the
// borrower can still top up to defend the loan.
func TestFifthPassV11RealmTopUpPastFullCap(cur realm, t *testing.T) {
	id := fpMarket(cur, t, 2000, 0)
	fund(cur, fpLender, "LOAN", 1_000_000)
	Supply(cross(cur), id, 1_000_000)
	fund(cur, fpBorrow, "COLL", 1500)
	SupplyCollateral(cross(cur), id, 1000)
	Borrow(cross(cur), id, 600)
	fund(cur, fpIdle, "COLL", 1000)
	SupplyCollateral(cross(cur), id, 1000) // the cap is full
	pool.StubSet(cross(cur), POOL, -1000, -1000, false)
	testing.SetRealm(testing.NewUserRealm(fpBorrow))
	SupplyCollateral(cross(cur), id, 500)
	testing.SetRealm(testing.NewUserRealm(fpBorrow))
	aborts(t, "collateral cap", func() { Borrow(cross(cur), id, 1) })
	testing.SetRealm(testing.NewUserRealm(fpIdle))
	WithdrawCollateral(cross(cur), id, 1000)
	pool.StubSet(cross(cur), POOL, 0, 0, false)
	testing.SetRealm(testing.NewUserRealm(fpBorrow))
	Borrow(cross(cur), id, 1)
}

// V28 through the realm: the minimum debt is a market parameter, shown in
// MarketJSON and enforced on borrows and partial repayments.
func TestFifthPassV28RealmMinimumDebt(cur realm, t *testing.T) {
	id := fpMarket(cur, t, 1_000_000_000, 100)
	if !strings.Contains(MarketJSON(id), `"minDebt":"100"`) {
		t.Fatalf("minDebt missing: %s", MarketJSON(id))
	}
	fund(cur, fpLender, "LOAN", 1_000_000)
	Supply(cross(cur), id, 1_000_000)
	fund(cur, fpBorrow, "COLL", 1000)
	SupplyCollateral(cross(cur), id, 1000)
	testing.SetRealm(testing.NewUserRealm(fpBorrow))
	aborts(t, "minimum debt", func() { Borrow(cross(cur), id, 99) })
	testing.SetRealm(testing.NewUserRealm(fpBorrow))
	Borrow(cross(cur), id, 150)
	fund(cur, fpBorrow, "LOAN", 1_000)
	aborts(t, "minimum debt", func() { Repay(cross(cur), id, 100) })
	testing.SetRealm(testing.NewUserRealm(fpBorrow))
	Repay(cross(cur), id, 1_000) // in full
	if r := CheckParams(60*pct, 70*pct, 8*pct, 50*pct, 10*pct, 1000, 1000, 1000, 1001, 2*pct, 5*pct, 75*pct, 80*pct); !strings.Contains(r, "minimum debt") {
		t.Fatalf("minimum debt above the borrow cap accepted: %q", r)
	}
	if r := CheckParams(60*pct, 70*pct, 8*pct, 5*pct, 10*pct, 1000, 1000, 1000, 0, 2*pct, 5*pct, 75*pct, 80*pct); !strings.Contains(r, "close factor") {
		t.Fatalf("close factor 5%% accepted: %q", r)
	}
}

// V27: a page visits a bounded number of positions, debt or not, and the
// cursor still walks every borrower.
func TestFifthPassV27PagesAreBounded(cur realm, t *testing.T) {
	id := fpMarket(cur, t, 1_000_000_000, 0)
	fund(cur, fpLender, "LOAN", 1_000_000)
	Supply(cross(cur), id, 1_000_000)
	want := map[string]bool{}
	for i := 0; i < 6; i++ {
		a := testutils.TestAddress("fp-p" + string(rune('a'+i)))
		fund(cur, a, "COLL", 1000)
		SupplyCollateral(cross(cur), id, 1000)
		if i%2 == 0 { // every other position carries no debt
			testing.SetRealm(testing.NewUserRealm(a))
			Borrow(cross(cur), id, 10)
			want[a.String()] = true
		}
	}
	m := mustGet(id).M
	got, after, pages := map[string]bool{}, "", 0
	for {
		pages++
		if pages > 20 {
			t.Fatal("paging does not end")
		}
		n := 0
		after = scanBorrowers(m, after, 10, 2, func(a address, _ market.Position) {
			got[a.String()] = true
			n++
		})
		if n > 2 {
			t.Fatalf("page visited more than its budget: %d borrowers", n)
		}
		if after == "" {
			break
		}
	}
	if len(got) != len(want) {
		t.Fatalf("paged %d borrowers, want %d", len(got), len(want))
	}
	for w := range want {
		if !got[w] {
			t.Fatalf("missing %s", w)
		}
	}
	items, next := pageOf(BorrowersJSON(id, "", 50))
	if len(items) != len(want) || next != "" {
		t.Fatalf("BorrowersJSON: %d items, next %q", len(items), next)
	}
}

// V19: JSON strings come out printable ASCII whatever they hold.
func TestFifthPassV19JSONStringsArePrintableASCII(cur realm, t *testing.T) {
	in := "a\x7fb\u0085c\u2028d\U0001F600e\xffz\"\\\n"
	want := `"a\u007fb\u0085c\u2028d\ud83d\ude00e\ufffdz\"\\\u000a"`
	if got := jsonString(in); got != want {
		t.Fatalf("jsonString = %s, want %s", got, want)
	}
}

// Fourth pass D1, fixed in this round: after an unpause, withdrawals of
// supplied tokens wait with liquidations, so suppliers cannot leave with the
// liquidity while the positions that could cost them are held. Borrowers can
// still repay and add collateral, and both sides reopen together.
func TestFourthPassD1WithdrawalsWaitWithLiquidations(cur realm, t *testing.T) {
	id := fpMarket(cur, t, 1_000_000_000, 0)
	own := Owner()
	fund(cur, fpLender, "LOAN", 1_000_000)
	Supply(cross(cur), id, 1_000_000)
	fund(cur, fpBorrow, "COLL", 1000)
	SupplyCollateral(cross(cur), id, 1000)
	Borrow(cross(cur), id, 600)

	testing.SetRealm(testing.NewUserRealm(own))
	Pause(cross(cur), id)
	pool.StubSet(cross(cur), POOL, -1864, -1864, false) // the collateral falls while paused
	testing.SkipHeights(120)                            // a ten-minute pause: a ten-minute grace
	testing.SetRealm(testing.NewUserRealm(own))
	Unpause(cross(cur), id)
	if !strings.Contains(Render("market/"+key(id)), "withdrawals and liquidations reopen") {
		t.Fatalf("the market page does not show the grace: %s", Render("market/"+key(id)))
	}

	testing.SetRealm(testing.NewUserRealm(fpLender))
	aborts(t, "withdrawals wait", func() { Withdraw(cross(cur), id, 400_000) })
	fund(cur, fpLiq, "LOAN", 100_000)
	aborts(t, "after an unpause", func() { Liquidate(cross(cur), id, fpBorrow, 100) })
	before := PositionDebt(id, fpBorrow)
	fund(cur, fpBorrow, "LOAN", 10)
	Repay(cross(cur), id, 10) // borrowers can act during the grace
	fund(cur, fpBorrow, "COLL", 1)
	SupplyCollateral(cross(cur), id, 1) // too little to save the position
	if PositionDebt(id, fpBorrow) >= before {
		t.Fatal("the borrower could not repay during the grace")
	}

	testing.SkipHeights(121)
	testing.SetRealm(testing.NewUserRealm(fpLender))
	Withdraw(cross(cur), id, 1000) // both sides reopen together
	testing.SetRealm(testing.NewUserRealm(fpLiq))
	Liquidate(cross(cur), id, fpBorrow, 100)
	if strings.Contains(Render("market/"+key(id)), "reopen") {
		t.Fatal("the market page still shows the grace after it ended")
	}
	pool.StubSet(cross(cur), POOL, 0, 0, false)
}
