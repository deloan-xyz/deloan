package markets

// Regression tests from the independent third pass (docs/REVIEW-2026-09-29.md,
// "Third pass"). Each failed on 009d9fa; the FINDING notes below describe the
// original defect, and the assertions now check the fix.

// Third-pass audit tests (docs/AUDIT-THIRD-PASS.md). Each asserts the
// behaviour the protocol should have; the ones marked FINDING fail on 009d9fa.
// Owner is read dynamically: earlier files hand ownership around.

import (
	"strings"
	"testing"

	u256 "gno.land/p/onbloc/uint256/v0"

	"gno.land/p/nt/testutils/v0"
	"gno.land/r/gnoswap/pool"
)

var (
	tpLender = testutils.TestAddress("tp-lender")
	tpBorrow = testutils.TestAddress("tp-borrower")
	tpNewOwn = testutils.TestAddress("tp-new-owner")
)

// FINDING (low): Render aborts on a malformed or unknown market id instead of
// answering Not found, so a crafted or stale link breaks the realm page.
func TestThirdPassRenderUnknownMarketIsNotFound(cur realm, t *testing.T) {
	for _, p := range []string{"market/x", "market/999999", "position/999999/" + tpBorrow.String()} {
		out, r := renderSafe(p)
		if r != nil {
			t.Errorf("Render(%q) panicked with %v; want a Not found page", p, r)
		} else if !strings.Contains(out, "Not found") {
			t.Errorf("Render(%q) = %q; want Not found", p, out)
		}
	}
}

// renderSafe calls Render and returns the panic value instead of dying: Render
// runs in the realm itself, so a plain panic is not an abort that revive sees.
func renderSafe(p string) (out string, r any) {
	defer func() { r = recover() }()
	out = Render(p)
	return
}

// FINDING (low, severity depends on the live pool): when the pool path stops
// resolving, oracle.read() panics inside pool.GetSlot0 instead of reporting
// Err, so HealthFactor and IsLiquidatable abort (bots read an abort as "not
// liquidatable" or crash), the home page cannot render, and Borrow fails with a
// raw pool error instead of "oracle unavailable". The doc on read() promises it
// never panics on oracle failure.
func TestThirdPassOraclePoolGoneIsUnavailableNotPanic(cur realm, t *testing.T) {
	id := rvMarket(cur, t, LOAN, COLL)
	fund(cur, tpLender, "LOAN", 1_000_000)
	Supply(cross(cur), id, 1_000_000)
	fund(cur, tpBorrow, "COLL", 1000)
	SupplyCollateral(cross(cur), id, 1000)
	Borrow(cross(cur), id, 100)

	pool.StubRemove(cross(cur), POOL)
	defer func() { pool.StubSet(cross(cur), POOL, 0, 0, false) }()

	if r := revive(func() { HealthFactor(id, tpBorrow) }); r != nil {
		t.Errorf("HealthFactor aborted with %v; want \"\" (oracle unavailable)", r)
	}
	if r := revive(func() { IsLiquidatable(id, tpBorrow) }); r != nil {
		t.Errorf("IsLiquidatable aborted with %v; want false", r)
	}
	if r := revive(func() { Render("") }); r != nil {
		t.Errorf("Render(\"\") aborted with %v; want the home page with oracle unavailable", r)
	}
	testing.SetRealm(testing.NewUserRealm(tpBorrow))
	aborts(t, "oracle unavailable", func() { Borrow(cross(cur), id, 1) })
}

// FINDING (low): AcceptOwnership moves the owner role but not the guardian
// role, so when one key held both (the launch setup), the key that just gave
// ownership away keeps the power to pause every market until the new owner
// notices and calls RevokeGuardian.
func TestThirdPassOwnershipTransferCarriesGuardian(cur realm, t *testing.T) {
	id := rvMarket(cur, t, LOAN, COLL)
	old := Owner()
	testing.SetRealm(testing.NewUserRealm(old))
	RevokeGuardian(cross(cur)) // launch shape: one key holds both roles
	aid := QueueTransferOwnership(cross(cur), tpNewOwn)
	testing.SkipHeights(Delay()/5 + 1)
	testing.SetRealm(testing.NewUserRealm(old))
	Execute(cross(cur), aid)
	testing.SetRealm(testing.NewUserRealm(tpNewOwn))
	AcceptOwnership(cross(cur))
	if Owner() != tpNewOwn {
		t.Fatal("setup: ownership not transferred")
	}
	// The old key must have no role left.
	testing.SetRealm(testing.NewUserRealm(old))
	aborts(t, "not the guardian", func() { Pause(cross(cur), id) })
	if Guardian() == old {
		t.Errorf("guardian is still the old owner %s after the transfer", old)
	}
	// Leave the realm usable for later tests.
	testing.SetRealm(testing.NewUserRealm(tpNewOwn))
	RevokeGuardian(cross(cur))
	Unpause(cross(cur), id)
}

// FINDING (informational): views.u64 guards with IsUint64 but returns int64, so
// a value in [2^63, 2^64) comes back negative instead of aborting; the panic
// message promises an int64 check that is not made.
func TestThirdPassViewGuardIsInt64(cur realm, t *testing.T) {
	id := rvMarket(cur, t, LOAN, COLL)
	fund(cur, tpLender, "LOAN", 1)
	Supply(cross(cur), id, 1) // first supplier: 1e6 shares for 1 unit
	m := mustGet(id).M
	saveA, saveS := m.TotalSupplyAssets, m.TotalSupplyShares
	defer func() { m.TotalSupplyAssets, m.TotalSupplyShares = saveA, saveS }()
	m.TotalSupplyAssets = u256.MustFromDecimal("9223372036854775813") // 2^63 + 5
	m.TotalSupplyShares = u256.Zero()
	var supplied int64
	// A local panic (same realm), so recover, not revive.
	func() {
		defer func() { recover() }()
		supplied, _, _ = PositionOf(id, tpLender)
	}()
	if supplied < 0 {
		t.Errorf("PositionOf returned supplied = %d (negative) instead of aborting", supplied)
	}
}

// FINDING (medium, hardening): the price comes from a proxy whose implementation
// GnoSwap's admin key can replace instantly, with no delay and the same mutable
// store. The realm pins nothing, so a new implementation with different Observe
// semantics is priced from at once. Expected: the oracle records the
// implementation path at market creation (and on QueueSetOracle) and reports
// unavailable until the owner re-approves the pool through the timelock.
func TestThirdPassOracleFailsClosedOnPoolUpgrade(cur realm, t *testing.T) {
	id := rvMarket(cur, t, LOAN, COLL)
	fund(cur, tpLender, "LOAN", 1_000_000)
	Supply(cross(cur), id, 1_000_000)
	fund(cur, tpBorrow, "COLL", 1000)
	SupplyCollateral(cross(cur), id, 1000)
	Borrow(cross(cur), id, 100)
	if HealthFactor(id, tpBorrow) == "" {
		t.Fatal("setup: oracle should be readable")
	}
	was := pool.GetImplementationPackagePath()
	pool.StubSetImpl(cross(cur), "gno.land/r/gnoswap/pool/v2")
	defer func() { pool.StubSetImpl(cross(cur), was) }()
	if hf := HealthFactor(id, tpBorrow); hf != "" {
		t.Errorf("after the pool implementation changed, HealthFactor = %s; want \"\" (unavailable until the owner re-approves the pool)", hf)
	}
	testing.SetRealm(testing.NewUserRealm(tpBorrow))
	aborts(t, "oracle unavailable", func() { Borrow(cross(cur), id, 1) })
}
