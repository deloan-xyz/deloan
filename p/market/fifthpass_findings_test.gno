package market

// Regression tests from the fifth pass (docs/audit/FIFTH-PASS-2026-12-07.md),
// engine layer. Each reproduces a finding's proof and asserts the fix.

import (
	"math/rand"
	"strings"
	"testing"

	"gno.land/p/deloan/feerate"
	"gno.land/p/deloan/wmath"
	"gno.land/p/nt/testutils/v0"
)

// launchParams are the testnet launch values (scripts/testnet/setup-markets.sh).
func launchParams() Params {
	return Params{
		MaxLTV: 40 * pct, LLTV: 55 * pct, LiquidationBonus: 10 * pct, CloseFactor: 50 * pct, ReserveFactor: 10 * pct,
		SupplyCap: 500_000_000_000, BorrowCap: 225_000_000_000, CollateralCap: 250_000_000_000,
		Rate: feerate.Kinked{Base: 2 * pct, Slope1: 5 * pct, Slope2: 300 * pct, Kink: 80 * pct},
	}
}

var (
	atkW = testutils.TestAddress("atkW")
	atkQ = testutils.TestAddress("atkQ")
)

// sharesPerAssetBounded reports whether the borrow side holds at most twice
// the share-per-asset ratio a market starts with (VirtualShares per unit).
// Fees only lower the ratio; V1 raised it without bound.
func sharesPerAssetBounded(m *Market) bool {
	s := wmath.Add(m.TotalBorrowShares, wmath.U(wmath.VirtualShares))
	a := wmath.Add(m.TotalBorrowAssets, wmath.U(wmath.VirtualAssets))
	return s.Lte(wmath.MulDivDown(a, wmath.U(2*wmath.VirtualShares), wmath.U(1)))
}

func panicText(f func()) (msg string) {
	defer func() {
		if r := recover(); r != nil {
			switch v := r.(type) {
			case string:
				msg = v
			case error:
				msg = v.Error()
			default:
				msg = "panic"
			}
		}
	}()
	f()
	return ""
}

// V1 (critical): the market's only borrower repays all but 2 units, then a
// second account repeats "borrow 1, repay in full" while the first borrows 1
// now and then. On the old code 1,008 such calls took TotalBorrowShares from
// 2^21 to 2^200 with TotalBorrowAssets still 2, after which every later
// borrower's Repay, WithdrawCollateral and Liquidate overflowed for good.
func TestFifthPassV1BorrowShareInflation(t *testing.T) {
	m := New(launchParams(), treasury, 0)
	m.Supply(0, alice, 1_000_000_010)
	m.SupplyCollateral(atkW, 100_000_000_000)
	m.SupplyCollateral(atkQ, 1_000_000)
	m.Borrow(0, atkW, 1_000_000_000, p1)
	m.Accrue(30)
	m.Repay(30, atkW, toInt64(m.Debt(atkW))-2)

	ops := strings.Repeat("QB1", 6) + strings.Repeat("B1QQB1QB1", 110) // the reviewer's sequence
	now := int64(30)
	calls := 0
	for i := 0; i < len(ops); i++ {
		switch ops[i] {
		case 'Q':
			m.Borrow(now, atkQ, 1, p1)
			m.Repay(now, atkQ, 1<<40)
			calls += 2
		case 'B':
			m.Borrow(now, atkW, 1, p1)
			calls++
			i++ // skip the amount digit
		}
		if !sharesPerAssetBounded(m) {
			t.Fatalf("after %d calls shares per asset grew: assets %s shares %s",
				calls, m.TotalBorrowAssets.Dec(), m.TotalBorrowShares.Dec())
		}
	}
	if m.TotalBorrowShares.BitLen() > 64 {
		t.Fatalf("borrow shares reached 2^%d after %d calls", m.TotalBorrowShares.BitLen(), calls)
	}

	// Ordinary borrowers arrive afterwards; every exit and the liquidation
	// path must work for them.
	m.SupplyCollateral(carol, 10_000_000_000)
	m.Borrow(now, carol, 550_000_000, p1)
	m.SupplyCollateral(bob, 1_000_000_000)
	m.Borrow(now, bob, 60_000_000, p1)
	if msg := panicText(func() { m.Repay(now, carol, 1<<40) }); msg != "" {
		t.Fatalf("carol cannot repay: %s", msg)
	}
	if msg := panicText(func() { m.WithdrawCollateral(now, carol, 10_000_000_000, p1) }); msg != "" {
		t.Fatalf("carol cannot withdraw collateral: %s", msg)
	}
	if msg := panicText(func() { m.Liquidate(now, bob, 1<<40, price(1, 100)) }); msg != "" {
		t.Fatalf("bob cannot be liquidated after a crash: %s", msg)
	}
	if msg := panicText(func() { m.Accrue(now + int64(wmath.SecondsPerYear)) }); msg != "" {
		t.Fatalf("accrual fails: %s", msg)
	}
}

// V1, randomised: tiny borrows, partial and full repayments, fee accrual and
// liquidations by several accounts never push shares per asset past the
// bound, and the books keep matching the cash.
func TestFifthPassV1RandomTinyOperations(t *testing.T) {
	users := []address{atkW, atkQ, testutils.TestAddress("t2"), testutils.TestAddress("t3")}
	for seed := uint64(1); seed <= 4; seed++ {
		r := rand.New(rand.NewPCG(seed, seed*104729))
		m := New(launchParams(), treasury, 0)
		cash := int64(1_000_000)
		m.Supply(0, alice, cash)
		for _, u := range users {
			m.SupplyCollateral(u, 1_000_000_000)
		}
		now := int64(0)
		for step := 0; step < 400; step++ {
			now += r.Int64N(40)
			u := users[r.IntN(len(users))]
			switch r.IntN(5) {
			case 0, 1:
				a := 1 + r.Int64N(3)
				if tryDo(func() { m.Borrow(now, u, a, p1) }) {
					cash -= a
				}
			case 2:
				var in int64
				if tryDo(func() { in = m.Repay(now, u, 1<<40) }) {
					cash += in
				}
			case 3:
				a := 1 + r.Int64N(2)
				var in int64
				if tryDo(func() { in = m.Repay(now, u, a) }) {
					cash += in
				}
			case 4:
				var res LiquidationResult
				if tryDo(func() { res = m.Liquidate(now, u, 1+r.Int64N(3), price(1, 1_000_000_000)) }) {
					cash += res.Repaid
				}
			}
			if !sharesPerAssetBounded(m) {
				t.Fatalf("seed %d step %d: assets %s shares %s", seed, step,
					m.TotalBorrowAssets.Dec(), m.TotalBorrowShares.Dec())
			}
			if got := toInt64(m.AvailableLiquidity()); got > cash {
				t.Fatalf("seed %d step %d: books show %d available, cash is %d", seed, step, got, cash)
			}
		}
	}
}

// V1: once the last debt share is gone, nothing is left owed.
func TestFifthPassV1SettleWhenNoDebtRemains(t *testing.T) {
	m := New(launchParams(), treasury, 0)
	m.Supply(0, alice, 1_000_000)
	m.SupplyCollateral(bob, 1_000_000)
	m.Borrow(0, bob, 100_000, p1)
	m.Accrue(86400 * 30)
	paid := m.Repay(86400*30, bob, 1<<40)
	if !m.TotalBorrowShares.IsZero() || !m.TotalBorrowAssets.IsZero() {
		t.Fatalf("borrow side not settled: assets %s shares %s", m.TotalBorrowAssets.Dec(), m.TotalBorrowShares.Dec())
	}
	// Every unit paid in is now withdrawable cash.
	if got := toInt64(m.AvailableLiquidity()); got != 1_000_000-100_000+paid {
		t.Fatalf("available %d, want %d", got, 1_000_000-100_000+paid)
	}
}

// V7: the reviewer's liquidator-supplier leaves dust collateral so the loss
// is not written off, exits at par, and leaves the loss to the others. Now
// the shortfall is written off by the first liquidation, so carol exits with
// the same amount whichever way she liquidates.
func TestFifthPassV7BadDebtWrittenOffAtFirstLiquidation(t *testing.T) {
	setup := func() *Market {
		m := New(launchParams(), treasury, 0)
		m.Supply(0, alice, 1000)
		m.Supply(0, carol, 1000)
		m.SupplyCollateral(bob, 1000)
		m.Borrow(0, bob, 400, p1)
		return m
	}
	px := price(30, 100) // collateral worth 300 against a debt of 400

	clean := setup()
	r1 := clean.Liquidate(0, bob, 1<<40, px)
	carolClean := clean.Withdraw(0, carol, 1<<40)

	dust := setup()
	r2 := dust.Liquidate(0, bob, 272, px) // seizes 996 of 1000 units
	if r2.Seized >= 1000 || r2.BadDebt == 0 {
		t.Fatalf("first liquidation %+v: the uncovered debt should be written off now", r2)
	}
	if !dust.Debt(bob).IsZero() {
		t.Fatalf("debt %s left behind 3 units worth 0.9", dust.Debt(bob).Dec())
	}
	carolDust := dust.Withdraw(0, carol, 1<<40)
	if d := carolDust - carolClean; d > 1 || d < -1 {
		t.Fatalf("carol leaves with %d after the dust route, %d after a clean one (%+v / %+v)", carolDust, carolClean, r2, r1)
	}
	aliceClean, aliceDust := toInt64(clean.SupplyBalance(alice)), toInt64(dust.SupplyBalance(alice))
	if d := aliceDust - aliceClean; d > 1 || d < -1 {
		t.Fatalf("alice keeps %d after the dust route, %d after a clean one", aliceDust, aliceClean)
	}
}

// V7: a partial liquidation of an insolvent position realises the whole
// shortfall at once and leaves the rest fully covered at the bonus.
func TestFifthPassV7PartialLiquidationOfInsolventPosition(t *testing.T) {
	m := New(launchParams(), treasury, 0)
	m.Supply(0, alice, 1_000_000)
	m.SupplyCollateral(bob, 1_000_000)
	m.Borrow(0, bob, 400_000, p1)
	px := price(30, 100) // worth 300,000 against 400,000; net of the 10% bonus 272,727
	before := toInt64(m.TotalSupplyAssets)
	r := m.Liquidate(0, bob, 50_000, px)
	if r.Repaid != 50_000 {
		t.Fatalf("repaid %d", r.Repaid)
	}
	if r.BadDebt < 127_272 || r.BadDebt > 127_274 {
		t.Fatalf("bad debt %d, want about 400,000 - 272,727", r.BadDebt)
	}
	if got := toInt64(m.TotalSupplyAssets); got > before-r.BadDebt+1 {
		t.Fatalf("suppliers not charged: %d", got)
	}
	// What is left is covered: liquidating the rest writes off nothing more.
	r2 := m.Liquidate(0, bob, 1<<40, px)
	if r2.BadDebt > 1 || !m.Debt(bob).IsZero() {
		t.Fatalf("second liquidation %+v, debt left %s", r2, m.Debt(bob).Dec())
	}
}

// V8: the reserve share of fees is carried between accruals; accruing every
// five seconds used to erase it.
func TestFifthPassV8ReserveSurvivesFrequentAccrual(t *testing.T) {
	for _, borrowed := range []int64{1_000_000_000, 5_000_000_000, 35_000_000_000} {
		once, often := New(launchParams(), treasury, 0), New(launchParams(), treasury, 0)
		for _, m := range []*Market{once, often} {
			m.Supply(0, alice, 2*borrowed)
			m.SupplyCollateral(bob, 200_000_000_000)
			m.Borrow(0, bob, borrowed, p1)
		}
		for ts := int64(5); ts <= 3600; ts += 5 {
			often.Accrue(ts)
		}
		once.Accrue(3600)
		a, b := toInt64(once.SupplyBalance(treasury)), toInt64(often.SupplyBalance(treasury))
		if a == 0 {
			t.Fatalf("borrowed %d: no reserve at all", borrowed)
		}
		if d := a - b; d > 1 || d < -1 {
			t.Fatalf("borrowed %d: reserve %d accrued once, %d accrued every 5 s", borrowed, a, b)
		}
	}
}

// V11: an idle deposit fills the collateral cap; a borrower can still add
// collateral to defend the loan, and nobody borrows while the total is over
// the cap.
func TestFifthPassV11DefensiveTopUpPastFullCap(t *testing.T) {
	p := launchParams()
	p.CollateralCap = 1_000_000
	m := New(p, treasury, 0)
	m.Supply(0, alice, 1_000_000)
	m.SupplyCollateral(bob, 1000)
	m.Borrow(0, bob, 400, p1)
	whale := testutils.TestAddress("whale")
	m.SupplyCollateral(whale, 1_000_000-1000) // fills the cap, no debt
	mustPanic(t, ErrCollateralCap, func() { m.SupplyCollateral(carol, 1) })
	px := price(70, 100)
	if !m.IsLiquidatable(bob, px) {
		t.Fatal("setup: bob should be liquidatable")
	}
	m.SupplyCollateral(bob, 500) // the defence
	if m.IsLiquidatable(bob, px) {
		t.Fatal("the top-up did not restore bob")
	}
	mustPanic(t, ErrCollateralCap, func() { m.Borrow(0, bob, 1, p1) })
	m.WithdrawCollateral(0, whale, 999_000, nil)
	m.Borrow(0, bob, 1, p1) // back under the cap
}

// V28: a borrow may not open, and a partial repayment may not leave, a debt
// below MinDebt; a full repayment and liquidations are never held to it.
func TestFifthPassV28MinimumDebt(t *testing.T) {
	p := launchParams()
	p.MinDebt = 100
	m := New(p, treasury, 0)
	m.Supply(0, alice, 1_000_000)
	m.SupplyCollateral(bob, 1000)
	mustPanic(t, ErrMinDebt, func() { m.Borrow(0, bob, 99, p1) })
	m.Borrow(0, bob, 100, p1)
	m.Borrow(0, bob, 1, p1) // adding to a loan above the minimum is fine
	mustPanic(t, ErrMinDebt, func() { m.Repay(0, bob, 50) })
	m.Repay(0, bob, 1)
	if got := m.Repay(0, bob, 1<<40); got != 100 {
		t.Fatalf("full repayment took %d", got)
	}
	// A liquidation may leave less than the minimum: half of a 400 debt
	// (close factor) leaves 200 under a minimum of 300.
	m.Params.MinDebt = 300
	m.Borrow(0, bob, 400, p1)
	r := m.Liquidate(0, bob, 1<<40, price(70, 100))
	if r.Repaid != 200 || !m.Debt(bob).LtUint64(300) || m.Debt(bob).IsZero() {
		t.Fatalf("liquidation %+v, debt left %s", r, m.Debt(bob).Dec())
	}
}

// V29: floors under the close factor and the gap between MaxLTV and LLTV,
// and MinDebt within [0, BorrowCap].
func TestFifthPassV29ParameterFloors(t *testing.T) {
	cases := []struct {
		name string
		edit func(*Params)
		want error
	}{
		{"close factor 1 wei", func(p *Params) { p.CloseFactor = 1 }, ErrParamCloseFactor},
		{"close factor 9.99%", func(p *Params) { p.CloseFactor = MinCloseFactor - 1 }, ErrParamCloseFactor},
		{"close factor 10%", func(p *Params) { p.CloseFactor = MinCloseFactor }, nil},
		{"MaxLTV 1 wei below LLTV", func(p *Params) { p.MaxLTV = p.LLTV - 1 }, ErrParamLTVGap},
		{"gap 2 points", func(p *Params) { p.MaxLTV = p.LLTV - MinLTVGap }, nil},
		{"negative MinDebt", func(p *Params) { p.MinDebt = -1 }, ErrParamMinDebt},
		{"MinDebt above the borrow cap", func(p *Params) { p.MinDebt = p.BorrowCap + 1 }, ErrParamMinDebt},
		{"MinDebt at the borrow cap", func(p *Params) { p.MinDebt = p.BorrowCap }, nil},
	}
	for _, c := range cases {
		p := launchParams()
		c.edit(&p)
		if got := p.Validate(); got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
}
