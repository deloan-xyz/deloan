package tusd

import (
	"strconv"
	"strings"
	"testing"
	"time"

	"gno.land/p/nt/testutils/v0"
	"gno.land/p/nt/ufmt/v0"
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

func draw(cur realm, a address) {
	testing.SetRealm(testing.NewUserRealm(a))
	Faucet(cross(cur))
}

// toNextUTCDay skips blocks (5 seconds each) into the next UTC day.
func toNextUTCDay() {
	testing.SkipHeights((86400-time.Now().Unix()%86400)/5 + 1)
}

func TestFaucetPerAddressLimit(cur realm, t *testing.T) {
	toNextUTCDay()
	a := testutils.TestAddress("faucet-a")
	if NextDraw(a) != 0 {
		t.Fatal("a fresh address cannot draw")
	}
	draw(cur, a)
	if got := BalanceOf(a); got != FaucetAmount {
		t.Fatalf("drew %d, want %d", got, FaucetAmount)
	}
	testing.SkipHeights(FaucetCooldown/5 - 1)
	testing.SetRealm(testing.NewUserRealm(a))
	aborts(t, "one draw per address per 24 hours", func() { Faucet(cross(cur)) })
	testing.SkipHeights(2)
	draw(cur, a)
	if got := BalanceOf(a); got != 2*FaucetAmount {
		t.Fatalf("balance %d after two days, want %d", got, 2*FaucetAmount)
	}
}

// A realm could draw for any number of fresh addresses in one transaction.
func TestFaucetUsersOnly(cur realm, t *testing.T) {
	testing.SetRealm(testing.NewCodeRealm("gno.land/r/test/drainer"))
	aborts(t, "only user accounts", func() { Faucet(cross(cur)) })
}

func TestFaucetDailyCap(cur realm, t *testing.T) {
	toNextUTCDay()
	if got := DrawsLeftToday(); got != FaucetDailyCap {
		t.Fatalf("%d draws left at the start of a day, want %d", got, FaucetDailyCap)
	}
	supply := TotalSupply()
	for i := int64(0); i < FaucetDailyCap; i++ {
		draw(cur, testutils.TestAddress("faucet-"+strconv.FormatInt(i, 10)))
	}
	if got := TotalSupply() - supply; got != FaucetDailyCap*FaucetAmount {
		t.Fatalf("minted %d in a day, want %d", got, FaucetDailyCap*FaucetAmount)
	}
	if DrawsLeftToday() != 0 {
		t.Fatalf("%d draws left after the cap", DrawsLeftToday())
	}
	late := testutils.TestAddress("faucet-late")
	testing.SetRealm(testing.NewUserRealm(late))
	aborts(t, "all its draws for today", func() { Faucet(cross(cur)) })
	if BalanceOf(late) != 0 {
		t.Fatal("a refused draw paid out")
	}
	toNextUTCDay()
	draw(cur, late)
	if BalanceOf(late) != FaucetAmount {
		t.Fatal("the cap did not reset at 00:00 UTC")
	}
}
