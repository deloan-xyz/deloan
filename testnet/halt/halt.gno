// Package halt is a TESTNET-ONLY stand-in for GnoSwap's halt module, for
// chains where GnoSwap is not deployed. The owner can flip the flags to
// exercise the markets' fail-closed path. Never deploy on mainnet.
package halt

// owner is rewritten to the deployer by the testnet build.
const owner = address("g1v3jkcmmpdckkzerdd9h97h6lta047h6lffak4g")

var pool, router bool

func SetHalted(cur realm, poolHalted, routerHalted bool) {
	if cur.Previous().Address() != owner {
		panic("testnet halt: owner only")
	}
	pool, router = poolHalted, routerHalted
}

func IsHaltedPool() bool   { return pool }
func IsHaltedRouter() bool { return router }
