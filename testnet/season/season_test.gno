package season

import (
	"strconv"
	"strings"
	"testing"
	"time"

	"gno.land/p/nt/testutils/v0"
	"gno.land/p/nt/ufmt/v0"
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
	if msg := ufmt.Sprintf("%v", r); !strings.Contains(msg, substr) {
		t.Fatalf("abort %q does not contain %q", msg, substr)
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

// brute ranks every holder the slow way, as the realm did before the index.
func brute() []string {
	var rs []ranked
	holders.Iterate("", "", func(k string, v any) bool {
		h := v.(*holder)
		rs = append(rs, ranked{k, len(h.Awards), h.Last})
		return false
	})
	for i := 1; i < len(rs); i++ {
		for j := i; j > 0; j-- {
			a, b := rs[j], rs[j-1]
			if a.count < b.count || (a.count == b.count && (a.last > b.last || (a.last == b.last && a.addr > b.addr))) {
				break
			}
			rs[j], rs[j-1] = rs[j-1], rs[j]
		}
	}
	var out []string
	for _, r := range rs {
		out = append(out, r.addr)
	}
	return out
}

func checkBoard(t *testing.T, when string) {
	t.Helper()
	want := brute()
	var got []string
	for _, r := range leaders(len(want) + 5) {
		got = append(got, r.addr)
	}
	if strings.Join(got, " ") != strings.Join(want, " ") {
		t.Fatalf("%s: leaderboard\n got %v\nwant %v", when, got, want)
	}
	if rank.Size() != holders.Size() {
		t.Fatalf("%s: %d ranked, %d holders", when, rank.Size(), holders.Size())
	}
}

// Fifth pass V14: the leaderboard comes from an index kept in step by Award
// and Revoke, in the same order the old full sort gave, and a read with
// top 0 touches no holder.
func TestLeaderboardIndex(cur realm, t *testing.T) {
	var addrs []address
	for i := 0; i < 30; i++ {
		addrs = append(addrs, testutils.TestAddress("lb-"+strconv.Itoa(i)))
	}
	for round, badge := range badgeOrder {
		for i, a := range addrs {
			if (i+round)%(round+2) != 0 {
				continue
			}
			testing.SetRealm(testing.NewUserRealm(owner))
			Award(cross(cur), a, badge, "index test")
			if i%3 == 0 {
				testing.SkipHeights(1) // others share a block: the address breaks the tie
			}
		}
	}
	checkBoard(t, "after awards")
	js := SeasonJSON(0)
	if !strings.Contains(js, `"holders":`+strconv.Itoa(holders.Size())+`,"leaderboard":[]`) {
		t.Fatalf("SeasonJSON(0): %s", js)
	}
	if strings.Count(SeasonJSON(100000), `"address"`) > MaxLeaderboard {
		t.Fatal("SeasonJSON does not cap its leaderboard")
	}

	// A revoke moves the holder down, ranked by the latest badge still held.
	for i, a := range addrs {
		if i%4 != 1 {
			continue
		}
		if first := strings.SplitN(BadgesOf(a), ",", 2)[0]; first != "" {
			testing.SetRealm(testing.NewUserRealm(owner))
			Revoke(cross(cur), a, first, "index test")
		}
	}
	checkBoard(t, "after revokes")

	// Leave no badges behind for the tests that follow.
	for _, a := range addrs {
		for _, b := range strings.Split(BadgesOf(a), ",") {
			if b != "" {
				testing.SetRealm(testing.NewUserRealm(owner))
				Revoke(cross(cur), a, b, "index test")
			}
		}
	}
	if holders.Size() != 0 || rank.Size() != 0 {
		t.Fatalf("%d holders, %d ranked after revoking everything", holders.Size(), rank.Size())
	}
}

// Fifth pass V34: an announced storm can be called off before it starts.
func TestCancelStorm(cur realm, t *testing.T) {
	start := time.Now().Unix() + MinStormNotice + 3600
	testing.SetRealm(testing.NewUserRealm(owner))
	id := ScheduleStorm(cross(cur), start, 1800, "storm to call off")
	testing.SetRealm(testing.NewUserRealm(eve))
	aborts(t, "owner only", func() { CancelStorm(cross(cur), id) })
	testing.SetRealm(testing.NewUserRealm(owner))
	aborts(t, "no such storm", func() { CancelStorm(cross(cur), id+1) })
	testing.SetRealm(testing.NewUserRealm(owner))
	CancelStorm(cross(cur), id)
	if js := SeasonJSON(0); !strings.Contains(js, `"title":"storm to call off","cancelled":true`) {
		t.Fatalf("season json: %s", js)
	}
	if !strings.Contains(Render(""), "storm to call off (cancelled)") {
		t.Fatal("the page does not mark the storm cancelled")
	}
	testing.SetRealm(testing.NewUserRealm(owner))
	aborts(t, "already cancelled", func() { CancelStorm(cross(cur), id) })

	testing.SetRealm(testing.NewUserRealm(owner))
	later := ScheduleStorm(cross(cur), start, 1800, "storm that runs")
	testing.SkipHeights((start-time.Now().Unix())/5 + 1)
	testing.SetRealm(testing.NewUserRealm(owner))
	aborts(t, "has started", func() { CancelStorm(cross(cur), later) })
	if !strings.Contains(SeasonJSON(0), `"title":"storm that runs","cancelled":false`) {
		t.Fatalf("season json: %s", SeasonJSON(0))
	}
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
	if got := q(`a"b\c` + "\n"); got != `"a\"b\\c\u000a"` {
		t.Fatalf("q: %s", got)
	}
	// Fifth pass V19: printable ASCII out, whatever comes in.
	if got := q("a\x7fb\u0085c\u2028d\U0001F600e\xffz"); got != `"a\u007fb\u0085c\u2028d\ud83d\ude00e\ufffdz"` {
		t.Fatalf("q: %s", got)
	}
	if got := md("[x](http://e) <b>`c`"); got != "(x)(http://e) b'c'" {
		t.Fatalf("md: %s", got)
	}
}
