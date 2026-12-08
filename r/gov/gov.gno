// Package gov is Deloan governance: Founding Member NFTs and the governance
// token vote together, NFTs carrying 30% of every decision and the token
// 70% at launch. Once it owns the markets realm, every risk decision goes
// through a vote here: listing and removing assets, LTV and liquidation
// thresholds, the liquidation penalty, caps, rates and oracles.
//
// How a decision is made:
//
//  1. Anyone holding a Founding Member NFT, or ProposalTokens locked here,
//     opens a proposal. It records the voting power that exists at that
//     moment; power that appears later cannot vote on it.
//  2. For VotingPeriod, holders vote yes, no or abstain. Each NFT votes once
//     per proposal, whoever holds it. Tokens vote only while locked here,
//     and stay locked until every proposal they voted on has closed, so the
//     same tokens cannot vote twice.
//  3. Each side's result is a share of that side's voting power, weighted
//     30/70. The token side's power is what was locked, but never less than
//     TokenFloorBps of the token's supply, so a few tokens locked at the
//     right moment cannot speak for the whole side. A proposal passes when
//     weighted turnout reaches the quorum and yes beats no; changes to
//     roles, the timelock, the weights or these rules need two thirds of the
//     decisive vote AND a majority on each side.
//
// NFTs vote only once the founders allowlist is sealed, so nobody can mint
// votes for themselves. Each proposer has one open proposal at a time.
//  4. Anyone executes a passed proposal. Risk changes then wait out the
//     markets' own timelock (48 h), where they are public before they apply.
//
// What governance cannot do: move user funds (no code path in the markets
// realm allows it), or set parameters outside the markets' hard limits
// (LLTV <= 80%, bonus 2% to 15%, LLTV down at most 5 points per change).
// The guardian can still pause, freeze and veto a queued change; governance
// can replace or revoke the guardian. Governance takes the markets only once
// a separate guardian is in place, so the emergency brake never lapses.
package gov

import (
	"errors"
	"strconv"
	"time"

	"chain"

	"gno.land/p/deloan/wmath"
	"gno.land/p/nt/avl/v0"
	"gno.land/r/deloan/founders"
	"gno.land/r/deloan/markets"
	"gno.land/r/nt/grc20reg/v0"
)

// govToken is the grc20reg key of the governance token. Testnet builds use
// the TDLN stand-in; a mainnet build must be given the real token.
const govToken = "gno.land/r/deloan/testnet/tdln.TDLN"

const (
	LaunchNFTBps         uint64 = 3000 // 30% NFT, 70% token
	LaunchQuorumBps      uint64 = 1000 // 10% weighted turnout
	MinQuorumBps         uint64 = 500
	TokenFloorBps        uint64 = 1000 // the token side's power is at least 10% of supply
	LaunchProposalTokens int64  = 10_000_000_000
	LaunchVotingPeriod   int64  = 5 * 24 * 3600
	MinVotingPeriod      int64  = 24 * 3600
	MaxVotingPeriod      int64  = 7 * 24 * 3600
	ExecutionWindow      int64  = 7 * 24 * 3600 // a passed proposal expires after this
	scale                uint64 = 1_000_000_000 // shares in parts per billion
)

var (
	errNoProposal  = errors.New("gov: no such proposal")
	errNotEligible = errors.New("gov: proposing needs a Founding Member NFT or ProposalTokens locked")
	errNoPower     = errors.New("gov: no voting power yet; lock tokens or claim an NFT first")
	errClosed      = errors.New("gov: voting is closed")
	errNoVotes     = errors.New("gov: no eligible votes (NFTs and locks must predate the proposal, each counts once)")
	errChoice      = errors.New("gov: choice must be yes, no or abstain")
	errStillOpen   = errors.New("gov: voting is still open")
	errNotPassed   = errors.New("gov: proposal did not pass")
	errDone        = errors.New("gov: proposal already executed")
	errStale       = errors.New("gov: proposal expired; propose it again")
	errLocked      = errors.New("gov: tokens stay locked until the proposals you voted on close")
	errAmount      = errors.New("gov: invalid amount")
	errConfig      = errors.New("gov: setting outside its allowed range")
	errBusy        = errors.New("gov: you already have an open proposal")
	errNotQueued   = errors.New("gov: not a change that a passed proposal queued")
	errGuardian    = errors.New("gov: set a guardian separate from the owner before handing the markets to governance")
)

var (
	nftBps         = LaunchNFTBps
	quorumBps      = LaunchQuorumBps
	proposalTokens = LaunchProposalTokens
	votingPeriod   = LaunchVotingPeriod

	locks       = avl.NewTree() // address -> *lock
	totalLocked int64
	// Tokens whose lock clock started this second: they cannot vote on a
	// proposal opened this second, so its snapshot leaves them out.
	lockedNowAt int64
	lockedNow   int64

	lastEnd   = avl.NewTree() // proposer -> end of its latest proposal
	govQueued = avl.NewTree() // markets action id -> proposal id

	proposals        = avl.NewTree() // padded id -> *proposal
	nextID    uint64 = 1
)

type lock struct {
	Amount int64
	Since  int64 // eligible for proposals opened after this
	Until  int64 // cannot unlock before this
}

func now() int64 { return time.Now().Unix() }

func pad(id uint64) string {
	s := strconv.FormatUint(id, 10)
	for len(s) < 10 {
		s = "0" + s
	}
	return s
}

func getLock(a address) *lock {
	if v := locks.Get(a.String()); v != nil {
		return v.(*lock)
	}
	return nil
}

// ---- locking the governance token ----

// Lock moves amount of the governance token here so it can vote. Adding to
// a lock restarts its clock: the whole lock votes only on proposals opened
// afterwards. Requires an allowance for this realm.
func Lock(cur realm, amount int64) {
	if amount <= 0 {
		panic(errAmount)
	}
	caller := cur.Previous().Address()
	grc20reg.TransferFrom(0, cur, govToken, caller, cur.Address(), amount)
	l := getLock(caller)
	if l == nil {
		l = &lock{}
		locks.Set(caller.String(), l)
	}
	t := now()
	if lockedNowAt != t {
		lockedNowAt, lockedNow = t, 0
	}
	if l.Since == t {
		lockedNow += amount
	} else {
		lockedNow += l.Amount + amount // the whole lock restarts its clock
	}
	l.Amount += amount
	l.Since = t
	totalLocked += amount
	chain.Emit("Lock", "account", caller.String(), "amount", strconv.FormatInt(amount, 10))
}

// Unlock returns locked tokens once every proposal they voted on has closed.
func Unlock(cur realm, amount int64) {
	caller := cur.Previous().Address()
	l := getLock(caller)
	if l == nil || amount <= 0 || amount > l.Amount {
		panic(errAmount)
	}
	if now() < l.Until {
		panic(errLocked)
	}
	if l.Since == lockedNowAt {
		lockedNow -= amount
	}
	l.Amount -= amount
	totalLocked -= amount
	if l.Amount == 0 {
		locks.Remove(caller.String())
	}
	grc20reg.Transfer(0, cur, govToken, caller, amount)
	chain.Emit("Unlock", "account", caller.String(), "amount", strconv.FormatInt(amount, 10))
}

// ---- proposals ----

type proposal struct {
	ID       uint64
	Kind     string
	Title    string
	Proposer address
	Start    int64
	End      int64
	Super    bool // needs two thirds of the decisive vote

	// Voting power that existed when the proposal opened, and the weights.
	NFTSupply int64
	TokLocked int64
	NFTBps    uint64
	QuorumBps uint64

	NFTYes, NFTNo, NFTAbstain int64
	TokYes, TokNo, TokAbstain int64
	nftVoted                  *avl.Tree // NFT id -> true
	tokVoted                  *avl.Tree // address -> true

	Executed bool
	Result   string // what execution did, e.g. the markets action id

	// Arguments; which ones apply depends on Kind.
	MarketID     uint64
	Addr         address
	Num          int64
	LoanToken    string
	CollToken    string
	PoolPath     string
	Window       uint32
	MaxDeviation int32
	MinLiquidity string
	P            params
	Cfg          [3]int64 // config: quorum bps, proposal tokens, voting period
}

// params mirrors the markets' risk parameters (WAD fractions, base-unit caps).
type params struct {
	MaxLTV, LLTV, Bonus, CloseFactor, ReserveFactor uint64
	SupplyCap, BorrowCap, CollateralCap             int64
	RateBase, RateSlope1, RateSlope2, RateKink      uint64
}

func (p params) check() {
	if r := markets.CheckParams(p.MaxLTV, p.LLTV, p.Bonus, p.CloseFactor, p.ReserveFactor,
		p.SupplyCap, p.BorrowCap, p.CollateralCap, 0, p.RateBase, p.RateSlope1, p.RateSlope2, p.RateKink); r != "" {
		panic(errors.New(r))
	}
}

// keptMinDebt is a market's minimum debt, which proposals do not set yet: a
// parameter change keeps it (capped at the new borrow cap) and a listing
// starts without one. To be settled with the governance fixes.
func keptMinDebt(marketID uint64, borrowCap int64) int64 {
	md := markets.MinDebt(marketID)
	if md > borrowCap {
		md = borrowCap
	}
	return md
}

func canPropose(a address) bool {
	if founders.IsSealed() && founders.BalanceOf(a) > 0 {
		return true
	}
	l := getLock(a)
	return l != nil && l.Amount >= proposalTokens
}

func open(cur realm, kind, title string, super bool) *proposal {
	proposer := cur.Previous().Address()
	if !canPropose(proposer) {
		panic(errNotEligible)
	}
	t := now()
	if v := lastEnd.Get(proposer.String()); v != nil && v.(int64) >= t {
		panic(errBusy)
	}
	// Snapshot only power that can vote: NFTs once sealed, minted before
	// this second; locks whose clock started before this second.
	var nfts int64
	if founders.IsSealed() {
		nfts = int64(founders.SupplyBefore(t))
	}
	toks := totalLocked
	if lockedNowAt == t {
		toks -= lockedNow
	}
	if floor := tokenFloor(); toks > 0 && toks < floor {
		toks = floor
	}
	w := nftBps
	switch {
	case nfts == 0 && toks == 0:
		panic(errNoPower)
	case nfts == 0:
		w = 0 // nobody holds an NFT yet: the token side decides alone
	case toks == 0:
		w = 10000 // nothing locked yet: the NFT side decides alone
	}
	if len(title) == 0 || len(title) > 200 {
		panic(errors.New("gov: title must be 1 to 200 characters"))
	}
	p := &proposal{
		ID: nextID, Kind: kind, Title: title, Proposer: proposer,
		Start: t, End: t + votingPeriod, Super: super,
		NFTSupply: nfts, TokLocked: toks, NFTBps: w, QuorumBps: quorumBps,
		nftVoted: avl.NewTree(), tokVoted: avl.NewTree(),
	}
	nextID++
	proposals.Set(pad(p.ID), p)
	lastEnd.Set(proposer.String(), p.End)
	return p
}

// tokenFloor is TokenFloorBps of the governance token's supply.
func tokenFloor() int64 {
	supply := grc20reg.MustGet(govToken).TotalSupply()
	if supply <= 0 {
		return 0
	}
	return int64(wmath.MulDivDown(wmath.U(uint64(supply)), wmath.U(TokenFloorBps), wmath.U(10000)).Uint64())
}

func emitOpened(p *proposal) uint64 {
	chain.Emit("Proposed", "id", strconv.FormatUint(p.ID, 10), "kind", p.Kind, "title", p.Title,
		"proposer", p.Proposer.String(), "end", strconv.FormatInt(p.End, 10))
	return p.ID
}

// ProposeParams changes a market's risk parameters: LTV, liquidation
// threshold, liquidation penalty (bonus), caps and fee rate curve.
func ProposeParams(cur realm, title string, marketID uint64,
	maxLTV, lltv, bonus, closeFactor, reserveFactor uint64,
	supplyCap, borrowCap, collateralCap int64,
	rateBase, rateSlope1, rateSlope2, rateKink uint64,
) uint64 {
	pr := params{maxLTV, lltv, bonus, closeFactor, reserveFactor, supplyCap, borrowCap, collateralCap,
		rateBase, rateSlope1, rateSlope2, rateKink}
	pr.check()
	if r := markets.CheckLLTVChange(marketID, lltv); r != "" {
		panic(errors.New(r))
	}
	p := open(cur, "params", title, false)
	p.MarketID, p.P = marketID, pr
	return emitOpened(p)
}

// ProposeListing lists an asset: a new isolated market lending loanToken
// against collateralToken, priced by poolPath's time-weighted average.
// minLiquidity is the pool's in-range liquidity below which borrowing stops
// (decimal; "0" = no floor).
func ProposeListing(cur realm, title string,
	loanToken, collateralToken, poolPath string, window uint32, maxDeviation int32, minLiquidity string,
	maxLTV, lltv, bonus, closeFactor, reserveFactor uint64,
	supplyCap, borrowCap, collateralCap int64,
	rateBase, rateSlope1, rateSlope2, rateKink uint64,
	feeRecipient address,
) uint64 {
	pr := params{maxLTV, lltv, bonus, closeFactor, reserveFactor, supplyCap, borrowCap, collateralCap,
		rateBase, rateSlope1, rateSlope2, rateKink}
	pr.check()
	grc20reg.MustGet(loanToken)
	grc20reg.MustGet(collateralToken)
	if r := markets.CheckOracle(poolPath, loanToken, collateralToken, window, maxDeviation, minLiquidity); r != "" {
		panic(errors.New(r))
	}
	if !feeRecipient.IsValid() {
		panic(errors.New("gov: invalid fee recipient"))
	}
	p := open(cur, "list", title, false)
	p.LoanToken, p.CollToken, p.PoolPath, p.Window, p.MaxDeviation = loanToken, collateralToken, poolPath, window, maxDeviation
	p.MinLiquidity = minLiquidity
	p.P, p.Addr = pr, feeRecipient
	return emitOpened(p)
}

// ProposeMarketSwitch freezes ("delist": no new deposits, loans or
// collateral; exits and liquidations keep working), unfreezes or unpauses a
// market. These apply as soon as the proposal executes.
func ProposeMarketSwitch(cur realm, title string, marketID uint64, action string) uint64 {
	switch action {
	case "freeze", "unfreeze", "unpause":
	default:
		panic(errors.New("gov: action must be freeze, unfreeze or unpause"))
	}
	markets.MarketJSON(marketID)
	p := open(cur, action, title, false)
	p.MarketID = marketID
	return emitOpened(p)
}

// ProposeOracle changes a market's averaging window, spike tolerance and pool
// liquidity floor, and optionally its pool (poolPath "" keeps the current one).
func ProposeOracle(cur realm, title string, marketID uint64, poolPath string, window uint32, maxDeviation int32, minLiquidity string) uint64 {
	loan, coll := markets.MarketTokens(marketID)
	check := poolPath
	if check == "" {
		check = markets.OraclePool(marketID)
	}
	if r := markets.CheckOracle(check, loan, coll, window, maxDeviation, minLiquidity); r != "" {
		panic(errors.New(r))
	}
	p := open(cur, "oracle", title, false)
	p.MarketID, p.PoolPath, p.Window, p.MaxDeviation, p.MinLiquidity = marketID, poolPath, window, maxDeviation, minLiquidity
	return emitOpened(p)
}

// ProposeFeeRecipient changes where a market's reserve goes.
func ProposeFeeRecipient(cur realm, title string, marketID uint64, recipient address) uint64 {
	markets.MarketJSON(marketID)
	if !recipient.IsValid() {
		panic(errors.New("gov: invalid recipient"))
	}
	p := open(cur, "fee", title, false)
	p.MarketID, p.Addr = marketID, recipient
	return emitOpened(p)
}

// ProposeCancel cancels a change queued in the markets' timelock.
func ProposeCancel(cur realm, title string, actionID uint64) uint64 {
	p := open(cur, "cancel", title, false)
	p.Num = int64(actionID)
	return emitOpened(p)
}

// ProposeRole changes a role (two thirds): "guardian" sets a new guardian,
// "revoke-guardian" removes it, "owner" moves the markets to a new owner
// (a governance upgrade), "delay" sets the markets' timelock in seconds.
func ProposeRole(cur realm, title string, role string, addr address, seconds int64) uint64 {
	switch role {
	case "guardian", "owner":
		if !addr.IsValid() {
			panic(errors.New("gov: invalid address"))
		}
	case "revoke-guardian":
	case "delay":
		if seconds < markets.MinDelay || seconds > markets.MaxDelay {
			panic(errConfig)
		}
	default:
		panic(errors.New("gov: role must be guardian, revoke-guardian, owner or delay"))
	}
	p := open(cur, role, title, true)
	p.Addr, p.Num = addr, seconds
	return emitOpened(p)
}

// ProposeWeights sets the NFT side's share of every decision in basis
// points (the token side gets the rest). Two thirds.
func ProposeWeights(cur realm, title string, nftShareBps uint64) uint64 {
	if nftShareBps > 10000 {
		panic(errConfig)
	}
	p := open(cur, "weights", title, true)
	p.Num = int64(nftShareBps)
	return emitOpened(p)
}

// ProposeRules sets the quorum (bps of weighted turnout), the tokens needed
// to propose, and the voting period in seconds. Two thirds.
func ProposeRules(cur realm, title string, quorum uint64, minTokens int64, period int64) uint64 {
	if quorum < MinQuorumBps || quorum > 10000 || minTokens <= 0 || period < MinVotingPeriod || period > MaxVotingPeriod {
		panic(errConfig)
	}
	p := open(cur, "rules", title, true)
	p.Cfg = [3]int64{int64(quorum), minTokens, period}
	return emitOpened(p)
}

// ---- voting ----

// Vote casts all of the caller's eligible power on a proposal: every NFT it
// holds that existed when the proposal opened and has not voted on it yet,
// and its token lock if that predates the proposal.
func Vote(cur realm, id uint64, choice string) {
	if choice != "yes" && choice != "no" && choice != "abstain" {
		panic(errChoice)
	}
	p := mustGet(id)
	t := now()
	if t > p.End {
		panic(errClosed)
	}
	voter := cur.Previous().Address()
	var nfts, toks int64
	if p.NFTSupply > 0 { // NFTs had power when this proposal opened
		for _, nid := range founders.TokensOf(voter) {
			k := strconv.FormatUint(nid, 10)
			if founders.MintedAt(nid) < p.Start && !p.nftVoted.Has(k) {
				p.nftVoted.Set(k, true)
				nfts++
			}
		}
	}
	if l := getLock(voter); l != nil && l.Since < p.Start && !p.tokVoted.Has(voter.String()) {
		p.tokVoted.Set(voter.String(), true)
		toks = l.Amount
		if l.Until < p.End {
			l.Until = p.End
		}
	}
	if nfts == 0 && toks == 0 {
		panic(errNoVotes)
	}
	switch choice {
	case "yes":
		p.NFTYes += nfts
		p.TokYes += toks
	case "no":
		p.NFTNo += nfts
		p.TokNo += toks
	default:
		p.NFTAbstain += nfts
		p.TokAbstain += toks
	}
	chain.Emit("Vote", "id", strconv.FormatUint(id, 10), "voter", voter.String(), "choice", choice,
		"nfts", strconv.FormatInt(nfts, 10), "tokens", strconv.FormatInt(toks, 10))
}

// share is votes as parts per billion of the power that could vote.
func share(votes, of int64) uint64 {
	if of <= 0 || votes <= 0 {
		return 0
	}
	return wmath.MulDivDown(wmath.U(uint64(votes)), wmath.U(scale), wmath.U(uint64(of))).Uint64()
}

// Tally returns the weighted yes, no and abstain shares in parts per billion.
func (p *proposal) Tally() (yes, no, abstain uint64) {
	w := func(nft, tok int64) uint64 {
		return (p.NFTBps*share(nft, p.NFTSupply) + (10000-p.NFTBps)*share(tok, p.TokLocked)) / 10000
	}
	return w(p.NFTYes, p.TokYes), w(p.NFTNo, p.TokNo), w(p.NFTAbstain, p.TokAbstain)
}

// Passed reports whether the proposal met the quorum and won its majority.
func (p *proposal) Passed() bool {
	yes, no, abstain := p.Tally()
	if yes+no+abstain < p.QuorumBps*(scale/10000) || yes <= no {
		return false
	}
	if p.Super {
		// Two thirds overall, and neither side outvoted: the smaller side
		// can block a change to the rules themselves.
		if p.NFTSupply > 0 && p.NFTBps > 0 && p.NFTYes <= p.NFTNo {
			return false
		}
		if p.TokLocked > 0 && p.NFTBps < 10000 && p.TokYes <= p.TokNo {
			return false
		}
		return yes*3 >= (yes+no)*2
	}
	return true
}

func (p *proposal) status(t int64) string {
	switch {
	case p.Executed:
		return "executed"
	case t <= p.End:
		return "voting"
	case !p.Passed():
		return "rejected"
	case t > p.End+ExecutionWindow:
		return "expired"
	default:
		return "passed"
	}
}

// ---- execution ----

// Execute carries out a passed proposal. Anyone may call it. Risk changes
// are queued in the markets' timelock; ExecuteQueued applies them later.
func Execute(cur realm, id uint64) string {
	p := mustGet(id)
	t := now()
	switch {
	case p.Executed:
		panic(errDone)
	case t <= p.End:
		panic(errStillOpen)
	case !p.Passed():
		panic(errNotPassed)
	case t > p.End+ExecutionWindow:
		panic(errStale)
	}
	p.Executed = true
	queued := func(aid uint64) string {
		govQueued.Set(strconv.FormatUint(aid, 10), p.ID)
		return "queued as markets action " + strconv.FormatUint(aid, 10)
	}
	pr := p.P
	switch p.Kind {
	case "params":
		p.Result = queued(markets.QueueSetParams(cross(cur), p.MarketID,
			pr.MaxLTV, pr.LLTV, pr.Bonus, pr.CloseFactor, pr.ReserveFactor,
			pr.SupplyCap, pr.BorrowCap, pr.CollateralCap, keptMinDebt(p.MarketID, pr.BorrowCap),
			pr.RateBase, pr.RateSlope1, pr.RateSlope2, pr.RateKink))
	case "list":
		p.Result = queued(markets.QueueCreateMarket(cross(cur), p.LoanToken, p.CollToken, p.PoolPath, p.Window, p.MaxDeviation, p.MinLiquidity,
			pr.MaxLTV, pr.LLTV, pr.Bonus, pr.CloseFactor, pr.ReserveFactor,
			pr.SupplyCap, pr.BorrowCap, pr.CollateralCap, 0, pr.RateBase, pr.RateSlope1, pr.RateSlope2, pr.RateKink, p.Addr))
	case "oracle":
		p.Result = queued(markets.QueueSetOracle(cross(cur), p.MarketID, p.PoolPath, p.Window, p.MaxDeviation, p.MinLiquidity))
	case "fee":
		p.Result = queued(markets.QueueSetFeeRecipient(cross(cur), p.MarketID, p.Addr))
	case "freeze":
		markets.Freeze(cross(cur), p.MarketID)
		p.Result = "market frozen"
	case "unfreeze":
		markets.Unfreeze(cross(cur), p.MarketID)
		p.Result = "market unfrozen"
	case "unpause":
		markets.Unpause(cross(cur), p.MarketID)
		p.Result = "market unpaused; liquidations resume after the grace period"
	case "cancel":
		markets.Cancel(cross(cur), uint64(p.Num))
		p.Result = "markets action cancelled"
	case "guardian":
		p.Result = queued(markets.QueueSetGuardian(cross(cur), p.Addr))
	case "revoke-guardian":
		markets.RevokeGuardian(cross(cur))
		p.Result = "guardian revoked"
	case "owner":
		p.Result = queued(markets.QueueTransferOwnership(cross(cur), p.Addr))
	case "delay":
		p.Result = queued(markets.QueueSetDelay(cross(cur), p.Num))
	case "weights":
		nftBps = uint64(p.Num)
		p.Result = "weights set"
	case "rules":
		quorumBps, proposalTokens, votingPeriod = uint64(p.Cfg[0]), p.Cfg[1], p.Cfg[2]
		p.Result = "rules set"
	default:
		panic("gov: unknown proposal kind " + p.Kind)
	}
	chain.Emit("Executed", "id", strconv.FormatUint(id, 10), "kind", p.Kind, "result", p.Result)
	return p.Result
}

// ExecuteQueued applies a markets action that a passed proposal queued,
// once its timelock has run. Anyone may call it.
func ExecuteQueued(cur realm, actionID uint64) uint64 {
	k := strconv.FormatUint(actionID, 10)
	if !govQueued.Has(k) {
		panic(errNotQueued)
	}
	created := markets.Execute(cross(cur), actionID)
	govQueued.Remove(k)
	return created
}

// AcceptMarketsOwnership completes a transfer of the markets to this realm
// (the deployer queues QueueTransferOwnership to this realm's address).
func AcceptMarketsOwnership(cur realm) {
	if markets.Guardian() == markets.Owner() {
		panic(errGuardian)
	}
	markets.AcceptOwnership(cross(cur))
}

func mustGet(id uint64) *proposal {
	v := proposals.Get(pad(id))
	if v == nil {
		panic(errNoProposal)
	}
	return v.(*proposal)
}
