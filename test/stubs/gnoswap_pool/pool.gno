// Package pool is a TEST STUB standing in for gno.land/r/gnoswap/pool.
//
// It is staged at the real path only while local tests run and must never be
// deployed. It reproduces the exact signatures Deloan calls on mainnet
// (ExistsPoolPath, Observe, GetSlot0Tick, GetSlot0Unlocked) and adds StubSet so tests can put
// the TWAP, the spot tick and oracle failures wherever they need them.
package pool

import (
	"errors"

	"gno.land/p/nt/avl/v0"
	u256 "gno.land/p/onbloc/uint256/v0"
)

type state struct {
	twap, spot int32
	down       bool
	card       uint16
	locked     bool
	liquidity  string
}

// Slot0 mirrors the one method Deloan uses from the real pool.Slot0.
type Slot0 struct{ observationCardinality uint16 }

func (s *Slot0) ObservationCardinality() uint16 { return s.observationCardinality }

var pools = avl.NewTree()

// StubSet creates or updates a stub pool. down makes Observe fail the way the
// real pool does when it lacks observation history for the window.
func StubSet(cur realm, poolPath string, twap, spot int32, down bool) {
	card, locked, liq := uint16(65535), false, "1000000000000000000000"
	if old := get(poolPath); old != nil {
		card, locked, liq = old.card, old.locked, old.liquidity
	}
	pools.Set(poolPath, &state{twap: twap, spot: spot, down: down, card: card, locked: locked, liquidity: liq})
}

// StubSetLocked locks or unlocks the pool (slot0.unlocked = !locked).
func StubSetLocked(cur realm, poolPath string, locked bool) { get(poolPath).locked = locked }

// StubSetLiquidity sets the in-range liquidity (default 1e21), held constant
// over the whole window. Observe reports it through the seconds-per-liquidity
// accumulator, as the real pool does; a value that does not parse makes that
// accumulator unreadable.
func StubSetLiquidity(cur realm, poolPath string, liquidity string) {
	get(poolPath).liquidity = liquidity
}

// StubSetCardinality sets the observation buffer size (default 65535).
func StubSetCardinality(cur realm, poolPath string, card uint16) { get(poolPath).card = card }

func GetSlot0(poolPath string) Slot0 {
	s := get(poolPath)
	if s == nil {
		panic("pool not found")
	}
	return Slot0{observationCardinality: s.card}
}

func get(poolPath string) *state {
	v := pools.Get(poolPath)
	if v == nil {
		return nil
	}
	return v.(*state)
}

func ExistsPoolPath(poolPath string) bool { return get(poolPath) != nil }

func Observe(poolPath string, secondsAgos []uint32) ([]int64, []string, error) {
	s := get(poolPath)
	if s == nil {
		return nil, nil, errors.New("pool not found")
	}
	if s.down {
		return nil, nil, errors.New("OLD")
	}
	cums := make([]int64, len(secondsAgos))
	spl := make([]string, len(secondsAgos))
	for i, ago := range secondsAgos {
		// Cumulative consistent with a constant tick of s.twap.
		cums[i] = -int64(s.twap) * int64(ago)
		spl[i] = secondsPerLiquidity(s.liquidity, ago)
	}
	return cums, spl, nil
}

func GetSlot0Tick(poolPath string) (int32, error) {
	s := get(poolPath)
	if s == nil {
		return 0, errors.New("pool not found")
	}
	return s.spot, nil
}

func GetSlot0Unlocked(poolPath string) (bool, error) {
	s := get(poolPath)
	if s == nil {
		return false, errors.New("pool not found")
	}
	return !s.locked, nil
}

// secondsPerLiquidity is the X128 accumulator `ago` seconds back for a
// constant liquidity: base - ago * 2^128 / L. Zero liquidity adds nothing.
func secondsPerLiquidity(liquidity string, ago uint32) string {
	l, err := u256.FromDecimal(liquidity)
	if err != nil {
		return "unreadable"
	}
	base := new(u256.Uint).Lsh(u256.NewUint(1), 200)
	if l.IsZero() {
		return base.Dec()
	}
	per := new(u256.Uint).Div(new(u256.Uint).Lsh(u256.NewUint(1), 128), l)
	back := new(u256.Uint).Mul(per, u256.NewUint(uint64(ago)))
	return new(u256.Uint).Sub(base, back).Dec()
}

// StubRemove deletes a stub pool, standing in for a pool that GnoSwap no
// longer serves at its old path (a migration). Test only.
func StubRemove(cur realm, poolPath string) { pools.Remove(poolPath) }

// The real r/gnoswap/pool is a proxy; GetImplementationPackagePath reports the
// implementation currently serving every call. StubSetImpl changes it, as an
// UpgradeImpl by GnoSwap's admin would. Test only.
var impl = "gno.land/r/gnoswap/pool/v1"

func GetImplementationPackagePath() string { return impl }

func StubSetImpl(cur realm, path string) { impl = path }
