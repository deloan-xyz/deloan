// Package tusd is a TESTNET-ONLY stand-in for a dollar stablecoin, so the
// markets can be tried against "dollars" before any stablecoin exists on
// gno.land. Anyone can draw from the faucet, at most once an hour per
// address. It has no value. Never deploy on mainnet.
package tusd

import (
	"time"

	"gno.land/p/nt/avl/v0"
	"gno.land/p/nt/grc20/v0"
	"gno.land/r/nt/grc20reg/v0"
)

const (
	FaucetAmount   int64 = 2_500_000_000 // 2,500 TUSD (6 decimals)
	FaucetCooldown int64 = 3600
)

var (
	Token  *grc20.Token
	ledger *grc20.PrivateLedger
	last   = avl.NewTree() // address -> last faucet time
)

func init(cur realm) {
	Token, ledger = grc20.NewToken("Test USD", "TUSD", 6, 0, cur)
	grc20reg.Register(cross(cur), Token, "")
}

// Faucet sends FaucetAmount to the caller, once per FaucetCooldown.
func Faucet(cur realm) {
	caller := cur.Previous().Address()
	now := time.Now().Unix()
	if v := last.Get(caller.String()); v != nil && now-v.(int64) < FaucetCooldown {
		panic("tusd: faucet used less than an hour ago")
	}
	last.Set(caller.String(), now)
	if err := ledger.Mint(caller, FaucetAmount); err != nil {
		panic(err)
	}
}

func BalanceOf(owner address) int64          { return Token.BalanceOf(owner) }
func Allowance(owner, spender address) int64 { return Token.Allowance(owner, spender) }
func TotalSupply() int64                     { return Token.TotalSupply() }

func Transfer(cur realm, to address, amount int64) {
	if err := ledger.CallerTeller().Transfer(0, cur, to, amount); err != nil {
		panic(err)
	}
}

func Approve(cur realm, spender address, amount int64) {
	if err := ledger.CallerTeller().Approve(0, cur, spender, amount); err != nil {
		panic(err)
	}
}

func TransferFrom(cur realm, from, to address, amount int64) {
	if err := ledger.CallerTeller().TransferFrom(0, cur, from, to, amount); err != nil {
		panic(err)
	}
}

func Render(path string) string { return Token.RenderHome() }
