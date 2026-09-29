// Package testtokens is a TEST STUB: two freely mintable GRC20 tokens (COLL
// and LOAN) registered in grc20reg, used only by local tests.
package testtokens

import (
	"gno.land/p/nt/grc20/v0"
	"gno.land/r/nt/grc20reg/v0"
)

var (
	Coll, Loan       *grc20.Token
	collAdm, loanAdm *grc20.PrivateLedger
)

func init(cur realm) {
	Coll, collAdm = grc20.NewToken("Test Collateral", "COLL", 6, 0, cur)
	Loan, loanAdm = grc20.NewToken("Test Loan", "LOAN", 6, 1, cur)
	grc20reg.Register(cross(cur), Coll, "")
	grc20reg.Register(cross(cur), Loan, "")
}

func adm(sym string) *grc20.PrivateLedger {
	if sym == "COLL" {
		return collAdm
	}
	return loanAdm
}

// Mint gives anyone any amount. Test only.
func Mint(cur realm, sym string, to address, amount int64) {
	if err := adm(sym).Mint(to, amount); err != nil {
		panic(err)
	}
}

func Approve(cur realm, sym string, spender address, amount int64) {
	if err := adm(sym).CallerTeller().Approve(0, cur, spender, amount); err != nil {
		panic(err)
	}
}

func BalanceOf(sym string, owner address) int64 {
	if sym == "COLL" {
		return Coll.BalanceOf(owner)
	}
	return Loan.BalanceOf(owner)
}
