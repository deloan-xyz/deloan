# Deloan: audit brief

A lending protocol for gno.land (gnoland-1): isolated markets, each lending
one GRC20 against another, priced by a GnoSwap TWAP. Phase 0 launches two
markets on the GNOT/GNS pair. Nothing is deployed on a public chain yet.

## Scope

About 1,500 lines of Gno (non-comment), plus about 1,100 lines of tests.

| Package | Lines | Role |
|---|---|---|
| `p/wmath` | 77 | 256-bit fixed point, share conversions, fee compounding |
| `p/feerate` | 52 | kinked utilization rate curve |
| `p/market` | ~490 | accounting engine of one market; pure, moves no tokens |
| `p/tickprice` | 93 | Uniswap V3 TickMath, tick to price |
| `r/markets` | ~800 | the realm: token movement, oracle, guardian + timelock, views |

Out of scope: `test/stubs` (never deployed), `sim/`, `ops/`, `bot/`, `scripts/`.
The source namespace `gno.land/{p,r}/deloan` is a placeholder that
`scripts/build_release.py` rewrites to the deployer's address; audit the
source, then diff the release build against it.

Toolchain: the gnoland-1 tree (`chain/mainnet` branch, e75fef82c, 2026-09-19).
`./scripts/check.sh` lints and tests everything against it.

## How it works

- **Engine** (`p/market`): Morpho Blue style. Suppliers hold supply shares and
  borrowers hold debt shares; fees grow the asset totals behind the
  shares (three-term Taylor compounding), and the reserve fee is paid as newly
  minted supply shares. Virtual offsets (1e6 shares, 1 asset) blunt the
  first-depositor attack. On top of that, Aave style: a borrow limit (MaxLTV)
  below the liquidation threshold (LLTV); supply, borrow and collateral caps;
  freeze and pause; close factor 50%, or 100% below health factor 0.95; debt
  left without collateral is written off against suppliers. Every method takes
  time and price as arguments and checks before it writes.
- **Tokens**: a user approves the realm on the token, then the realm pulls
  with `grc20reg.TransferFrom(0, cur, key, caller, realm, amount)` and pays out
  with `grc20reg.Transfer`. It only ever pulls from the caller.
- **Oracle** (`r/markets/oracle.gno`): price = GnoSwap pool TWAP
  (`pool.Observe`). New risk (borrow, collateral withdrawal) also requires the
  spot tick within MaxDeviation of the TWAP. Liquidation uses the TWAP alone.
  If the TWAP cannot be read, GnoSwap has halted pools or the router, or the
  pool keeps fewer observations than seconds in the window, or the pool is
  locked, every price-dependent action stops, while supply, withdraw, repay
  and adding collateral continue. New risk also needs the pool's harmonic
  mean liquidity over the window (from the seconds-per-liquidity
  accumulator) at or above MinLiquidity. Full description: docs/ORACLE.md. The deviation gate is not relied on against an atomic
  attacker (see the review notes).
- **Roles** (`r/markets/admin.gno`): the guardian acts instantly but only
  one way: freeze, pause, and cancel queued actions other than guardian and
  owner changes. Lifting a freeze or pause is owner-only (instant); after an
  unpause, liquidations and withdrawals of supplied tokens wait together as
  long as the pause lasted, at most one hour. The owner can revoke the
  guardian instantly. The owner queues every other change
  (new market, parameters, oracle pool and tolerances, fee recipient,
  guardian, owner, delay) behind a public delay of 48 h (bounded to 24 h..30
  days; actions expire 14 days after they become executable). Ownership
  transfer is two-step. No role can move user funds.
- **Per-market books**: each market counts the tokens it holds; a payout above
  its own count aborts, so markets sharing a token cannot drain each other.

## Invariants the code is meant to keep

1. Sum of position supply shares = total supply shares; the same holds for
   borrow shares and for collateral.
2. The realm's loan-token balance is at least `totalSupplyAssets -
   totalBorrowAssets`; the excess is rounding dust that only ever favours the
   protocol. Collateral balance = total collateral exactly.
3. `totalBorrowAssets <= totalSupplyAssets`.
4. A borrow or collateral withdrawal never leaves a position above MaxLTV at
   the oracle price.
5. A position within LLTV cannot be liquidated.
6. A refused action changes nothing.
7. No code path moves tokens out except to the caller (withdraw, borrow,
   collateral withdrawal) or to the liquidator (seized collateral).
8. No owner action takes effect before its delay; the guardian cannot raise
   risk.

(1) to (4) and (6) are checked after every step of a seeded random walk
(`p/market/invariant_test.gno`), which also fails if it stops reaching any
action.

## Trust assumptions and dependencies

- **GnoSwap** (`r/gnoswap/pool`, an upgradeable proxy): trusted to report
  its TWAP honestly. Its admin, a single EOA
  (`g1qvtuwyxcwezfqu3fp56pr5krgfjjyumeeecmzg`) that also sets halt levels,
  can swap the implementation instantly. The realm pins the implementation
  path (`gno.land/r/gnoswap/pool/v1` today) and refuses price after a change
  until the owner re-approves through the timelock. Since 2026-10-26 the realm
  refuses a locked pool (`GetSlot0Unlocked`); a pool hooked shut some other
  way without a halt flag still cannot be seen by the realm. The halt check reads `r/gnoswap/halt/v1` specifically; if GnoSwap moves
  to a new halt version, that check goes stale. The watcher detects halt/v2 and
  v3 and freezes (once the automatic freeze is switched on).
- **Tokens**: wugnot (grc20reg key `gno.land/r/gnoland/wugnot.wugnot`, ugnot
  1:1, declares 0 decimals) and GNS (`gno.land/r/gnoswap/gns.GNS`, 6
  decimals, emits new supply over time). The pool path is
  `gno.land/r/gnoland/wugnot.wugnot:gno.land/r/gnoswap/gns.GNS:3000`. Only tokens
  registered in `r/nt/grc20reg/v0` can be listed, and only by the owner
  through the timelock.
- **Owner and guardian**: one dedicated key at launch, holding both roles
  (initialAdmin). A lost owner key freezes configuration but not user exits.

## Known and accepted risks

- **A fast 75% crash loses about 30% of outstanding debt** at the launch
  parameters. No usable LTV avoids this on a single pool; the caps size it
  (docs/RISK-SIMULATIONS.md).
- **TWAP manipulation** on a chain without arbitrageurs costs only swap fees.
  The borrow caps are set at or below half the worst-case break-even, and
  `ops/depthwatch.py` alerts if pool depth falls below what the caps need.
- **Views** (`PositionOf`, `HealthFactor`, `IsLiquidatable`) preview fees
  up to the current block. Market totals in `Render` are as of the last
  transaction.
- **`BorrowersJSON` and `LiquidatableJSON`** page through positions with a
  bounded cost (at most 1,000 positions visited and 200 borrowers checked per
  page), so a page can come back short or empty while more follow; callers
  continue from `next` until it is empty.
- **Pool observation cardinality** on wugnot/GNS is 1 today and must be raised
  (permissionless) to at least 1860 (window + 60) at least one window before
  launch; the realm refuses to price the pool until then.

## Evidence already available

- Unit tests, a random-walk invariant test, and realm tests using stubs:
  `./scripts/check.sh`.
- A private-chain rehearsal against the real GnoSwap code mirrored from
  mainnet: timelock, oracle warm-up, deviation gate, a real price crash,
  liquidation by the reference bot, and exact reconciliation of books against
  tokens held (docs/REHEARSAL.md).
- Economic simulations on the real pool depth: 1,920 crash scenarios, a
  manipulation cost model, LP-exit and utilization cases
  (docs/RISK-SIMULATIONS.md). The pool model matches a real GnoSwap swap to
  the unit, and the Python engine port matches the Gno engine on golden values.
- An internal adversarial review before this audit: two findings above low
  (guardian could entrench itself; guardian could lift pauses) and seven
  low ones, all fixed with regression tests (docs/REVIEW-2026-09-29.md).
- An independent third pass: one medium (unpinned GnoSwap implementation),
  five low, two informational, all fixed with regression tests
  (docs/REVIEW-2026-09-29.md, "Third pass").
- Release builds are reproducible from the audited commit:
  `scripts/build_release.py --commit <sha>` refuses a dirty tree, a different
  HEAD or non-launch timelock constants, and prints sha256 per file.
