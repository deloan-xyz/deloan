# Deloan dependency audit: live gno.land mainnet (gnoland-1) state and sources

Date: 2026-09-29. Node: a gnoland-1 full node, latest height ~417766 at query time.
Method: read-only `gnokey-mainnet query vm/qfile|vm/qeval|vm/qrender` only. Every source file quoted below
was downloaded from the chain into `.deps/<pkgpath>/` (line numbers refer to those copies).
Pool enumeration trick (read-only): `pool.GetPools().Iterate(start, "", func(k string, v interface{}) bool { panic(k) })`
returns the first key at or after `start` in the panic message.

Packages downloaded: r/gnoswap/pool (proxy), r/gnoswap/pool/v1 (implementation), r/gnoswap/router (+v1),
r/gnoswap/halt/v1, r/gnoswap/access/v1, r/gnoswap/rbac/v1, p/gnoswap/version_manager/v1, p/gnoswap/store/v1,
r/nt/grc20reg/v0, p/nt/grc20/v0, r/gnoland/wugnot, r/gnoswap/gns.

## Findings

### F1 (critical, launch blocker, configuration not code): the token keys and the pool path in the brief do not exist on chain
- grc20reg keys are `rlmPath.SYMBOL`, not the bare realm path (grc20reg.gno:15 `// rlmPath.symbol -> *Token`, :39-40
  `key := fqname.Construct(rlmPath, token.GetSymbol())`).
- Live: `grc20reg.Get("gno.land/r/gnoland/wugnot")` = nil, `grc20reg.Get("gno.land/r/gnoswap/gns")` = nil.
  The registered keys are `gno.land/r/gnoland/wugnot.wugnot` (decimals 0, supply 3667688887227) and
  `gno.land/r/gnoswap/gns.GNS` (decimals 6, supply 107809988369544).
- Live: `pool.ExistsPoolPath("gno.land/r/gnoland/wugnot:gno.land/r/gnoswap/gns:3000")` = false at every fee tier
  (100/500/3000/10000). The five stored pools are:
  1. gno.land/r/demo/defi/grc20factory.PERUN:gno.land/r/gnoland/wugnot.wugnot:10000
  2. gno.land/r/demo/defi/grc20factory.PERUN:gno.land/r/gnoswap/gns.GNS:10000
  3. gno.land/r/g1leu8d2vsplhehcfkjg50mwgdpxdkt8tztu95wr/wbubble.BUBBLE:gno.land/r/gnoland/wugnot.wugnot:3000
  4. gno.land/r/gnoland/wugnot.wugnot:gno.land/r/gnoswap/gns.GNS:3000   <- the target pool
  5. gno.land/r/gnoland/wugnot.wugnot:gno.land/r/nym-thegnomic001/gnomic.GNOMIC:3000
- Scenario: `QueueCreateMarket("gno.land/r/gnoswap/gns", "gno.land/r/gnoland/wugnot", "gno.land/r/gnoland/wugnot:gno.land/r/gnoswap/gns:3000", ...)`
  panics at admin.gno:213 `grc20reg.MustGet(loanToken)` ("unknown token: ..."); with corrected token keys but the
  brief's pool path it panics at oracle.gno:79 (errPoolMissing). Nothing unsafe can be deployed, but every
  doc, test fixture, ops script and the brief's "Trust assumptions" that spell the paths this way are wrong.
  The protocol code itself is consistent as long as the SAME grc20reg keys are used for loanToken,
  collateralToken and inside poolPath (oracle.gno:75-76 compares the split path against the token keys).
  Note that keys contain "." and "/", never ":", so `strings.Split(poolPath, ":")` at oracle.gno:68 still yields 3 parts.

### F2 (high, accepted trust): pool implementation is hot-swappable by one EOA, no timelock, shared mutable store
- r/gnoswap/pool is a proxy: every exported function does `getImplementation().X(...)` (proxy.gno, getter.gno);
  active implementation is `gno.land/r/gnoswap/pool/v1` (live `GetImplementationPackagePath()`).
- Upgrade path: (1) any package deployed under the `gno.land/r/gnoswap/pool/` prefix may call
  `RegisterInitializer` from its init (upgrade.gno:22-43; version_manager.gno:36-50 checks caller is not a user
  and `strings.HasPrefix(pkg, domainPath+"/")`). Registering does not switch unless no implementation exists.
  (2) `UpgradeImpl(cur, packagePath)` switches immediately; only guard is
  `access.AssertIsAdminOrGovernance(caller)` (upgrade.gno:58-74) and the global lock must be free (:63).
  No delay, no announcement period inside the pool realm.
- Live roles (rbac render): admin = owner = `g1qvtuwyxcwezfqu3fp56pr5krgfjjyumeeecmzg` (an EOA, rbac/consts.gno:8),
  governance = `g109hw2sc704c2vnxy2y89vjyqluvzra8rhp4l8w` (r/gnoswap/gov/governance). Governance may have its own
  voting delay (not audited here); the admin EOA has none.
- The new implementation receives the SAME `IPoolStore` (state.gno:52-54, version_manager.gno:88) and full write
  rights, so it can change anything: Observe semantics, GetSlot0, the observation ring, pool records, the lock.
  The proxy pins only the Go signatures (Observe returns `([]int64, []string, error)`), not behaviour.
- Scenario: a compromised admin key deploys pool/v2 whose Observe returns a chosen tick cumulative; the
  protocol prices collateral off it and can be drained up to the borrow caps. The brief lists this trust
  assumption; the new facts are: single EOA, zero delay, and the same key can also flip halts (halt.gno:16-52),
  so a "halt then upgrade then unhalt" sequence is one actor.

### F3 (medium): swaps can be frozen while IsHaltedPool() and IsHaltedRouter() are both false and Observe still answers
Three mechanisms, none visible through the halt module:
- Global reentrancy lock: `assertPoolUnlocked` is checked by Swap, Mint, Burn, IncreaseObservationCardinalityNext,
  hook setters and even UpgradeImpl (v1/lock.gno:12-16, v1/swap.gno:200, v1/pool.gno:564, upgrade.gno:63). The lock is
  ONE store key for all pools (store.gno:452-458), there is no admin unlock, and the lock.gno comment (lines 5-11)
  documents that under interrealm v2 a panic crossing the realm boundary skips the deferred unlock. If that ever
  persists (a caller recovering the panic), every pool freezes, Observe keeps returning the last extrapolated
  flat tick (read path has no lock check, v1/getter.gno:233-250), and UpgradeImpl cannot fix it.
- Swap hooks: the staker role can install `SwapEndHook`; a non-nil error from it panics every swap
  (v1/swap.gno:110-125 `access.AssertIsStaker`, :291-298). Also `SwapStartHook` and `TickCrossHook`.
- Per-operation halts that are NOT pool/router: `SetOperationStatus` can halt "withdraw" alone (SAFE_MODE,
  config.gno:60-75) which blocks Burn/Collect/CollectProtocol but not swaps; "position" halts LP changes.
  Neither freezes price, so these are fine for the protocol; listed for completeness.
- Scenario: pool swaps stop, collateral price observed by the protocol stays flat at the last tick, liquidators
  cannot sell seized collateral on GnoSwap, borrowers cannot be liquidated at a fair price. The guardian pause
  is the only backstop. Consider also gating on `pool.GetSlot0Unlocked(path)` (proxy getter.gno:365) although
  that reads the per-pool `slot0.unlocked` field, not the global store lock, so it is not a complete signal.

### F4 (low): the "impossible" cardinality attack is off by one at the protocol's own floor
- Observations are written at most once per distinct block timestamp (v1/oracle.gno:222-224
  `if last.BlockTimestamp() == blockTimestamp { return index, cardinality, nil }`), on a swap only when the tick
  changes (v1/swap.gno:270), and on any in-range mint/burn even without a tick change (v1/position.gno:196-218).
- Observe returns `errObservationTooOld` (an error, not a panic) when the target is older than the oldest
  initialized observation (v1/oracle.gno:385-387).
- With cardinality N exactly equal to Window W and one observation written every second for W consecutive
  seconds, the ring spans W-1 seconds, target = now-W is older than the oldest, Observe errors, the protocol
  reports errOracleDown and liquidations stop. This needs 1-second blocks with an observation in every block
  (dust swaps that move the tick, or in-range mint/burn). With block time >= 2 s the ring of W entries always
  spans >= W seconds and the attack is impossible. Requiring cardinality >= W+1 (or simply W+margin) removes
  the dependency on block time. The protocol already fails closed here (no wrong price, only a liquidation stall).

### F5 (low): `read()` can panic despite the "never panics" claim
- `pool.GetSlot0(poolPath)` panics on a missing pool: proxy getter.gno:380-383 -> v1/getter.gno:180-182
  `i.mustGetPool(poolPath)` -> v1/manager.gno:220-226 panics `[GNOSWAP-POOL-005] requested data not found`.
  Confirmed live with a bogus path. `GetSlot0Tick` and `Observe` return errors instead (v1/getter.gno:663-669, 233-250).
- Pools cannot be deleted in v1 (no Remove/Delete on the pools tree in v1/manager.gno or store.gno), so today this
  only fires if an upgrade removes or renames pool records. Reordering `read()` to call `Observe` or
  `GetSlot0Tick` first (both error-returning) and reading cardinality afterwards would make the claim true.

### F6 (informational): with cardinality 1 Observe does NOT fail, it extrapolates
- Live: cardinality 1, `Observe(path, {600,0})` returned `[12792539845, 12800882845]` and `OracleConsult(path, 600)`
  = 13905 = spot. The single stored observation (ts 1790656693) is older than the window, so
  getSurroundingObservations takes the `beforeOrAt.BlockTimestamp() <= target` branch (v1/oracle.gno:361-372)
  and transforms it forward with the CURRENT tick. A "TWAP" over any window equals spot whenever no observation
  falls inside the window. The protocol is protected only by its own `ObservationCardinality() < Window` check
  (oracle.gno:121), not by GnoSwap. Keep that check; it is load-bearing.
- Corollary: after `IncreaseObservationCardinalityNext(..., N)` the cardinality jumps to N on the very next
  write, because index == cardinality-1 == 0 (v1/oracle.gno:227-233). The protocol's check passes immediately,
  while only slot 0 (old) and slot 1 hold real data; the TWAP is still honest (piecewise-flat between real
  observations, falling back to slot 0 as the oldest, v1/oracle.gno:374-382) so this is not a hole, but the
  "one window of warm-up" is not what makes the price valid; the age of slot 0 is.

### F7 (informational): interpolation rounding in Observe
- Between two stored observations Observe interpolates with integer division that truncates toward zero
  before multiplying (v1/oracle.gno:320-321
  `beforeOrAt.TickCumulative() + ((after-before)/observationTimeDelta)*targetDelta`), so a cumulative can be off
  by up to `observationTimeDelta` ticks-seconds. Over a 600 s window that is < 1 tick of mean. oracleConsult's own
  mean uses floor for negatives (v1/oracle.gno:50-53), identical to tickprice.MeanTick (p/tickprice/tickprice.gno:103-116).

## Key facts for tests

### r/gnoswap/pool (proxy) API used by the protocol (exact, from getter.gno)
- `func ExistsPoolPath(poolPath string) bool` (getter.gno:22) -> v1 `pools.Has(poolPath)` (v1/getter.gno:747-750). Never panics.
- `func GetSlot0(poolPath string) Slot0` (getter.gno:380) PANICS on missing pool. Slot0 methods (pool.gno:583-619):
  `SqrtPriceX96() *u256.Uint` (clone), `Tick() int32`, `FeeProtocol() uint8`, `Unlocked() bool`,
  `ObservationIndex() uint16`, `ObservationCardinality() uint16`, `ObservationCardinalityNext() uint16`.
- `func GetSlot0Tick(poolPath string) (int32, error)` (getter.gno:353): `(0, err)` on missing pool.
- `func Observe(poolPath string, secondsAgos []uint32) ([]int64, []string, error)` (getter.gno:420). Order of
  results = order of secondsAgos, so `Observe(p, {W, 0})` gives cums[0] = older, cums[1] = now, matching
  `tickprice.MeanTick(cums[0], cums[1], W)`. Error cases (all return `nil, nil, err`, never panic):
  missing pool; missing observation tree; cardinality 0; `secondsAgo > now` (errObservationBeforeEpoch,
  v1/oracle.gno:288); target older than oldest initialized observation (errObservationTooOld, :385-387);
  uninitialized index slot. secondsAgo == 0 returns the current observation transformed to `time.Now()` (:267-285).
  In a tx `time.Now()` is block time; in vm/qeval it is the query context time.
- `func OracleConsult(poolPath string, secondsAgo uint32) (int32, string, error)` (getter.gno:655) is GnoSwap's own
  mean tick with the same floor rounding; usable as a cross-check in tests.
- `func GetObservationAt(poolPath string, index uint16) (Observation, error)`; Observation getters
  `BlockTimestamp() int64`, `TickCumulative() int64`, `SecondsPerLiquidityCumulativeX128() string`, `Initialized() bool`.
- `func IncreaseObservationCardinalityNext(cur realm, token0Path, token1Path string, fee uint32, cardinalityNext uint16)`
  (proxy.gno:58): permissionless (v1/pool.gno:554-600 has only AssertIsRlmCurrent + lock + halt checks; no
  assertIsNotUserCall, so an EOA may call it). Caps at 65535 (v1/oracle.gno:13). grow() pre-allocates slots with
  `MakeObservation(1, 0, "0", false)` (:194-196), so the caller pays the storage. Cardinality itself only rises at
  the next write when `index == cardinality-1` (:227-231).
- Observation writes: swap with a tick change (v1/swap.gno:270-287, written with the PRE-swap tick and
  pre-swap liquidity, per Uniswap); in-range mint or burn regardless of tick change (v1/position.gno:196-218);
  at most one per distinct block timestamp (v1/oracle.gno:222). Zero writes for many blocks is normal when
  nobody trades; Observe then extrapolates the last tick flat.
- Swap is realm-only: `assertIsNotUserCall` (v1/swap.gno:203, v1/assert.gno:8-16); users swap through the router.
- Pool path format: `GetPoolPath(token0, token1, fee)` = `token0 + ":" + token1 + ":" + fee` with token paths
  being grc20reg keys sorted ascending (v1/assert.gno:51-58 requires token0Path < token1Path).

### r/gnoswap/halt/v1 exact exported API (getters.gno, halt.gno, assert.gno)
- `IsHaltedPool() bool`, `IsHaltedRouter() bool` exist with those names (getters.gno:44, :56). Also
  `IsHaltedPosition`, `IsHaltedProtocolFee`, `IsHaltedStaker`, `IsHaltedLaunchpad`, `IsHaltedGovernance`,
  `IsHaltedGovStaker`, `IsHaltedXGns`, `IsHaltedCommunityPool`, `IsHaltedEmission`, `IsHaltedWithdraw`;
  `IsHalted(opTypes ...OpType) (bool, error)`; `GetHaltConfig() HaltConfig`; `GetHaltConfigJson() string`;
  `AssertIsNotHalted<Op>()` panickers.
- Ops (types.gno:11-22): pool, position, protocol_fee, router, staker, launchpad, governance, gov_staker, xgns,
  community_pool, emission, withdraw. Levels (config.gno): NONE (all false), SAFE_MODE (withdraw only),
  EMERGENCY (everything except governance and withdraw), COMPLETE (all).
- Control: `SetHaltLevel(cur, level)` and `SetOperationStatus(cur, op, halted)` by admin or governance
  (halt.gno:18, :35). No per-pool halt, no swap-only halt exists in this module. Pool.Swap checks only
  `AssertIsNotHaltedPool` (v1/swap.gno:201); router entrypoints check `AssertIsNotHaltedRouter`
  (router/v1/exact_in.gno:61,129; exact_out.gno:61,130; swap_callback.gno:51).
- Live: all twelve false (`GetHaltConfigJson()`), render shows level NONE.

### r/nt/grc20reg/v0 (grc20reg.gno)
- `func Transfer(_ int, rlm realm, tokenKey string, to address, amount int64)` (:119): moves from the CALLING
  REALM's balance (`RealmTeller(0, rlm)` binds actor = rlm.Address(), p/nt/grc20/v0/tellers.gno:32-48).
  Matches `grc20reg.Transfer(0, cur, token, to, amount)` in markets.gno:78.
- `func TransferFrom(_ int, rlm realm, tokenKey string, from, to address, amount int64)` (:137): spender = calling
  realm, moves owner `from` -> `to`. Matches `grc20reg.TransferFrom(0, cur, token, from, cur.Address(), amount)`
  in markets.gno:68. Non-crossing; MsgCall cannot reach these.
- `MustGet(key) *grc20.Token` panics `"unknown token: " + key` (:68-74); `Get` returns nil.
- No unregister, no re-point: the only write is `registry.Set` inside `Register`, guarded by `registry.Has(key)`
  (:46-49); Register requires `token.ID()` to start with `rlmPath.symbol.` so only the token's own realm can
  register that key (:39-45). Keys are immutable once set.
- Ledger semantics (p/nt/grc20/v0/token.gno): amount < 0 -> ErrInvalidAmount; amount == 0 succeeds (no-op with
  a Transfer event, SpendAllowance returns nil at 0, :171-173); from == to -> ErrCannotTransferToSelf
  (:203-205, :255-257); insufficient balance or allowance -> error. All errors are panicked by grc20reg.checkErr.
  Transfers are exact: no fee, no partial fill, never from anyone but `owner`, no callbacks/hooks of any kind.
  Recipients can be any valid address including realm addresses.

### r/gnoland/wugnot (wugnot.gno) and r/gnoswap/gns (gns.gno)
- wugnot: `grc20.NewToken("wrapped GNOT", "wugnot", 0, 0, cur)` (decimals 0, :27); mint only in `Deposit`
  (origin call only, 1 wugnot per ugnot, min 1000 ugnot), burn only in `Withdraw` (origin call only). Realms
  cannot wrap or unwrap. `adm *grc20.PrivateLedger` is unexported and used nowhere else: no freeze, blacklist,
  pause, fee or hook. Transfer to a realm address works (plain ledger). The pool holds 3,560,378,901,470 of
  3,667,688,887,227 total wugnot (about 97 percent).
- GNS: `grc20.NewToken("Gnoswap", "GNS", 6, 0, cur)` (:37). `MintGns(cur, addr)` mints to a chosen address,
  callable only by the emission role (:63-66, `access.AssertIsEmission`); emission is additive supply to the
  emission recipients, NOT a rebase; holder balances never change without a transfer. No Burn anywhere in the
  realm (grep), no halt check in Transfer/Approve/TransferFrom (:107-117), no hooks. Two pre-mints of
  50,000,000 GNS each at deploy (setup.gno:8,13).
- Neither token realm consults r/gnoswap/halt, so token movement continues during any GnoSwap halt.

### Live state of the wugnot/GNS 0.3 percent pool (path `gno.land/r/gnoland/wugnot.wugnot:gno.land/r/gnoswap/gns.GNS:3000`)
- exists: true; token0 = gno.land/r/gnoland/wugnot.wugnot, token1 = gno.land/r/gnoswap/gns.GNS; fee 3000; tickSpacing 60.
- slot0: sqrtPriceX96 158785422172036848585505399902, tick 13905 (1.0001^13905 ~ 4.017 GNS base units per ugnot,
  so about 4.02 GNS per GNOT), feeProtocol 0, unlocked true, observationIndex 0, observationCardinality 1,
  observationCardinalityNext 1.
- liquidity 388461191645497; balances 3,560,378,901,470 ugnot-wugnot and 28,758,655,190,694 GNS base units (28.76M GNS).
- observation[0]: blockTimestamp 1790656693, tickCumulative 12764104120, initialized true; observation[1] uninitialized.
- Observe(path, {0}) = 12800882845 then 12805109965 about five minutes later (flat tick 13905).
- Halt: nothing halted. Implementations: pool/v1, router/v1. Global lock free (HasUnlocked true, GetUnlocked true
  implied by successful state; slot0.unlocked true).
- Cardinality must still be raised (permissionless) before launch; the brief's "1 today" is confirmed.

## Checked, no issue
- Argument order of grc20reg.Transfer / TransferFrom as used in markets.gno:68 and :78 is correct.
- Observe result ordering vs MeanTick(older, newer) is correct; floor rounding in MeanTick matches GnoSwap's oracleConsult.
- `uint32(slot0.ObservationCardinality()) < c.Window` with MaxWindow 43200 < 65535: no truncation.
- ExistsPoolPath never panics; Observe and GetSlot0Tick return errors on a missing pool (only GetSlot0 panics, F5).
- IncreaseObservationCardinalityNext is permissionless and capped at 65535; no admin can lower cardinality (grow() is monotone, v1/oracle.gno:183-185).
- No fee-on-transfer, no rebasing, no blacklist, no pause, no transfer hooks in wugnot, GNS or p/nt/grc20/v0.
- Token keys cannot be unregistered or re-pointed in grc20reg/v0.
- KV store writes require the current realm and a write-authorized address (p/gnoswap/store/v1/kv_store.gno:210-217); outsiders cannot poke the pool store.
- Router halt and pool halt are both read by the protocol, and each side's own entrypoints assert them.
- Interpolation and extrapolation arithmetic are Uniswap V3 equivalent (int64 timestamps, no uint32 wrap logic needed).
