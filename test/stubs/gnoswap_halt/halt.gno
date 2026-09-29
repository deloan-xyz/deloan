// Package halt is a TEST STUB standing in for gno.land/r/gnoswap/halt/v1.
// Staged only while local tests run; never deployed.
package halt

var pool, router bool

// StubSet sets the halt flags. Test only.
func StubSet(cur realm, poolHalted, routerHalted bool) { pool, router = poolHalted, routerHalted }

func IsHaltedPool() bool   { return pool }
func IsHaltedRouter() bool { return router }
