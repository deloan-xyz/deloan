package gov

import (
	"strconv"
	"strings"
	"testing"

	"chain"

	"gno.land/p/nt/testutils/v0"
	"gno.land/p/nt/ufmt/v0"
	"gno.land/r/deloan/founders"
	"gno.land/r/deloan/markets"
	"gno.land/r/deloan/testnet/tdln"
	"gno.land/r/deloan/testtokens"
	"gno.land/r/gnoswap/pool"
)

const (
	COLL = "gno.land/r/deloan/testtokens.COLL"
	LOAN = "gno.land/r/deloan/testtokens.LOAN"
	POOL = COLL + ":" + LOAN + ":3000"
	pct  = uint64(10_000_000_000_000_000)
	tdl  = int64(1_000_000) // one TDLN in base units
)

var (
	admin    = testutils.TestAddress("deloan-admin")
	alice    = testutils.TestAddress("alice") // 2 NFTs
	bob      = testutils.TestAddress("bob")   // 1 NFT
	carol    = testutils.TestAddress("carol") // 1000 TDLN locked
	dave     = testutils.TestAddress("dave")  // 500 TDLN locked
	eve      = testutils.TestAddress("eve")   // nothing
	frank    = testutils.TestAddress("frank") // locks too late
	guard    = testutils.TestAddress("guardian")
	treasury = testutils.TestAddress("treasury")
	self     = chain.PackageAddress("gno.land/r/deloan/gov")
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

// lockTDLN gives who 1,000 TDLN, as one faucet draw did before the faucet
// was limited (the token supply the quorum tests see stays the same), and
// locks amount. A draw now pays FaucetAmount once a day per address, so fresh
// helper addresses draw and pass their tokens on.
var tdlnHelpers int

func lockTDLN(cur realm, who address, amount int64) {
	for minted := int64(0); minted < 1000*tdl; minted += tdln.FaucetAmount {
		helper := testutils.TestAddress("tdln-helper-" + strconv.Itoa(tdlnHelpers))
		tdlnHelpers++
		testing.SetRealm(testing.NewUserRealm(helper))
		tdln.Faucet(cross(cur))
		testing.SetRealm(testing.NewUserRealm(helper))
		tdln.Transfer(cross(cur), who, tdln.FaucetAmount)
	}
	testing.SetRealm(testing.NewUserRealm(who))
	tdln.Approve(cross(cur), self, amount)
	testing.SetRealm(testing.NewUserRealm(who))
	Lock(cross(cur), amount)
}

// actionID reads the markets action id out of an Execute result.
func actionID(t *testing.T, res string) uint64 {
	id, err := strconv.ParseUint(strings.TrimPrefix(res, "queued as markets action "), 10, 64)
	if err != nil {
		t.Fatalf("execute result %q", res)
	}
	return id
}

func skip(seconds int64) { testing.SkipHeights(seconds/5 + 1) }

// setup: one market, owned by governance; NFTs claimed; tokens locked.
func setup(cur realm, t *testing.T) uint64 {
	_ = testtokens.BalanceOf("LOAN", self) // loads the test tokens into grc20reg
	pool.StubSet(cross(cur), POOL, 0, 0, false)
	testing.SetRealm(testing.NewUserRealm(admin))
	aid := markets.QueueCreateMarket(cross(cur), LOAN, COLL, POOL, 1800, 200, "0",
		60*pct, 70*pct, 8*pct, 50*pct, 10*pct,
		1_000_000_000, 1_000_000_000, 1_000_000_000, 0,
		2*pct, 5*pct, 75*pct, 80*pct, treasury)
	testing.SetRealm(testing.NewUserRealm(admin))
	tr := markets.QueueTransferOwnership(cross(cur), self)
	testing.SetRealm(testing.NewUserRealm(admin))
	stray := markets.QueueSetDelay(cross(cur), markets.MinDelay) // left in the queue
	skip(markets.Delay())
	testing.SetRealm(testing.NewUserRealm(admin))
	id := markets.Execute(cross(cur), aid)
	testing.SetRealm(testing.NewUserRealm(admin))
	markets.Execute(cross(cur), tr)

	// The emergency brake must not lapse: while the owner is also the
	// guardian, governance refuses to take over (review 2026-10-05 M2).
	testing.SetRealm(testing.NewUserRealm(eve))
	aborts(t, "separate from the owner", func() { AcceptMarketsOwnership(cross(cur)) })
	testing.SetRealm(testing.NewUserRealm(admin))
	g := markets.QueueSetGuardian(cross(cur), guard)
	skip(markets.Delay())
	testing.SetRealm(testing.NewUserRealm(admin))
	markets.Execute(cross(cur), g)
	testing.SetRealm(testing.NewUserRealm(eve))
	AcceptMarketsOwnership(cross(cur))
	if markets.Owner() != self || markets.Guardian() != guard {
		t.Fatal("governance does not own the markets, or the guardian moved")
	}
	// The old owner's leftovers are gone, and governance runs only what it
	// queued itself (review 2026-10-05 H1).
	testing.SetRealm(testing.NewUserRealm(eve))
	aborts(t, "not a change that a passed proposal queued", func() { ExecuteQueued(cross(cur), stray) })

	testing.SetRealm(testing.NewUserRealm(admin))
	founders.LoadAllowlist(cross(cur), alice.String()+",2\n"+bob.String()+",1\n")
	testing.SetRealm(testing.NewUserRealm(alice))
	founders.Claim(cross(cur), 2)
	testing.SetRealm(testing.NewUserRealm(bob))
	founders.Claim(cross(cur), 1)
	// NFTs give no power until the allowlist is sealed (review 2026-10-05 M3).
	skip(5)
	testing.SetRealm(testing.NewUserRealm(alice))
	aborts(t, "proposing needs", func() { ProposeMarketSwitch(cross(cur), "early", id, "freeze") })
	testing.SetRealm(testing.NewUserRealm(admin))
	founders.Seal(cross(cur))

	lockTDLN(cur, carol, 1000*tdl)
	lockTDLN(cur, dave, 500*tdl)
	skip(5) // NFTs and locks must predate a proposal to vote on it
	return id
}

func paramsArgs(lltv, bonus uint64) (uint64, uint64, uint64, uint64, uint64, int64, int64, int64, uint64, uint64, uint64, uint64) {
	return lltv - 10*pct, lltv, bonus, 50 * pct, 10 * pct, 1_000_000_000, 1_000_000_000, 1_000_000_000, 2 * pct, 5 * pct, 75 * pct, 80 * pct
}

func TestGovernance(cur realm, t *testing.T) {
	mid := setup(cur, t)

	// Proposing needs an NFT or ProposalTokens locked.
	testing.SetRealm(testing.NewUserRealm(eve))
	aborts(t, "proposing needs", func() {
		ProposeMarketSwitch(cross(cur), "freeze it", mid, "freeze")
	})
	// Hard limits are checked before a vote is even opened.
	testing.SetRealm(testing.NewUserRealm(alice))
	aborts(t, "hard limits", func() {
		ProposeParams(cross(cur), "too risky", mid, 71*pct, 81*pct, 8*pct, 50*pct, 10*pct,
			1, 1, 1, 2*pct, 5*pct, 75*pct, 80*pct)
	})

	// Lower LLTV 70 -> 65 and raise the liquidation penalty 8% -> 10%.
	testing.SetRealm(testing.NewUserRealm(alice))
	maxLTV, lltv, bonus, cf, rf, sc, bc, cc, b0, s1, s2, k := paramsArgs(65*pct, 10*pct)
	pid := ProposeParams(cross(cur), "safer market 1", mid, maxLTV, lltv, bonus, cf, rf, sc, bc, cc, b0, s1, s2, k)
	testing.SetRealm(testing.NewUserRealm(alice))
	aborts(t, "already have an open proposal", func() { ProposeMarketSwitch(cross(cur), "spam", mid, "freeze") })
	// A cut of more than 5 points is refused before any vote opens.
	testing.SetRealm(testing.NewUserRealm(bob))
	aborts(t, "at most 5 points", func() {
		ProposeParams(cross(cur), "too far", mid, 50*pct, 60*pct, 8*pct, 50*pct, 10*pct, 1, 1, 1, 2*pct, 5*pct, 75*pct, 80*pct)
	})

	lockTDLN(cur, frank, 1000*tdl) // after the proposal opened: cannot vote on it

	testing.SetRealm(testing.NewUserRealm(alice))
	Vote(cross(cur), pid, "yes") // 2 of 3 NFTs
	testing.SetRealm(testing.NewUserRealm(bob))
	Vote(cross(cur), pid, "no") // 1 of 3 NFTs
	testing.SetRealm(testing.NewUserRealm(carol))
	Vote(cross(cur), pid, "yes") // 1000 of 1500 locked
	testing.SetRealm(testing.NewUserRealm(dave))
	Vote(cross(cur), pid, "no") // 500 of 1500 locked

	// Nobody votes twice: not the same account, not the same NFT after a
	// transfer, not tokens locked after the proposal opened.
	testing.SetRealm(testing.NewUserRealm(alice))
	aborts(t, "no eligible votes", func() { Vote(cross(cur), pid, "yes") })
	ids := founders.TokensOf(alice)
	testing.SetRealm(testing.NewUserRealm(alice))
	founders.Transfer(cross(cur), eve, ids[0])
	testing.SetRealm(testing.NewUserRealm(eve))
	aborts(t, "no eligible votes", func() { Vote(cross(cur), pid, "yes") })
	testing.SetRealm(testing.NewUserRealm(frank))
	aborts(t, "no eligible votes", func() { Vote(cross(cur), pid, "yes") })

	// Tokens that voted stay locked until the vote closes.
	testing.SetRealm(testing.NewUserRealm(carol))
	aborts(t, "stay locked", func() { Unlock(cross(cur), 1) })

	// 2/3 yes on both sides: weighted yes 66.6%, no 33.3%.
	js := ProposalJSON(pid, "")
	if !strings.Contains(js, `"yes":666666666`) || !strings.Contains(js, `"passing":true`) {
		t.Fatalf("tally: %s", js)
	}

	testing.SetRealm(testing.NewUserRealm(eve))
	aborts(t, "still open", func() { Execute(cross(cur), pid) })
	skip(LaunchVotingPeriod)
	testing.SetRealm(testing.NewUserRealm(eve))
	aborts(t, "voting is closed", func() { Vote(cross(cur), pid, "no") })
	testing.SetRealm(testing.NewUserRealm(eve))
	res := Execute(cross(cur), pid)
	if !strings.HasPrefix(res, "queued as markets action ") {
		t.Fatalf("execute: %s", res)
	}
	testing.SetRealm(testing.NewUserRealm(eve))
	aborts(t, "already executed", func() { Execute(cross(cur), pid) })

	// The change then waits out the markets' own timelock.
	aid := actionID(t, res)
	testing.SetRealm(testing.NewUserRealm(eve))
	aborts(t, "timelock", func() { ExecuteQueued(cross(cur), aid) })
	skip(markets.Delay())
	testing.SetRealm(testing.NewUserRealm(eve))
	ExecuteQueued(cross(cur), aid)
	if m := markets.MarketJSON(mid); !strings.Contains(m, `"lltv":"650000000000000000"`) || !strings.Contains(m, `"liquidationBonus":"100000000000000000"`) {
		t.Fatalf("params not applied: %s", m)
	}

	// Carol's tokens are free again.
	testing.SetRealm(testing.NewUserRealm(carol))
	Unlock(cross(cur), 1000*tdl)
	if tdln.BalanceOf(carol) != 1000*tdl {
		t.Fatal("unlock did not return carol's tokens")
	}

	quorumAndSupermajority(cur, t)
	listingByVote(cur, t)
	tokenFloorAndSnapshot(cur, t)
}

// The chain clock restarts between test functions while realm state carries
// over, so the later scenarios run inside TestGovernance, in order.
func quorumAndSupermajority(cur realm, t *testing.T) {
	// State carries over from TestGovernance: eve holds 1 NFT, alice 1,
	// bob 1; dave and frank have locks; carol unlocked.
	skip(5)

	// Only bob votes: 1 of 3 NFTs on the 30% side is 9.99% turnout, under
	// the 10% quorum, so even a unanimous yes fails.
	testing.SetRealm(testing.NewUserRealm(bob))
	pid := ProposeMarketSwitch(cross(cur), "freeze market 1", 1, "freeze")
	testing.SetRealm(testing.NewUserRealm(bob))
	Vote(cross(cur), pid, "yes")
	skip(LaunchVotingPeriod)
	testing.SetRealm(testing.NewUserRealm(bob))
	aborts(t, "did not pass", func() { Execute(cross(cur), pid) })
	if !strings.Contains(ProposalJSON(pid, ""), `"status":"rejected"`) {
		t.Fatal("quorum failure should read as rejected")
	}

	// Weights need two thirds of the decisive vote and a majority on each
	// side. Tokens: dave 500 yes, frank 1000 no => 1/3 yes on the 70% side;
	// NFTs: 3 of 3 yes. Weighted yes 30% + 23.3% = 53.3%: not two thirds.
	testing.SetRealm(testing.NewUserRealm(alice))
	wid := ProposeWeights(cross(cur), "NFTs to 50%", 5000)
	for _, v := range []address{alice, bob, eve, dave} {
		testing.SetRealm(testing.NewUserRealm(v))
		Vote(cross(cur), wid, "yes")
	}
	testing.SetRealm(testing.NewUserRealm(frank))
	Vote(cross(cur), wid, "no")
	skip(LaunchVotingPeriod)
	testing.SetRealm(testing.NewUserRealm(alice))
	aborts(t, "did not pass", func() { Execute(cross(cur), wid) })

	// The token side alone clears two thirds overall (70% vs 30%), but the
	// NFT side voted it down, so a rules change fails (review 2026-10-05 H2).
	testing.SetRealm(testing.NewUserRealm(eve))
	rid := ProposeWeights(cross(cur), "tokens take everything", 0)
	for _, v := range []address{dave, frank} {
		testing.SetRealm(testing.NewUserRealm(v))
		Vote(cross(cur), rid, "yes")
	}
	for _, v := range []address{alice, bob, eve} {
		testing.SetRealm(testing.NewUserRealm(v))
		Vote(cross(cur), rid, "no")
	}
	if js := ProposalJSON(rid, ""); !strings.Contains(js, `"yes":700000000`) {
		t.Fatalf("expected 70%% weighted yes: %s", js)
	}
	skip(LaunchVotingPeriod)
	testing.SetRealm(testing.NewUserRealm(eve))
	aborts(t, "did not pass", func() { Execute(cross(cur), rid) })

	// The same split passes an ordinary proposal: freezing is a delisting.
	testing.SetRealm(testing.NewUserRealm(alice))
	fid := ProposeMarketSwitch(cross(cur), "delist market 1", 1, "freeze")
	for _, v := range []address{alice, bob, eve, dave} {
		testing.SetRealm(testing.NewUserRealm(v))
		Vote(cross(cur), fid, "yes")
	}
	testing.SetRealm(testing.NewUserRealm(frank))
	Vote(cross(cur), fid, "no")
	skip(LaunchVotingPeriod)
	testing.SetRealm(testing.NewUserRealm(alice))
	Execute(cross(cur), fid)
	if !strings.Contains(markets.MarketJSON(1), `"frozen":true`) {
		t.Fatal("market not frozen")
	}

	// A passed proposal left too long expires.
	testing.SetRealm(testing.NewUserRealm(alice))
	uid := ProposeMarketSwitch(cross(cur), "relist market 1", 1, "unfreeze")
	for _, v := range []address{alice, bob, eve, dave} {
		testing.SetRealm(testing.NewUserRealm(v))
		Vote(cross(cur), uid, "yes")
	}
	skip(LaunchVotingPeriod + ExecutionWindow)
	testing.SetRealm(testing.NewUserRealm(alice))
	aborts(t, "expired", func() { Execute(cross(cur), uid) })
}

func listingByVote(cur realm, t *testing.T) {
	skip(5)
	before := markets.MarketCount()
	testing.SetRealm(testing.NewUserRealm(alice))
	maxLTV, lltv, bonus, cf, rf, sc, bc, cc, b0, s1, s2, k := paramsArgs(70*pct, 8*pct)
	lid := ProposeListing(cross(cur), "list COLL loans against LOAN", COLL, LOAN, POOL, 1800, 200, "0",
		maxLTV, lltv, bonus, cf, rf, sc, bc, cc, b0, s1, s2, k, treasury)
	for _, v := range []address{alice, bob, eve, dave, frank} {
		testing.SetRealm(testing.NewUserRealm(v))
		Vote(cross(cur), lid, "yes")
	}
	skip(LaunchVotingPeriod)
	testing.SetRealm(testing.NewUserRealm(eve))
	res := Execute(cross(cur), lid)
	aid := actionID(t, res)
	skip(markets.Delay())
	testing.SetRealm(testing.NewUserRealm(eve))
	ExecuteQueued(cross(cur), aid)
	if markets.MarketCount() != before+1 {
		t.Fatalf("market count %d, want %d", markets.MarketCount(), before+1)
	}
	if !strings.Contains(Render(""), "list COLL loans against LOAN") {
		t.Fatal("proposal missing from the page")
	}
	_ = ProposalsJSON(0, 10)
	_ = ConfigJSON()
	_ = VoterJSON(alice)
}

// Review 2026-10-05 H2 and L1: a few tokens locked when nobody else is
// locked cannot speak for the whole token side, and a lock made in the
// same second a proposal opens is not in its snapshot.
func tokenFloorAndSnapshot(cur realm, t *testing.T) {
	for _, v := range []address{dave, frank} {
		testing.SetRealm(testing.NewUserRealm(v))
		Unlock(cross(cur), 1000*tdl-boolToInt(v == dave)*500*tdl)
	}
	lockTDLN(cur, carol, 1) // one base unit: the only lock left
	skip(5)
	// Supply is now 4,000 TDLN (four faucet draws), so the floor is 400.
	// Without it carol's single unit would be the whole token side: 70%.
	testing.SetRealm(testing.NewUserRealm(eve))
	pid := ProposeMarketSwitch(cross(cur), "freeze market 2", 2, "freeze")
	testing.SetRealm(testing.NewUserRealm(carol))
	Vote(cross(cur), pid, "yes")
	js := ProposalJSON(pid, "")
	if !strings.Contains(js, `"tokLocked":"400000000"`) {
		t.Fatalf("token side not floored: %s", js)
	}
	skip(LaunchVotingPeriod)
	testing.SetRealm(testing.NewUserRealm(eve))
	aborts(t, "did not pass", func() { Execute(cross(cur), pid) })

	// alice locks 1,000 in the very second bob opens a proposal: it cannot
	// vote on it, so the snapshot leaves it out (floor 500 of 5,000 supply).
	lockTDLN(cur, alice, 1000*tdl)
	testing.SetRealm(testing.NewUserRealm(bob))
	bid := ProposeMarketSwitch(cross(cur), "same second", 2, "freeze")
	if js := ProposalJSON(bid, ""); !strings.Contains(js, `"tokLocked":"500000000"`) {
		t.Fatalf("same-second lock in the snapshot: %s", js)
	}
}

func boolToInt(b bool) int64 {
	if b {
		return 1
	}
	return 0
}
