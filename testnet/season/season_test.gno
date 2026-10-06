package season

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

func aborts(t *testing.T, substr string, f func()) {
	t.Helper()
	r := revive(f)
	if r == nil {
		t.Fatalf("expected abort containing %q", substr)
	}
}

// panics checks a same-realm panic (revive only sees cross-realm aborts).
func panics(t *testing.T, f func()) {
	t.Helper()
	defer func() {
		if recover() == nil {
			t.Fatal("expected a panic")
		}
	}()
	f()
}

func TestSeason(cur realm, t *testing.T) {
	// Only the owner awards.
	testing.SetRealm(testing.NewUserRealm(eve))
	aborts(t, "owner only", func() { Award(cross(cur), eve, "explorer", "self") })

	testing.SetRealm(testing.NewUserRealm(owner))
	aborts(t, "unknown badge", func() { Award(cross(cur), alice, "whale", "x") })

	// Mint table: 1 -> 1, 2 -> 2, 3 -> 3, 4 -> 5.
	want := []int{1, 2, 3, 5}
	for i, b := range []string{"explorer", "survivor", "liquidator", "bughunter"} {
		Award(cross(cur), alice, b, "test")
		if got := MintAllowance(alice); got != want[i] {
			t.Fatalf("%d badges: %d mints, want %d", i+1, got, want[i])
		}
	}
	aborts(t, "already awarded", func() { Award(cross(cur), alice, "explorer", "again") })
	if MintAllowance(bob) != 0 {
		t.Fatal("bob has no badges")
	}

	Award(cross(cur), bob, "liquidator", "liquidated g1x in market 1")
	if got := BadgesOf(alice); got != "explorer,survivor,liquidator,bughunter" {
		t.Fatalf("badges: %s", got)
	}

	// Leaderboard: more badges first.
	js := SeasonJSON(10)
	if strings.Index(js, alice.String()) > strings.Index(js, bob.String()) {
		t.Fatalf("leaderboard order: %s", js)
	}
	if !strings.Contains(HolderJSON(bob), `"reason":"liquidated g1x in market 1"`) {
		t.Fatalf("holder json: %s", HolderJSON(bob))
	}

	// Revoke for abuse.
	Revoke(cross(cur), bob, "liquidator", "self-liquidation farming")
	if MintAllowance(bob) != 0 || BadgesOf(bob) != "" {
		t.Fatal("revoke did not remove the badge")
	}

	aborts(t, "72 hours ahead", func() { ScheduleStorm(cross(cur), 1, 3600, "too soon") })
	testing.SetRealm(testing.NewUserRealm(owner))
	ScheduleStorm(cross(cur), 2_000_000_000, 3600, "TGNS falls 40% over an hour")
	testing.SetRealm(testing.NewUserRealm(owner))
	SetSchedule(cross(cur), 1_900_000_000, 1_902_419_200)
	testing.SetRealm(testing.NewUserRealm(eve))
	aborts(t, "owner only", func() { SetUsernameRule(cross(cur), false) })
	if js := SeasonJSON(1); !strings.Contains(js, `"usernameRequired":true`) || !strings.Contains(js, `"endsAt":1902419200`) {
		t.Fatalf("season json: %s", js)
	}
	testing.SetRealm(testing.NewUserRealm(owner))
	if !strings.Contains(Render(""), "TGNS falls 40%") {
		t.Fatal("storm missing from page")
	}

	// The allowlist only exists once the season is final, then nothing moves.
	panics(t, func() { AllowlistCSV() })
	Finalize(cross(cur))
	if csv := AllowlistCSV(); csv != alice.String()+",5\n" {
		t.Fatalf("allowlist: %q", csv)
	}
	aborts(t, "finalized", func() { Award(cross(cur), bob, "explorer", "late") })
	aborts(t, "finalized", func() { Revoke(cross(cur), alice, "explorer", "late") })
}

func TestJSONQuoting(t *testing.T) {
	if got := q(`a"b\c` + "\n"); got != `"a\"b\\c "` {
		t.Fatalf("q: %s", got)
	}
	if got := md("[x](http://e) <b>`c`"); got != "(x)(http://e) b'c'" {
		t.Fatalf("md: %s", got)
	}
}
