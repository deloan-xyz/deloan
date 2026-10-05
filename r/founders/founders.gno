// Package founders is the Deloan Founding Member NFT.
//
// Each NFT is one vote on the NFT side of Deloan governance (r/gov) and
// carries early access and a place on the founders page. It is not a share
// of any revenue and pays nothing.
//
// NFTs are claimed free from an allowlist. On mainnet the owner loads the
// allowlist frozen at the end of the testnet season (season.AllowlistCSV)
// and then seals it; after Seal nobody can add to it, so the supply is
// fixed. NFTs can be transferred; governance counts each NFT once per
// proposal, and only NFTs that existed when the proposal opened.
package founders

import (
	"strconv"
	"strings"
	"time"

	"chain"

	"gno.land/p/nt/avl/v0"
)

// PkgPath is this realm's path (rewritten by the release build).
const PkgPath = "gno.land/r/deloan/founders"

// owner is rewritten to the deployer by the release build.
const owner = address("g1v3jkcmmpdckkzerdd9h97h6lta047h6lffak4g")

// MaxPerAddress bounds one allowlist entry (the season's top tier is 5).
const MaxPerAddress = 5

type nft struct {
	Owner    address
	MintedAt int64
}

var (
	allowance = avl.NewTree() // address -> int (free mints granted)
	claimed   = avl.NewTree() // address -> int (already minted)
	tokens    = avl.NewTree() // padded id -> *nft
	owned     = avl.NewTree() // address + "/" + padded id -> true
	balances  = avl.NewTree() // address -> int
	granted   int             // sum of allowances
	nextID    uint64          = 1
	sealed    bool

	// NFTs minted in the current second, so governance can leave out of a
	// snapshot the NFTs that cannot vote on a proposal opened this second.
	lastMintAt   int64
	mintedAtLast int
)

func pad(id uint64) string {
	s := strconv.FormatUint(id, 10)
	return strings.Repeat("0", 10-len(s)) + s
}

func getInt(t *avl.Tree, k string) int {
	if v := t.Get(k); v != nil {
		return v.(int)
	}
	return 0
}

func mustOwner(cur realm) {
	if cur.Previous().Address() != owner {
		panic("founders: owner only")
	}
}

// LoadAllowlist adds "address,mints" lines (the season's AllowlistCSV
// format). An address listed again has its allowance replaced. Owner only,
// and only until Seal.
func LoadAllowlist(cur realm, csv string) int {
	mustOwner(cur)
	if sealed {
		panic("founders: allowlist is sealed")
	}
	n := 0
	for _, line := range strings.Split(strings.TrimSpace(csv), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		parts := strings.Split(line, ",")
		if len(parts) != 2 {
			panic("founders: bad line " + line)
		}
		raw := strings.TrimSpace(parts[0])
		addr := address(raw)
		mints, err := strconv.Atoi(strings.TrimSpace(parts[1]))
		// Lower case only: an upper-case spelling of the same address is
		// also valid bech32 and would be a second allowlist entry.
		if raw != strings.ToLower(raw) || !addr.IsValid() || err != nil || mints < 0 || mints > MaxPerAddress {
			panic("founders: bad line " + line)
		}
		if mints < getInt(claimed, addr.String()) {
			panic("founders: allowance below what " + addr.String() + " already claimed")
		}
		granted += mints - getInt(allowance, addr.String())
		allowance.Set(addr.String(), mints)
		n++
	}
	chain.Emit("AllowlistLoaded", "entries", strconv.Itoa(n), "granted", strconv.Itoa(granted))
	return n
}

// Seal fixes the allowlist for good. Owner only.
func Seal(cur realm) {
	mustOwner(cur)
	sealed = true
	chain.Emit("AllowlistSealed", "granted", strconv.Itoa(granted))
}

// Claim mints up to n of the caller's remaining free NFTs.
func Claim(cur realm, n int) []uint64 {
	caller := cur.Previous().Address()
	left := ClaimableOf(caller)
	if n <= 0 || n > left {
		panic("founders: nothing to claim (claimable " + strconv.Itoa(left) + ")")
	}
	var ids []uint64
	now := time.Now().Unix()
	for i := 0; i < n; i++ {
		id := nextID
		nextID++
		tokens.Set(pad(id), &nft{Owner: caller, MintedAt: now})
		owned.Set(caller.String()+"/"+pad(id), true)
		ids = append(ids, id)
		chain.Emit("Transfer", "from", "", "to", caller.String(), "id", strconv.FormatUint(id, 10))
	}
	if lastMintAt != now {
		lastMintAt, mintedAtLast = now, 0
	}
	mintedAtLast += n
	claimed.Set(caller.String(), getInt(claimed, caller.String())+n)
	balances.Set(caller.String(), getInt(balances, caller.String())+n)
	return ids
}

// Transfer sends one of the caller's NFTs to another address.
func Transfer(cur realm, to address, id uint64) {
	from := cur.Previous().Address()
	t := mustGet(id)
	if t.Owner != from {
		panic("founders: not your NFT")
	}
	if !to.IsValid() || to == from {
		panic("founders: invalid recipient")
	}
	owned.Remove(from.String() + "/" + pad(id))
	owned.Set(to.String()+"/"+pad(id), true)
	t.Owner = to
	balances.Set(from.String(), getInt(balances, from.String())-1)
	balances.Set(to.String(), getInt(balances, to.String())+1)
	chain.Emit("Transfer", "from", from.String(), "to", to.String(), "id", strconv.FormatUint(id, 10))
}

func mustGet(id uint64) *nft {
	v := tokens.Get(pad(id))
	if v == nil {
		panic("founders: no such NFT")
	}
	return v.(*nft)
}

// ---- views ----

func OwnerOf(id uint64) address  { return mustGet(id).Owner }
func MintedAt(id uint64) int64   { return mustGet(id).MintedAt }
func BalanceOf(addr address) int { return getInt(balances, addr.String()) }
func TotalSupply() int           { return int(nextID - 1) }

// SupplyBefore is the number of NFTs minted before time t, for t no earlier
// than the latest mint (governance asks with t = now).
func SupplyBefore(t int64) int {
	if t <= lastMintAt {
		return TotalSupply() - mintedAtLast
	}
	return TotalSupply()
}
func Granted() int   { return granted }
func IsSealed() bool { return sealed }

// ClaimableOf is how many free NFTs addr can still claim.
func ClaimableOf(addr address) int {
	return getInt(allowance, addr.String()) - getInt(claimed, addr.String())
}

// TokensOf lists the NFT ids addr holds, oldest first.
func TokensOf(addr address) []uint64 {
	var ids []uint64
	prefix := addr.String() + "/"
	owned.Iterate(prefix, prefix+"~", func(k string, _ any) bool {
		id, _ := strconv.ParseUint(k[len(prefix):], 10, 64)
		ids = append(ids, id)
		return false
	})
	return ids
}

// HolderJSON is addr's NFTs and what is left to claim, for the app.
func HolderJSON(addr address) string {
	var b strings.Builder
	b.WriteString(`{"address":"` + addr.String() + `","claimable":` + strconv.Itoa(ClaimableOf(addr)) + `,"ids":[`)
	for i, id := range TokensOf(addr) {
		if i > 0 {
			b.WriteString(",")
		}
		b.WriteString(strconv.FormatUint(id, 10))
	}
	b.WriteString(`],"supply":` + strconv.Itoa(TotalSupply()) + `,"granted":` + strconv.Itoa(granted) +
		`,"sealed":` + strconv.FormatBool(sealed) + `}`)
	return b.String()
}

func Render(path string) string {
	var b strings.Builder
	b.WriteString("# Deloan Founding Member\n\n")
	b.WriteString("One NFT is one vote on the NFT side of Deloan governance (30% of every decision at launch), ")
	b.WriteString("plus early access and a place on the founders page. It pays no income.\n\n")
	b.WriteString("- Minted: " + strconv.Itoa(TotalSupply()) + " of " + strconv.Itoa(granted) + " granted\n")
	if sealed {
		b.WriteString("- The allowlist is sealed: supply can never exceed what was granted.\n")
	} else {
		b.WriteString("- The allowlist is still open.\n")
	}
	return b.String()
}
