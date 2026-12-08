package market

import (
	"math/rand"
	"testing"

	u256 "gno.land/p/onbloc/uint256/v0"

	"gno.land/p/deloan/wmath"
	"gno.land/p/nt/testutils/v0"
)

// ledger mirrors the token balances the owning realm would hold, so the
// invariants can compare the engine's books with real money.
type ledger struct {
	loanCash   *u256.Uint // loan tokens held by the market
	collatCash *u256.Uint // collateral tokens held by the market
	lastOK     bool       // the current step's action completed
}

// tryDo runs f and reports whether it completed; engine refusals (panics)
// are expected in a random walk and must leave state untouched.
func (l *ledger) try(f func()) bool {
	l.lastOK = tryDo(f)
	return l.lastOK
}

func tryDo(f func()) (ok bool) {
	defer func() {
		if recover() != nil {
			ok = false
		}
	}()
	f()
	return true
}

func checkInvariants(t *testing.T, step int, m *Market, l *ledger, _ *u256.Uint) {
	t.Helper()
	sumSupply, sumBorrow, sumCollat := u256.Zero(), u256.Zero(), u256.Zero()
	m.IteratePositions(func(a address, p Position) bool {
		sumSupply = wmath.Add(sumSupply, p.SupplyShares)
		sumBorrow = wmath.Add(sumBorrow, p.BorrowShares)
		sumCollat = wmath.Add(sumCollat, p.Collateral)
		if p.IsEmpty() {
			t.Fatalf("step %d: empty position %s not pruned", step, a)
		}
		return false
	})
	if !sumSupply.Eq(m.TotalSupplyShares) {
		t.Fatalf("step %d: supply shares %s != total %s", step, sumSupply.Dec(), m.TotalSupplyShares.Dec())
	}
	if !sumBorrow.Eq(m.TotalBorrowShares) {
		t.Fatalf("step %d: borrow shares %s != total %s", step, sumBorrow.Dec(), m.TotalBorrowShares.Dec())
	}
	// Shares per borrowed unit never pass twice the starting ratio (fifth
	// pass V1), and no debt is left owed once no debt shares remain.
	if !sharesPerAssetBounded(m) {
		t.Fatalf("step %d: borrow shares %s against assets %s", step, m.TotalBorrowShares.Dec(), m.TotalBorrowAssets.Dec())
	}
	if m.TotalBorrowShares.IsZero() && !m.TotalBorrowAssets.IsZero() {
		t.Fatalf("step %d: %s owed with no debt shares", step, m.TotalBorrowAssets.Dec())
	}
	if !sumCollat.Eq(m.TotalCollateral) || !sumCollat.Eq(l.collatCash) {
		t.Fatalf("step %d: collateral books %s / total %s / cash %s", step,
			sumCollat.Dec(), m.TotalCollateral.Dec(), l.collatCash.Dec())
	}
	// Protocol cannot hand out money it does not hold: the loan tokens in the
	// market always cover what suppliers could withdraw right now.
	if m.TotalBorrowAssets.Gt(m.TotalSupplyAssets) {
		t.Fatalf("step %d: borrowed %s > supplied %s", step, m.TotalBorrowAssets.Dec(), m.TotalSupplyAssets.Dec())
	}
	if l.loanCash.Lt(m.AvailableLiquidity()) {
		t.Fatalf("step %d: cash %s < liquidity %s", step, l.loanCash.Dec(), m.AvailableLiquidity().Dec())
	}
	// Rounding dust must stay tiny: at most a few units per step taken.
	dust := wmath.Sub(l.loanCash, m.AvailableLiquidity())
	if dust.GtUint64(uint64(step + 1)) {
		t.Fatalf("step %d: cash exceeds books by %s", step, dust.Dec())
	}
}

// The walk counts finished actions by kind, so the test fails if it stops
// reaching a code path instead of passing vacuously.
func TestRandomWalkInvariants(t *testing.T) {
	completed := make([]int, 9)
	for seed := uint64(1); seed <= 6; seed++ {
		runWalk(t, seed, 300, completed)
	}
	names := []string{"supply", "supply", "withdraw", "collateral in", "collateral out", "borrow", "repay", "", "liquidate"}
	for kind, name := range names {
		if name == "" {
			continue
		}
		t.Logf("%-15s %d", name, completed[kind])
		if completed[kind] < 5 {
			t.Errorf("walk completed only %d %s actions", completed[kind], name)
		}
	}
}

func runWalk(t *testing.T, seed uint64, steps int, completed []int) {
	r := rand.New(rand.NewPCG(seed, seed*7919))
	users := []address{
		testutils.TestAddress("u0"), testutils.TestAddress("u1"),
		testutils.TestAddress("u2"), testutils.TestAddress("u3"),
	}
	m := New(params(), treasury, 0)
	l := &ledger{loanCash: u256.Zero(), collatCash: u256.Zero()}
	now := int64(0)
	px := price(1, 1)

	amt := func() int64 { return 1 + r.Int64N(5_000_000) }
	user := func() address { return users[r.IntN(len(users))] }
	add := func(x *u256.Uint, v int64) *u256.Uint { return wmath.Add(x, wmath.U(uint64(v))) }
	sub := func(x *u256.Uint, v int64) *u256.Uint { return wmath.Sub(x, wmath.U(uint64(v))) }

	for step := 0; step < steps; step++ {
		now += r.Int64N(3 * 86400)
		// Accrue first so that a refused action must leave the books
		// byte-identical: refusals may not half-apply.
		m.Accrue(now)
		before := snapshot(m)
		l.lastOK = false
		kind := r.IntN(9)
		switch kind {
		case 0, 1:
			a, u := amt(), user()
			if l.try(func() { m.Supply(now, u, a) }) {
				l.loanCash = add(l.loanCash, a)
			}
		case 2:
			a, u := amt(), user()
			var out int64
			if l.try(func() { out = m.Withdraw(now, u, a) }) {
				l.loanCash = sub(l.loanCash, out)
			}
		case 3:
			a, u := amt(), user()
			if l.try(func() { m.SupplyCollateral(u, a) }) {
				l.collatCash = add(l.collatCash, a)
			}
		case 4:
			a, u := amt(), user()
			var out int64
			if l.try(func() { out = m.WithdrawCollateral(now, u, a, px) }) {
				l.collatCash = sub(l.collatCash, out)
			}
		case 5:
			// Borrow a random fraction (up to 110%) of the user's headroom,
			// so both successful borrows and limit refusals are common.
			u := user()
			head := headroom(m, u, px)
			a := 1 + r.Int64N(head*11/10+1)
			if l.try(func() { m.Borrow(now, u, a, px) }) {
				l.loanCash = sub(l.loanCash, a)
				if !m.withinLimit(m.pos(u, false), px, m.Params.MaxLTV) {
					t.Fatalf("seed %d step %d: borrow left position above MaxLTV", seed, step)
				}
			}
		case 6:
			a, u := amt(), user()
			var in int64
			if l.try(func() { in = m.Repay(now, u, a) }) {
				if in > a {
					t.Fatalf("seed %d step %d: repay took %d > offered %d", seed, step, in, a)
				}
				l.loanCash = add(l.loanCash, in)
			}
		case 7:
			// Price shock between -25% and +20%, pulled back toward 1.0 when
			// it drifts far, so the walk keeps visiting the liquidation band.
			pctMove := 75 + r.Uint64N(46)
			px = wmath.MulDivDown(px, wmath.U(pctMove), wmath.U(100))
			if px.Lt(price(1, 5)) || px.Gt(price(5, 1)) {
				px = price(1, 1)
			}
		case 8:
			// Liquidate someone who is actually liquidatable when there is one.
			u := user()
			for _, c := range users {
				if m.IsLiquidatable(c, px) {
					u = c
					break
				}
			}
			wasLiquidatable := m.IsLiquidatable(u, px)
			var res LiquidationResult
			if l.try(func() { res = m.Liquidate(now, u, amt(), px) }) {
				if !wasLiquidatable {
					t.Fatalf("seed %d step %d: healthy position liquidated", seed, step)
				}
				l.loanCash = add(l.loanCash, res.Repaid)
				l.collatCash = sub(l.collatCash, res.Seized)
			}
		}
		if !l.lastOK && snapshot(m) != before {
			t.Fatalf("seed %d step %d: books changed without a completed action", seed, step)
		}
		if l.lastOK {
			completed[kind]++
		}
		checkInvariants(t, step, m, l, px)
	}
}

// headroom is how much more u could borrow at px, ignoring liquidity.
func headroom(m *Market, u address, px *u256.Uint) int64 {
	p := m.pos(u, false)
	if p == nil {
		return 0
	}
	limit := wmath.WMulDown(m.collateralValue(p, px), wmath.U(m.Params.MaxLTV))
	debt := wmath.ToAssetsUp(p.BorrowShares, m.TotalBorrowAssets, m.TotalBorrowShares)
	if debt.Gte(limit) || !wmath.Sub(limit, debt).IsUint64() {
		return 0
	}
	h := wmath.Sub(limit, debt).Uint64()
	if h > 1<<40 {
		h = 1 << 40
	}
	return int64(h)
}

// snapshot captures the market's totals as one comparable string.
func snapshot(m *Market) string {
	return m.TotalSupplyAssets.Dec() + "/" + m.TotalSupplyShares.Dec() + "/" +
		m.TotalBorrowAssets.Dec() + "/" + m.TotalBorrowShares.Dec() + "/" + m.TotalCollateral.Dec()
}

