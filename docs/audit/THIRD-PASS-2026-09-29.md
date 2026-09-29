# Deloan: third-pass audit (independent)

Commit 009d9fa, a separate clone, 2026-09-29. Toolchain: the gnoland-1
tree. Chain reads (read-only
queries only, no transactions) against a gnoland-1 node at about height 417766.

Baseline: `./scripts/check.sh` is green on 009d9fa. Every finding below has a test in
this clone that fails on 009d9fa; nothing was changed in the main checkout.

- Engine tests: `p/market/zthirdpass_test.gno`
- Realm tests: `r/markets/zthirdpass_test.gno` (two helpers added to the test-only
  pool stub, `test/stubs/gnoswap_pool/pool.gno`: `StubRemove`, `StubSetImpl`
  plus `GetImplementationPackagePath`, the latter mirroring the real proxy's getter)
- Runner for one package with everything staged: `ONLY=r/markets VERBOSE=1
  bash scripts/audit-check.sh` (a copy of check.sh with a package filter)
- Logs: `.check-baseline.log`, `.check-third.log` (engine), `.check-third-realm.log`
- Dependency sources and notes pulled from the chain: `.deps/` (`.deps/NOTES.md`)

## Verdict in one paragraph

No path was found that loses or locks user funds, creates value, liquidates a healthy
position, moves tokens anywhere but to the caller or the liquidator, or bypasses the
timelock. The engine and the realm hold their eight invariants under everything tried,
including the random walk extended with the new scenarios. What the two internal
reviewers missed is at the edges: the oracle trusts a GnoSwap implementation that one
key can replace instantly and pins nothing (medium); two of their own fixes are one
case short (E3 in the close-factor band, R5 for market ids); a role leaks across an
ownership transfer; `read()` can panic where it promises not to; and the release
build has no clean-tree check. Two dependency behaviours that the code cannot see
(a pool freeze that is not a halt; a one-second off-by-one in the cardinality floor)
are listed as unconfirmed because they cannot be reproduced without GnoSwap's own
code running in the test VM.

## Findings

### 1. Medium: the oracle prices from a hot-swappable implementation and pins nothing

**Affected:** `r/markets/oracle.gno:116-142` (`read`), `:67-85` (`newOracleConfig`);
`r/markets/admin.gno:330-336` (SetOracle execution).

**Facts (from the live chain, `.deps/NOTES.md` F2):** `gno.land/r/gnoswap/pool` is a
proxy; every call the protocol makes (`ExistsPoolPath`, `GetSlot0`, `Observe`,
`GetSlot0Tick`) is forwarded to the registered implementation, today
`gno.land/r/gnoswap/pool/v1`. `UpgradeImpl` switches the implementation at once when
called by the GnoSwap admin or governance (`access.AssertIsAdminOrGovernance`,
upgrade.gno:58-74). The admin is a single EOA (`g1qvtuwyxcwezfqu3fp56pr5krgfjjyumeeecmzg`,
rbac/consts.gno:8), the same key that sets halt levels. There is no delay or
announcement period in the pool realm. The new implementation receives the same
mutable store and may redefine `Observe`, `GetSlot0` and the observation ring; the
proxy pins only Go signatures.

**Scenario:** the GnoSwap admin key is compromised (or GnoSwap ships a version whose
`Observe` semantics differ). A new implementation is registered and switched in one
transaction. From the next block Deloan prices every market from it. With a chosen
tick cumulative, collateral is overvalued and the markets can be borrowed out up to
the borrow caps; the deviation gate does not help because spot and TWAP come from the
same implementation. The brief lists "a GnoSwap upgrade could change Observe
semantics" as a trust assumption; what it does not say is that this is one key, with
zero delay, that also controls the halt module the protocol checks.

**Test:** `TestThirdPassOracleFailsClosedOnPoolUpgrade` (realm). Creates a market,
borrows, changes the stub's implementation path, and expects the oracle to report
unavailable until the owner re-approves. Output on 009d9fa:

    === RUN   TestThirdPassOracleFailsClosedOnPoolUpgrade
    after the pool implementation changed, HealthFactor = 7000000000000000000; want "" (unavailable until the owner re-approves the pool)
    expected abort containing "oracle unavailable"
    --- FAIL: TestThirdPassOracleFailsClosedOnPoolUpgrade (0.04s)

**Fix:** record `pool.GetImplementationPackagePath()` in `OracleConfig` when a market is
created and whenever `SetOracle` executes; in `read()`, if the live path differs,
return `Quote{Err: errPoolUpgraded}`. Supply, withdraw, repay and adding collateral
keep working (they never read the oracle); borrows, collateral withdrawals and
liquidations stop until the owner queues `SetOracle` for the same pool, which passes
through the 48 h timelock and gives users time to leave if the new implementation is
not wanted. This turns an instant third-party change into a fail-closed event at the
cost of one string comparison per read. Also add the implementation path and the
admin key facts to the brief's trust section.

### 2. Low: `read()` panics on a missing pool, contradicting its contract

**Affected:** `r/markets/oracle.gno:114-122` (`read`, the `GetSlot0` call before any
error-returning call); `r/markets/views.gno:31-49` (`HealthFactor`, `IsLiquidatable`),
`:82-106` (`renderHome`).

**Facts:** the real proxy's `GetSlot0` panics for an unknown path
(`[GNOSWAP-POOL-005] requested data not found`, v1/manager.gno:220-226; confirmed live
with a bogus path). `Observe` and `GetSlot0Tick` return errors. Pools cannot be deleted
in v1, so today only an implementation change that renames or drops pool records
triggers it, which is the situation in finding 1.

**Scenario:** the path stops resolving. `HealthFactor` and `IsLiquidatable` abort
instead of answering "" and false, so a bot reads every borrower as an error; the
realm's home page cannot render because it calls `oracleStatus` for each market;
`Borrow` fails with a raw pool error instead of "oracle unavailable".

**Test:** `TestThirdPassOraclePoolGoneIsUnavailableNotPanic` (realm):

    === RUN   TestThirdPassOraclePoolGoneIsUnavailableNotPanic
    HealthFactor aborted with pool not found; want "" (oracle unavailable)
    IsLiquidatable aborted with pool not found; want false
    Render("") aborted with pool not found; want the home page with oracle unavailable
    abort "pool not found" does not contain "oracle unavailable"
    --- FAIL: TestThirdPassOraclePoolGoneIsUnavailableNotPanic (0.03s)

**Fix:** in `read()`, check `pool.ExistsPoolPath` first (or call `Observe` /
`GetSlot0Tick`, which return errors, before `GetSlot0`), and return
`Quote{Err: errPoolMissing}`.

### 3. Low: an ownership transfer leaves the guardian role with the old key

**Affected:** `r/markets/admin.gno:352-359` (`AcceptOwnership`); the launch shape in
`docs/AUDIT-BRIEF.md` ("one dedicated key at launch, holding both roles").

**Scenario:** the launch key holds owner and guardian. Ownership is handed to a new
key (queued, 48 h, accepted). The old key is no longer owner but is still guardian: it
can `Pause`, `PauseAll`, `Freeze` and `Cancel` every non-role action until the new
owner notices and calls `RevokeGuardian`. If the transfer happened because the old key
was suspected compromised, the attacker keeps the power to lock withdrawals.

**Test:** `TestThirdPassOwnershipTransferCarriesGuardian` (realm):

    === RUN   TestThirdPassOwnershipTransferCarriesGuardian
    expected abort containing "not the guardian"
    --- FAIL: TestThirdPassOwnershipTransferCarriesGuardian (0.01s)

**Fix:** in `AcceptOwnership`, if `guardian == owner` (the old owner) set
`guardian = pendingOwner` before reassigning `owner`, and emit `GuardianRevoked`.
Document that a separate guardian is unaffected.

### 4. Low: review fix E3 is one case short (coarse collateral, close-factor band)

**Affected:** `p/market/market.gno:446-464` (`indivisible` requires `full`),
`:483-485` (ErrZeroShares).

**Facts:** E3 made a fully liquidatable position (HF below 0.95) sellable one whole
unit at a time. In the close-factor band (0.95 <= HF < 1) the repayable amount is 50%
of the debt; if that buys less than one unit of collateral, `seized` rounds to zero,
`indivisible` is false because `full` is false, and every offer is refused.
`IsLiquidatable` says true. Nobody can act until the position degrades below 0.95.

**Scenario:** two units of collateral worth 2000, debt 1200 (MaxLTV), price falls to
830 per unit: HF = 1660 x 0.7 / 1200 = 0.968. Close factor allows 600, which buys
600 x 1.08 / 830 = 0.78 units, so 0. Only positions with at most a few base units of
collateral are affected; with 6-decimal tokens this is dust, so it is a stall, not a
loss, but it is exactly the class E3 set out to remove.

**Test:** `TestThirdPassCoarseCollateralStallsInCloseFactorBand` (engine):

    === RUN   TestThirdPassCoarseCollateralStallsInCloseFactorBand
    Liquidate(600) refused on an unhealthy position (HF 968333333333333333) with 2 units of collateral
    Liquidate(1200) refused on an unhealthy position (HF 968333333333333333) with 2 units of collateral
    Liquidate(1000000) refused on an unhealthy position (HF 968333333333333333) with 2 units of collateral
    --- FAIL: TestThirdPassCoarseCollateralStallsInCloseFactorBand (0.05s)

**Fix:** drop the `full` condition from `indivisible` (`seized.IsZero() &&
!p.Collateral.IsZero()`), so one unit is sold and the liquidator is charged its value
net of the bonus, capped at the offer and at the debt (the existing E4 branch). The
close factor is then exceeded by less than one collateral unit, which is the smallest
possible step. Add the case to `review_findings_test.gno`.

### 5. Low: review fix R5 is one case short (Render aborts on a bad or unknown id)

**Affected:** `r/markets/views.gno:67-80` (`Render`), `:288-294` (`mustParseID`),
`:53-59` (`mustGet` via `renderMarket`, `renderPosition`).

**Scenario:** R5 validates the address in `:position/<id>/<addr>` but neither branch
validates the id. `Render("market/x")`, `Render("market/999999")` and
`Render("position/999999/<valid address>")` abort instead of returning Not found, so a
stale or crafted link breaks the page, and any explorer that renders the realm on a
bad id shows an error instead of the fallback.

**Test:** `TestThirdPassRenderUnknownMarketIsNotFound` (realm):

    === RUN   TestThirdPassRenderUnknownMarketIsNotFound
    Render("market/x") panicked with markets: bad market id; want a Not found page
    Render("market/999999") panicked with markets: unknown market 999999; want a Not found page
    Render("position/999999/g1w3cz6cn0wfex7am9wf047h6lta047h6llyne4f") panicked with markets: unknown market 999999; want a Not found page
    --- FAIL: TestThirdPassRenderUnknownMarketIsNotFound (0.00s)

**Fix:** a `parseID` that returns ok, and `marketsByID.Get(key(id)) != nil` in the
`Render` switch before dispatching; fall through to Not found otherwise.

### 6. Low (process): the release build reads the working tree with no clean-tree or commit check

**Affected:** `scripts/build_release.py:14-17` (FORBIDDEN list), `:35-38` (source is the
script's parent directory, nothing pins a commit).

**Facts:** the build is byte-identical to the audited source apart from the two
intended rewrites (namespace and `initialAdmin`); no `_test.gno` file and nothing under
`test/stubs` ships; the forbidden scan refuses a tree carrying the rehearsal's
`REHEARSAL ONLY` marker. Reproduction in the clone:

    A=g1qpzry9x8gf2tvdw0s3jn54khce6mua7lqpzry9
    python3 scripts/build_release.py --deployer $A --out .release     # built; diff vs source empty after undoing the rewrites
    sed -i -E 's|^(\tLaunchDelay int64 = ).*|\160 // REHEARSAL ONLY|' r/markets/admin.gno
    python3 scripts/build_release.py --deployer $A --out .release2    # refusing to build: ... admin.gno: REHEARSAL
    git checkout r/markets/admin.gno
    sed -i -E 's|^(\tLaunchDelay int64 = ).*|\160|' r/markets/admin.gno
    python3 scripts/build_release.py --deployer $A --out .release2    # built 5 packages ... with LaunchDelay int64 = 60

**Scenario:** a rehearsal edit made by hand, a half-finished change, or any local
modification without the marker is deployed as the release. Nothing in the pipeline
ties the deployed bytes to 009d9fa or to the commit the auditors sign off.

**Fix:** require `--commit <sha>`; refuse unless `git status --porcelain` is empty and
`git rev-parse HEAD` equals it; assert `LaunchDelay == 48 * 3600`, `MinDelay == 24 *
3600` and `MaxDelay == 30 * 24 * 3600` by parsing `admin.gno`; print the sha256 of every
output file so the deployed packages can be compared against the audited tree. Also
drop the comment in `config.gno:4-5` that mentions the test address helper; it ships.

### 7. Informational: a supplier whose shares are worth less than one unit can never exit

**Affected:** `p/market/market.gno:300-307` (`Withdraw`: `all` is 0, `a` becomes 0,
ErrZeroAssets), `:204-208` (`prune` never runs).

Reachable after a bad-debt event that consumes nearly all supply followed by a large
deposit that dilutes the survivors (the "shares after wipe-outs" property the review
accepted). The position is worthless, so nothing is lost, but it can neither be closed
nor pruned, and `PositionCount` and `Borrowers` iteration carry it forever.

**Test:** `TestThirdPassDustSupplierCannotExit` (engine):

    === RUN   TestThirdPassDustSupplierCannotExit
    a worthless position cannot be closed: Withdraw refuses and the position stays in the tree (1 positions)
    --- FAIL: TestThirdPassDustSupplierCannotExit (0.00s)

**Fix:** when `all` is zero, burn the shares, return 0 and prune (an explicit
"close worthless position" path), or let `Withdraw` of the full balance succeed with
`a == 0` for that case only.

### 8. Informational: `views.u64` guards uint64 but returns int64

**Affected:** `r/markets/views.gno:281-286`, used by `PositionOf` (`:24-27`).

A value in [2^63, 2^64) passes `IsUint64` and is cast to a negative int64. Not
reachable with the launch caps; the panic message claims an int64 check that is not
made.

**Test:** `TestThirdPassViewGuardIsInt64` (realm):

    === RUN   TestThirdPassViewGuardIsInt64
    PositionOf returned supplied = -9223372036854775802 (negative) instead of aborting
    --- FAIL: TestThirdPassViewGuardIsInt64 (0.01s)

**Fix:** use `market.toInt64`'s check (`IsUint64 && Uint64() <= 1<<63-1`).

## Unconfirmed (reasoning only; no test possible without GnoSwap's code in the VM)

### U1. Medium: a pool can stop trading while both halt flags are false and Observe keeps answering

`.deps/NOTES.md` F3. Three mechanisms inside pool/v1 freeze swaps without touching
`halt/v1`: the global reentrancy lock (one store key for all pools, checked by Swap,
Mint, Burn and even `UpgradeImpl`, with no admin unlock; the lock.gno comment
documents that a panic across the realm boundary can skip the deferred unlock); a
`SwapEndHook` that the staker role may install, whose error aborts every swap; and
per-operation halts that stop LP changes. In all of them `Observe` still returns the
last tick extrapolated forward, spot equals TWAP, the deviation gate is silent, and
the protocol keeps borrowing and liquidating at a price nobody can trade at. The
guardian pause is the only backstop. Suggested: add a swap-liveness probe to
`ops/depthwatch.py` (a read of `GetSlot0Unlocked` plus "no observation written for N
windows while the chain has blocks") and a runbook line "pause on a stuck pool"; the
realm itself cannot see this state.

### U2. Low: the cardinality floor is off by one at one-second blocks

`.deps/NOTES.md` F4. Observations are written at most once per block timestamp, on a
tick-changing swap or any in-range mint or burn. With cardinality exactly `Window` and
one observation per second for `Window` seconds, the ring spans `Window - 1` seconds,
`Observe(Window)` returns `errObservationTooOld`, and liquidations stall (fail-closed,
no wrong price). gnoland-1 blocks are 3 to 5 s, so it is not reachable today, but the
review's "impossible" claim depends on block time. Change `oracle.gno:121` to
`<= c.Window` (or require `Window + 60`) and the dependency disappears.

### U3. Informational: the pool implementation could change `GetSlot0`'s return type

If a future implementation changes `Slot0` or its `ObservationCardinality` method, the
realm's call site stops compiling against the proxy only at the proxy's next redeploy,
which does not happen; behaviour changes silently instead. Finding 1's pin covers it.

## The internal review's fixes, checked

| # | Fix | Verdict |
|---|---|---|
| R1 | Guardian cannot cancel guardian or owner changes; `RevokeGuardian` instant | Correct. The guardian can still cancel every other kind, including a risk-lowering `SetParams`; the owner's remedy (revoke first) works. Finding 3 is the remaining role gap. |
| R2 | `Unpause` and `Unfreeze` owner-only | Correct and complete. |
| E1 | `InterestRemainder` at WAD precision | Correct: interest is frequency-independent to one unit; the remainder survives rate changes and `Accrue` still stamps `LastUpdate` before the zero-borrow return. |
| E2 | Bonus capped at 50%, `1 + bonus` in 256 bits | Correct. `Validate` also enforces `LLTV x (1 + bonus) < 1`. |
| E3 | Indivisible unit sold in a full liquidation | Correct for the case it names; finding 4 is the same defect in the close-factor band. |
| E4 | Repaid never exceeds the offer | Correct in both branches (shares are recomputed from the offer and the seize scaled to it). |
| R3 | `IsLiquidatable` false while paused | Correct. |
| R4 | `MaxDelay` 30 days | Correct; ETA plus grace cannot overflow. |
| R5 | Address validated in Render | Correct for the address; finding 5 is the id. |
| Cardinality floor | `cardinality >= Window` | Load-bearing and correct in spirit: the live pool at cardinality 1 extrapolates a "TWAP" equal to spot (`.deps/NOTES.md` F6), so this check is the only thing that makes the window real. U2 is the one-second edge. |
| Oracle migration | `QueueSetOracle` with a new pool | Correct; same-pair check holds; finding 1 asks it to also re-pin the implementation. |
| Frozen top-up | Borrowers may add collateral while frozen | Correct. |
| Borrowers cursor | O(log n + page) | Correct; `limit <= 0` returns one entry, harmless. |
| Per-market cash | `LoanCash`, `CollateralCash` | Correct: cash is always at least the engine's available liquidity (rounding dust favours the protocol), and collateral cash equals total collateral exactly. Verified by the invariant walk and by reasoning over every path. |

## Checked, no finding

- **Token movement:** `grc20reg.Transfer` and `TransferFrom` (mainnet tree,
  r/nt/grc20reg/v0/grc20reg.gno:119-144) panic on any ledger error, so `Supply` cannot
  credit shares without receiving tokens even though the engine is updated before the
  pull; the spender is the calling realm and `from` must have approved it; argument
  order in `markets.gno:68,78` is correct; keys are immutable once registered (no
  unregister, no re-point); amounts are exact, no fees, no hooks, realm recipients
  fine; wugnot and GNS have no admin freeze, and GNS emission mints rather than
  rebases. No reentrancy surface.
- **Invariant 7:** the only `push` targets are the caller (Withdraw,
  WithdrawCollateral, Borrow) and the liquidator (Liquidate). No role can move funds;
  there is no sweep, which also means tokens sent straight to the realm are stranded
  (design).
- **Engine rounding:** shares minted round down, burned round up, debt rounds up,
  seize rounds down, `zeroFloorSub` only ever leaves dust with the protocol; the
  invariant walk keeps cash >= available liquidity and dust bounded per step.
- **Solvency:** `TotalBorrowAssets <= TotalSupplyAssets` on every path (interest adds
  to both, bad debt subtracts from both with `bad <= TotalBorrowAssets`, Borrow checks
  the new total, Withdraw checks available first).
- **Health boundaries:** `withinLimit` and `healthFactor` agree at HF 1 (not
  liquidatable) and 0.95 (close factor); exhaustion is impossible in the close-factor
  band; the E4 scaling never over-charges.
- **Bad debt with collateral worth more than the debt:** when collateral value is
  between the debt and debt x (1 + bonus), a full liquidation seizes everything, the
  liquidator pays value / (1 + bonus), and the shortfall is written off. This is the
  Morpho Blue rule (bonus takes priority over suppliers) and is inside the accepted
  "no usable LTV avoids losses" tail; noted for the parameter discussion, not a bug.
- **Aliasing:** every stored `*u256.Uint` is replaced by a fresh value or cloned before
  it is kept; `Position()` and the iterators return clones; `accruedBorrow` returns the
  stored total but only to non-mutating callers.
- **Overflow:** caps are int64, `positive` and `toInt64` bound the int64 boundary, the
  Taylor terms stay far inside 256 bits, `Price` cannot overflow inside the tick
  range, `MeanTick` floors negatives like Uniswap's consult; `collateralValue`
  overflows only at prices above about 10^57 times realistic, unreachable.
- **Timelock:** ETA is fixed at queue time, grace is 14 days, `SetDelay` is bounded
  and never shortens notice below 24 h, expired actions cannot execute, a panic inside
  `Execute` reverts the dequeue, parameters are validated at queue and at execution,
  `New` re-validates. Ownership is two-step; the pending owner cannot be cleared
  before a second queued transfer executes (48 h), which is a window, not a hole.
- **Freeze and pause:** frozen stops Supply, Borrow and new collateral while exits,
  repay, borrower top-ups and liquidations run; paused stops withdrawals and
  liquidations while repay and collateral top-ups run; interest keeps accruing in
  both; the guardian can only move toward safer.
- **Oracle direction and rounding:** token1 collateral negates the mean tick; the
  1-tick overvaluation is documented; `Observe({W, 0})` returns cumulatives in
  argument order, matching `MeanTick(cums[0], cums[1], W)` (confirmed against the
  live proxy and GnoSwap's own `OracleConsult`); a zero price is refused; the
  deviation gate uses raw ticks; liquidation uses TWAP only.
- **Halt module:** `IsHaltedPool` and `IsHaltedRouter` exist with those names on
  `r/gnoswap/halt/v1`; SAFE_MODE, EMERGENCY and COMPLETE all halt pool and router;
  nothing is halted today. U1 covers what the module cannot show.
- **Gno specifics:** exported functions take `cur realm` and read the caller with
  `cur.Previous().Address()`; MsgRun resolves to the signer; `cross(cur)` in a defer
  is rejected by the preprocessor (tests must wrap it); `p/` packages are immutable so
  an engine fix means a new realm, which is why every exit path is role-free;
  `entry.Oracle` is mutated through the stored pointer; per-market cash and the avl
  trees persist.
- **Gas:** every user and bot path is O(log n); `Borrowers` pages; `renderHome`
  reads the oracle once per market, acceptable at Phase 0.
- **Python engine port:** `sim/engine.py` matches `market.gno` operation by operation
  (accrual with remainder, fee shares priced before the fee, ToShares/ToAssets
  rounding, close factor at HF 0.95, exhausted and indivisible branches, E4 scaling,
  bad-debt write-off, `zeroFloorSub`); `sim/test_engine.py` passes its four golden
  cases. The port omits Withdraw and WithdrawCollateral, which the crash scenarios do
  not use. Findings 4 and 7 apply to the port too.
- **Release build:** identical to source apart from the two intended rewrites;
  gnomod module lines and the two Markdown links are rewritten; no test or stub file
  ships; `deploy_tree.py` never uploads `_test.gno` or filetests.
- **Docs:** the brief and README write the tokens as `r/gnoland/wugnot` and
  `r/gnoswap/gns` and the pool as `wugnot:gns:3000`; the on-chain grc20reg keys are
  `gno.land/r/gnoland/wugnot.wugnot` and `gno.land/r/gnoswap/gns.GNS`, and the pool
  path is `gno.land/r/gnoland/wugnot.wugnot:gno.land/r/gnoswap/gns.GNS:3000`. The code
  (`views.gno:201`) and the rehearsal scripts (`scripts/rehearsal/lib.sh:5-6`) already
  use the real keys; the brief's launch commands should too, or the first
  `QueueCreateMarket` panics with "unknown token".

## Live facts worth carrying into the launch checklist

- Pool `gno.land/r/gnoland/wugnot.wugnot:gno.land/r/gnoswap/gns.GNS:3000`: tick
  13905, liquidity 388461191645497, cardinality 1 and cardinalityNext 1, one
  observation (ts 1790656693). Raising cardinality is permissionless, EOA-callable,
  max 65535, caller pays storage; cardinality jumps to the new value on the first
  write after the increase, and the realm's check passes from that block.
- GnoSwap admin EOA `g1qvtuwyxcwezfqu3fp56pr5krgfjjyumeeecmzg` can upgrade the pool
  implementation and set halt levels with no delay (finding 1).
