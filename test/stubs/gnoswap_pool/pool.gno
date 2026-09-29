// Package pool is a TEST STUB standing in for gno.land/r/gnoswap/pool.
//
// It is staged at the real path only while local tests run and must never be
// deployed. It reproduces the exact signatures Deloan calls on mainnet
// (ExistsPoolPath, Observe, GetSlot0Tick) and adds StubSet so tests can put
// the TWAP, the spot tick and oracle failures wherever they need them.
package pool

import (
	"errors"

	"gno.land/p/nt/avl/v0"
)

type state struct {
	twap, spot int32
	down       bool
	card       uint16
}

// Slot0 mirrors the one method Deloan uses from the real pool.Slot0.
type Slot0 struct{ observationCardinality uint16 }

func (s *Slot0) ObservationCardinality() uint16 { return s.observationCardinality }

var pools = avl.NewTree()

// StubSet creates or updates a stub pool. down makes Observe fail the way the
// real pool does when it lacks observation history for the window.
func StubSet(cur realm, poolPath string, twap, spot int32, down bool) {
	card := uint16(65535)
	if old := get(poolPath); old != nil {
		card = old.card
	}
	pools.Set(poolPath, &state{twap: twap, spot: spot, down: down, card: card})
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
		spl[i] = "0"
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

// StubRemove deletes a stub pool, standing in for a pool that GnoSwap no
// longer serves at its old path (a migration). Test only.
func StubRemove(cur realm, poolPath string) { pools.Remove(poolPath) }

// The real r/gnoswap/pool is a proxy; GetImplementationPackagePath reports the
// implementation currently serving every call. StubSetImpl changes it, as an
// UpgradeImpl by GnoSwap's admin would. Test only.
var impl = "gno.land/r/gnoswap/pool/v1"

func GetImplementationPackagePath() string { return impl }

func StubSetImpl(cur realm, path string) { impl = path }
