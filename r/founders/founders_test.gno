package founders

import (
	"strings"
	"testing"

	"gno.land/p/nt/testutils/v0"
)

var (
	alice = testutils.TestAddress("alice")
	bob   = testutils.TestAddress("bob")
	eve   = testutils.TestAddress("eve")
)

// panics checks a same-realm panic (revive only sees cross-realm aborts).
func panics(t *testing.T, substr string, f func()) {
	t.Helper()
	defer func() {
		r := recover()
		if r == nil {
			t.Fatalf("expected a panic containing %q", substr)
		}
		if s, ok := r.(string); ok && !strings.Contains(s, substr) {
			t.Fatalf("panic %q does not contain %q", s, substr)
		}
	}()
	f()
}

func aborts(t *testing.T, f func()) {
	t.Helper()
	if revive(f) == nil {
		t.Fatal("expected an abort")
	}
}

func TestFounders(cur realm, t *testing.T) {
	// Only the owner loads the allowlist, in the season's CSV format.
	testing.SetRealm(testing.NewUserRealm(eve))
	aborts(t, func() { LoadAllowlist(cross(cur), eve.String()+",5\n") })
	testing.SetRealm(testing.NewUserRealm(owner))
	aborts(t, func() { LoadAllowlist(cross(cur), alice.String()+",6\n") }) // above the top tier
	testing.SetRealm(testing.NewUserRealm(owner))
	LoadAllowlist(cross(cur), alice.String()+",3\n"+bob.String()+",1\n")
	if Granted() != 4 || ClaimableOf(alice) != 3 {
		t.Fatalf("granted %d, alice claimable %d", Granted(), ClaimableOf(alice))
	}

	// Claims stop at the allowance.
	testing.SetRealm(testing.NewUserRealm(alice))
	Claim(cross(cur), 2)
	testing.SetRealm(testing.NewUserRealm(alice))
	aborts(t, func() { Claim(cross(cur), 2) })
	testing.SetRealm(testing.NewUserRealm(alice))
	Claim(cross(cur), 1)
	if BalanceOf(alice) != 3 || TotalSupply() != 3 || ClaimableOf(alice) != 0 {
		t.Fatalf("alice %d, supply %d", BalanceOf(alice), TotalSupply())
	}
	testing.SetRealm(testing.NewUserRealm(eve))
	aborts(t, func() { Claim(cross(cur), 1) })

	// Transfers move ownership and the per-holder index.
	testing.SetRealm(testing.NewUserRealm(alice))
	Transfer(cross(cur), bob, 2)
	if OwnerOf(2) != bob || BalanceOf(alice) != 2 || BalanceOf(bob) != 1 {
		t.Fatal("transfer did not move the NFT")
	}
	if ids := TokensOf(alice); len(ids) != 2 || ids[0] != 1 || ids[1] != 3 {
		t.Fatalf("alice holds %v", ids)
	}
	testing.SetRealm(testing.NewUserRealm(eve))
	aborts(t, func() { Transfer(cross(cur), eve, 1) }) // not eve's

	// An allowance cannot be cut below what was already claimed.
	testing.SetRealm(testing.NewUserRealm(owner))
	aborts(t, func() { LoadAllowlist(cross(cur), alice.String()+",2\n") })

	// Lower case only: an upper-case spelling of an address is also valid
	// bech32 and was a second allowlist entry (review 2026-10-05).
	testing.SetRealm(testing.NewUserRealm(owner))
	aborts(t, func() { LoadAllowlist(cross(cur), strings.ToUpper(eve.String())+",1\n") })

	// After Seal the supply can never grow past what was granted.
	testing.SetRealm(testing.NewUserRealm(owner))
	Seal(cross(cur))
	testing.SetRealm(testing.NewUserRealm(owner))
	aborts(t, func() { LoadAllowlist(cross(cur), eve.String()+",1\n") })
	testing.SetRealm(testing.NewUserRealm(bob))
	Claim(cross(cur), 1)
	if TotalSupply() != Granted() {
		t.Fatalf("supply %d, granted %d", TotalSupply(), Granted())
	}
	if !strings.Contains(HolderJSON(bob), `"ids":[2,4]`) || !strings.Contains(Render(""), "sealed") {
		t.Fatalf("views: %s", HolderJSON(bob))
	}
	panics(t, "no such NFT", func() { OwnerOf(99) })
}

