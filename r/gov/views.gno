package gov

import (
	"strconv"
	"strings"

	"chain"

	"gno.land/r/deloan/founders"
	"gno.land/r/nt/grc20reg/v0"
)

const pkgPath = "gno.land/r/deloan/gov"

// realmAddress is this realm's address, which voters approve on the token.
func realmAddress() address { return chain.PackageAddress(pkgPath) }

// ConfigJSON is governance's current rules and voting power.
func ConfigJSON() string {
	tok := grc20reg.MustGet(govToken)
	return `{"nftBps":` + u(nftBps) + `,"quorumBps":` + u(quorumBps) +
		`,"proposalTokens":"` + i(proposalTokens) + `","votingPeriod":` + i(votingPeriod) +
		`,"executionWindow":` + i(ExecutionWindow) + `,"token":` + q(govToken) +
		`,"tokenSymbol":` + q(tok.GetSymbol()) + `,"tokenDecimals":` + strconv.Itoa(tok.GetDecimals()) +
		`,"address":` + q(realmAddress().String()) + `,"founders":` + q(founders.PkgPath) +
		`,"totalLocked":"` + i(totalLocked) + `","nftSupply":` + strconv.Itoa(founders.TotalSupply()) +
		`,"proposals":` + strconv.FormatUint(nextID-1, 10) + `,"now":` + i(now()) + `}`
}

// VoterJSON is an account's voting power: its lock and its NFTs.
func VoterJSON(addr address) string {
	var amount, since, until int64
	if l := getLock(addr); l != nil {
		amount, since, until = l.Amount, l.Since, l.Until
	}
	return `{"address":` + q(addr.String()) + `,"locked":"` + i(amount) + `","since":` + i(since) +
		`,"until":` + i(until) + `,"nfts":` + strconv.Itoa(founders.BalanceOf(addr)) +
		`,"canPropose":` + strconv.FormatBool(canPropose(addr)) + `}`
}

// ProposalsJSON lists up to limit proposals, newest first, starting below
// before (0 = from the newest).
func ProposalsJSON(before uint64, limit int) string {
	if before == 0 || before > nextID {
		before = nextID
	}
	var parts []string
	for id := before - 1; id >= 1 && len(parts) < limit; id-- {
		parts = append(parts, proposalJSON(mustGet(id), ""))
	}
	return "[" + strings.Join(parts, ",") + "]"
}

// ProposalJSON is one proposal; with a voter address it also says whether
// that voter has voted and how much eligible power it still has.
func ProposalJSON(id uint64, voter string) string { return proposalJSON(mustGet(id), voter) }

func proposalJSON(p *proposal, voter string) string {
	yes, no, abstain := p.Tally()
	t := now()
	var b strings.Builder
	b.WriteString(`{"id":` + strconv.FormatUint(p.ID, 10) + `,"kind":` + q(p.Kind) + `,"title":` + q(p.Title) +
		`,"proposer":` + q(p.Proposer.String()) + `,"start":` + i(p.Start) + `,"end":` + i(p.End) +
		`,"status":` + q(p.status(t)) + `,"super":` + strconv.FormatBool(p.Super) +
		`,"nftSupply":` + i(p.NFTSupply) + `,"tokLocked":"` + i(p.TokLocked) + `","nftBps":` + u(p.NFTBps) +
		`,"quorumBps":` + u(p.QuorumBps) +
		`,"nft":{"yes":` + i(p.NFTYes) + `,"no":` + i(p.NFTNo) + `,"abstain":` + i(p.NFTAbstain) + `}` +
		`,"tok":{"yes":"` + i(p.TokYes) + `","no":"` + i(p.TokNo) + `","abstain":"` + i(p.TokAbstain) + `"}` +
		`,"weighted":{"yes":` + u(yes) + `,"no":` + u(no) + `,"abstain":` + u(abstain) + `,"scale":` + u(scale) + `}` +
		`,"passing":` + strconv.FormatBool(p.Passed()) + `,"result":` + q(p.Result) + `,"args":` + argsJSON(p))
	if voter != "" {
		a := address(voter)
		var nfts, toks int64
		for _, nid := range founders.TokensOf(a) {
			if founders.MintedAt(nid) < p.Start && !p.nftVoted.Has(strconv.FormatUint(nid, 10)) {
				nfts++
			}
		}
		if l := getLock(a); l != nil && l.Since < p.Start && !p.tokVoted.Has(voter) {
			toks = l.Amount
		}
		b.WriteString(`,"voter":{"nfts":` + i(nfts) + `,"tokens":"` + i(toks) + `","voted":` +
			strconv.FormatBool(p.tokVoted.Has(voter) || votedAnyNFT(p, a)) + `}`)
	}
	b.WriteString(`}`)
	return b.String()
}

func votedAnyNFT(p *proposal, a address) bool {
	for _, nid := range founders.TokensOf(a) {
		if p.nftVoted.Has(strconv.FormatUint(nid, 10)) {
			return true
		}
	}
	return false
}

func argsJSON(p *proposal) string {
	pr := p.P
	params := `{"maxLtv":"` + u(pr.MaxLTV) + `","lltv":"` + u(pr.LLTV) + `","liquidationBonus":"` + u(pr.Bonus) +
		`","closeFactor":"` + u(pr.CloseFactor) + `","reserveFactor":"` + u(pr.ReserveFactor) +
		`","supplyCap":"` + i(pr.SupplyCap) + `","borrowCap":"` + i(pr.BorrowCap) + `","collateralCap":"` + i(pr.CollateralCap) +
		`","rateBase":"` + u(pr.RateBase) + `","rateSlope1":"` + u(pr.RateSlope1) + `","rateSlope2":"` + u(pr.RateSlope2) +
		`","rateKink":"` + u(pr.RateKink) + `"}`
	switch p.Kind {
	case "params":
		return `{"market":` + strconv.FormatUint(p.MarketID, 10) + `,"params":` + params + `}`
	case "list":
		return `{"loan":` + q(p.LoanToken) + `,"collateral":` + q(p.CollToken) + `,"pool":` + q(p.PoolPath) +
			`,"window":` + strconv.FormatUint(uint64(p.Window), 10) + `,"maxDeviation":` + strconv.Itoa(int(p.MaxDeviation)) + `,"minLiquidity":` + q(p.MinLiquidity) +
			`,"feeRecipient":` + q(p.Addr.String()) + `,"params":` + params + `}`
	case "oracle":
		return `{"market":` + strconv.FormatUint(p.MarketID, 10) + `,"pool":` + q(p.PoolPath) +
			`,"window":` + strconv.FormatUint(uint64(p.Window), 10) + `,"maxDeviation":` + strconv.Itoa(int(p.MaxDeviation)) + `,"minLiquidity":` + q(p.MinLiquidity) + `}`
	case "fee":
		return `{"market":` + strconv.FormatUint(p.MarketID, 10) + `,"recipient":` + q(p.Addr.String()) + `}`
	case "freeze", "unfreeze", "unpause":
		return `{"market":` + strconv.FormatUint(p.MarketID, 10) + `}`
	case "cancel":
		return `{"action":` + i(p.Num) + `}`
	case "guardian", "owner":
		return `{"address":` + q(p.Addr.String()) + `}`
	case "delay":
		return `{"seconds":` + i(p.Num) + `}`
	case "weights":
		return `{"nftBps":` + i(p.Num) + `}`
	case "rules":
		return `{"quorumBps":` + i(p.Cfg[0]) + `,"proposalTokens":"` + i(p.Cfg[1]) + `","votingPeriod":` + i(p.Cfg[2]) + `}`
	}
	return `{}`
}

func Render(path string) string {
	var b strings.Builder
	b.WriteString("# Deloan governance\n\n")
	b.WriteString("Founding Member NFTs carry " + pctBps(nftBps) + " of every decision and the locked governance token " +
		pctBps(10000-nftBps) + ". Quorum " + pctBps(quorumBps) + " weighted turnout; voting lasts " +
		strconv.FormatInt(votingPeriod/3600, 10) + " hours.\n\n")
	if nextID == 1 {
		b.WriteString("No proposals yet.\n")
		return b.String()
	}
	b.WriteString("| # | Proposal | Status |\n|---|---|---|\n")
	t := now()
	for id := nextID - 1; id >= 1 && id+20 >= nextID; id-- {
		p := mustGet(id)
		b.WriteString("| " + strconv.FormatUint(id, 10) + " | " + md(p.Title) + " | " + p.status(t) + " |\n")
	}
	return b.String()
}

func i(v int64) string  { return strconv.FormatInt(v, 10) }
func u(v uint64) string { return strconv.FormatUint(v, 10) }

func pctBps(bps uint64) string {
	s := strconv.FormatUint(bps/100, 10)
	if r := bps % 100; r != 0 {
		s += "." + strconv.FormatUint(r/10, 10)
		if r%10 != 0 {
			s += strconv.FormatUint(r%10, 10)
		}
	}
	return s + "%"
}

// q quotes a string for JSON; titles are user input.
func q(s string) string {
	var out strings.Builder
	out.WriteString(`"`)
	for _, r := range s {
		switch {
		case r == '"':
			out.WriteString(`\"`)
		case r == '\\':
			out.WriteString(`\\`)
		case r < 0x20:
			out.WriteString(" ")
		default:
			out.WriteRune(r)
		}
	}
	out.WriteString(`"`)
	return out.String()
}

// md keeps user titles from breaking the page's Markdown.
func md(s string) string {
	return strings.NewReplacer("[", "(", "]", ")", "<", "", ">", "", "`", "'", "|", "/", "\n", " ", "\r", " ", "\t", " ").Replace(s)
}
