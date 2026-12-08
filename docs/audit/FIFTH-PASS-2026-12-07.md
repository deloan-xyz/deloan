# Fifth pass: everything, before the onyx launch

Commit `9ed44e5`, 2026-12-07. Five reviewers worked in parallel on separate
areas, read-only, each proving what it could with a test in a scratch copy of
the repo and of the toolchain:

- the market engine math: `p/wmath`, `p/feerate`, `p/market` and every call
  site in `r/markets`;
- the markets realm: caller identity, owner, timelock, guardian, pause and
  grace, custody, views, spam;
- the oracle and the testnet stand-ins: `r/markets/oracle.gno` (rewritten on
  2026-10-26, after the fourth pass), `p/tickprice`, `testnet/*`, the season;
- the app and the build and deploy scripts: `web/`, `scripts/build_release.py`,
  `deploy_tree.py`, `pkgaddr.py`, `scripts/testnet/setup-markets.sh`;
- governance and the Founding Member NFT: `r/gov`, `r/founders` and the
  handover of the markets.

Every critical finding, and every finding below marked "re-run", was run again
independently before it was written down. The repository was not modified by
the review. The proof tests are kept outside the repository.

Why now: the contracts are about to go on the public onyx-1 testnet, where
several hundred other teams and their bots can call them, and packages cannot
be changed once deployed. Everything that touches the contracts has to be
settled before the first `addpkg`.

Baseline: `./scripts/check.sh` is green at `9ed44e5`, and
`node --test web/test/*.test.mjs` passes 7 of 7.

## Verdict in one paragraph

Custody is sound. Nothing found lets anyone act as another user, spend another
user's allowance, or move tokens except from and to the caller, and rounding
goes against the caller on every single operation. But the engine has one
critical defect: the first borrower in a market can, with about a thousand
cheap borrow and repay calls, inflate the borrow-share ratio until every later
borrower's position overflows and can never be repaid, withdrawn or
liquidated. That alone blocks any deployment. The testnet build adds three
problems of its own: governance can be captured with free faucet tokens in
about seventy minutes, free faucet collateral can borrow every GNOT that
testers lend, and the per-address faucet limit is bypassed in one call. The
app as built would not reach onyx at all, and the deploy script does not know
about onyx's package approval, so a normal run would leave most packages
parked. All of it can be fixed before the launch. Only the testnet faucets
need a design decision.

## The chain (onyx-1, v1.0.0-rc.0, checked 2026-12-07)

- Every outside package the contracts import (`p/onbloc/uint256/v0`,
  `p/nt/avl/v0`, `p/nt/grc20/v0`, `p/nt/ufmt/v0`, `r/nt/grc20reg/v0`,
  `r/gnoland/wugnot`) is byte for byte the code in
  the gno toolchain checkout, apart from the creator stamp a `gnomod.toml`
  gets on deploy. The toolchain (`chain/onyx`, `5cdbc25`) still matches.
- GnoSwap is now deployed on onyx; it was not in October. Every function
  `r/markets` calls has, on onyx and on mainnet alike, the signature the code
  expects: `ExistsPoolPath(string) bool`, `GetImplementationPackagePath() string`,
  `GetSlot0Unlocked(string) (bool, error)`, `GetSlot0(string) Slot0` with
  `ObservationCardinality() uint16`,
  `Observe(string, []uint32) ([]int64, []string, error)`,
  `GetSlot0Tick(string) (int32, error)`, and `halt/v1` `IsHaltedPool() bool`
  and `IsHaltedRouter() bool`. The mainnet build will type-check.
- The onyx wugnot/GNS pool is too thin to price a market (liquidity about
  1.8e10 against a mainnet floor near 1.6e15, one observation), so the testnet
  keeps the stand-ins.
- Onyx runs the `inert` code submission policy: a new package is stored but
  not live until the approval service enables it, and a package submitted
  while one of its imports is still parked is left pending and never retried.
  See V25.
- Storage costs 100 ugnot a byte. The minimum gas price is 1 ugnot per 1000
  gas. The testnet deployer holds 100 GNOT and has never sent a transaction.
  The name `deloan` is not registered on onyx.

## Findings

Proof: "re-run" means a test was written by the reviewer and run again
independently; "test" means the reviewer's test only; "traced" means followed
through the code without a test.

| # | Area | Severity | Finding | Proof | Earlier |
| --- | --- | --- | --- | --- | --- |
| V1 | p/market | critical | A full repayment takes the rounded-up debt out of `TotalBorrowAssets` but burns only the position's own shares, so a lone borrower repeating tiny borrows and repays inflates shares per asset without bound. After about 1,000 calls (about 300 base units, and about 12 GNOT of fees at onyx's minimum gas price) every later borrower's `Repay`, `WithdrawCollateral` and `Liquidate` abort with a multiplication overflow, for good. | re-run | new |
| V2 | testnet, r/gov | critical on a testnet with governance | Anyone can draw TDLN from the faucet. With about 30 draws an attacker passes an owner change and becomes owner and guardian of the testnet markets in about 70 minutes, if the markets were handed to governance. | re-run | G2, worse |
| V3 | r/gov | high | A side with no voting power at the snapshot is skipped, not counted. Before Seal a few faucet draws pass a weights proposal that removes the NFT side for good; after Seal with nothing locked, a few NFTs pass an owner change alone. | test | G2 in part |
| V4 | r/gov | high | The per-side majority counts only votes cast, and an NFT bought after a proposal opened can vote, so one NFT more than the honest "no" votes carries a supermajority proposal. | test | new |
| V5 | r/gov | high | Ordinary proposals reach quorum with about 1.43% of supply. | traced | G1, open |
| V6 | web | high | Token decimals, the approval spender, the token realm and the governance lock target come from the RPC answer. A hostile node gets an allowance signed to itself, and the app's own leftover allowances keep the real call succeeding, so nothing reverts. | traced | W1, W2, worse |
| V7 | p/market | medium | Bad debt is written off only when the collateral reaches exactly zero, so a liquidator who also supplies leaves dust, withdraws at par, and moves the loss onto the other suppliers. | re-run | new |
| V8 | p/market | medium | The reserve share is floored on every accrual with no remainder; calling `Accrue` often erases it while borrowers still pay the full fee. | re-run | A1, open |
| V9 | r/markets | medium | The owner's instant `Pause` blocks withdrawals while a queued change waits out the timelock, which defeats the promise that users can leave first, and `RevokeGuardian` removes the only veto. | re-run | new |
| V10 | r/markets | medium | The GnoSwap implementation is pinned when an action executes, not when it is queued. This covers `SetOracle`, `CreateMarket` and listings; under governance anyone can execute in the same block as an upgrade. | re-run | P1, worse |
| V11 | p/market | medium | A full collateral cap blocks borrowers from adding collateral to defend a loan; an idle deposit can fill the cap ahead of a fall. | re-run | new |
| V12 | testnet | medium | Faucet collateral is worth far more than the GNOT anyone can get: one TUSD draw (2,500 TUSD at 14.28 GNOT each) backs a 14,000 GNOT loan in market 4, and one TGNS draw about 1,000 GNOT in market 2. A stranger can borrow every GNOT testers lend and has no reason to repay. | test | new |
| V13 | testnet | medium | The TGNS and TUSD faucets limit by address only; a realm loops over sub-identities and mints 600,000 TGNS in one call. | test | new |
| V14 | testnet/season | medium | Every season read sorts all badge holders (quadratic). At about 1,600 holders `SeasonJSON` and `Render` exceed the query gas cap, and `verify.py` fails on its first call. | test | new |
| V15 | season, r/founders | medium | Every automatic badge can be farmed with fresh addresses (free username, faucet tokens, mutual liquidation), up to 3 Founding NFTs per address, which threatens the NFT side of mainnet governance. | traced | new |
| V16 | r/gov | medium | No voting delay: the proposer picks the snapshot moment, so votes can be gathered or borrowed and locked just before proposing. | test in part | new |
| V17 | r/gov | medium | Proposal spam: one token bundle cycles lock, propose, unlock, transfer. The test opened 8 owner proposals in one second. | test | new |
| V18 | web | medium | Liquidate wraps and approves the full debt. On GNOT-loan markets a liquidator without the full debt fails, and below health 0.95 the contract pulls the whole offer. | test | W8, worse |
| V19 | r/gov, web | medium | The JSON writers pass DEL and other non-printable characters through; `vm/qeval` re-quotes them in a form `JSON.parse` rejects, so one proposal title blanks the Governance page. The markets and season writers have the same gap, with owner-written strings only today. | test | new |
| V20 | site, web | medium | The site's CSP blocks the app: `connect-src 'self'` stops every RPC call, `style-src 'self'` drops the inline styles (the health marker sits at the red end), and unversioned modules are cached for 7 days. | traced | new |
| V21 | scripts | medium | Network, deployer and chain id are not tied together: a testnet build can be made for the mainnet deployer, and `deploy_tree.py` deploys any tree to any chain. Either slip occupies the real path for good. | test | new |
| V22 | web | medium | `DEFAULT_NETWORK` is `"preview"`: published as is, the app talks to `/rpc` on its own host and to the placeholder realm. | test | known minor, open |
| V23 | scripts | medium | `deploy_tree.py` skips any path already on chain without comparing contents, so a re-run after a partial deploy can mix old and new packages and still report success. | traced | O9, related |
| V24 | web | medium | The Liquidations page reads only the first 100 borrowers per market and ignores the cursor. | traced | new |
| V25 | scripts | blocks the deploy | `deploy_tree.py` submits every package at once and reports "ok" for parked ones; under onyx's inert policy, packages submitted while an import is parked stay pending for good. Its default fee of 10 GNOT a package, charged in full, also exceeds the 100 GNOT the deployer holds. | chain docs and params | new |
| V26 | r/markets | low | Pause then Unpause in one transaction restarts the one-hour grace, so an owner can hold off liquidations indefinitely while withdrawals stay open. | re-run | D2, worse |
| V27 | r/markets | low | One page of `Borrowers` or `LiquidatableJSON` has no cost bound when most positions carry no debt; about 38,000 dust positions break a page, and the liquidation bot then skips the market. | test | known note, open |
| V28 | p/market | low | No minimum position size, which is also what makes V1 cheap. | traced | new |
| V29 | p/market, r/markets | low | Parameter checks accept a close factor of 1 wei and MaxLTV 1 wei below LLTV. | traced | new |
| V30 | oracle | low | The liquidity floor counts the manipulator's own liquidity and never applies to liquidations; ORACLE.md presents it as a manipulation defence. | traced | new |
| V31 | oracle | low | The spike brake compares with the spot price once, inside the borrower's own transaction. ORACLE.md promises more than the accepted design gives. | test | known, accepted |
| V32 | oracle | low | `GetSlot0Unlocked` does not see GnoSwap's global lock or swap hooks, so check 4 is reentrancy protection rather than a freeze detector. | suspected | U1, docs overstate |
| V33 | testnet/pool | low | `CreatePool` and `SetTick` accept ticks beyond 887272, which makes the oracle panic; the stand-in never rehearses the implementation pin or the cardinality step. | traced | partly known |
| V34 | season ops | low | `storm.py` has no try/finally (an interrupted storm leaves every borrower liquidatable), there is no CancelStorm, "survivor" is decided from the schedule rather than the price path, the indexer read is not paged, and `setup-markets.sh` hardcodes action ids 1 to 4. | traced | O10 open, rest new |
| V35 | r/gov | low | Passed proposals can be executed in any order for 7 days, so an older rules or weights proposal can undo a newer one. | traced | new |
| V36 | r/founders | low | The owner can allowlist and claim before Seal, and the allowlist is not visible on chain. | traced | new |
| V37 | web | low | After a silent reconnect the account and network listeners are never registered, and `submit()` never re-checks the chain or the account. | traced | new |
| V38 | web | low | The native balance regex reads digits followed by `ugnot` inside another coin's denomination. | test | new |
| V39 | web | low | MAX has no slack; the UI blocks collateral removal without debt when the oracle is down and offers deposits a frozen market refuses; "1,5" becomes 15. | traced | new |
| V40 | web | low | After an RPC failure the last data stays on screen as if live. | traced | new |
| V41 | web | low | The onyx explorer link uses `onyx.gno.land`, which does not resolve; gnoweb is `https://onyx.testnets.gno.land`. The faucet link needs the same check. | checked live | new |
| V42 | oracle | low | Inverted markets round the collateral price up by at most one tick. | traced | known, accepted |
| V43 | docs | low | Further ORACLE.md mismatches: re-pin wording, check 5 wording, collateral withdrawals and the price, the Render rows. | traced | mixed |
| - | web | low | W6 (`liqNum` raw into HTML), W13 (development wallet shim on chain id `dev`), O8 (placeholder check needs a trailing slash). | traced | known, open |

## V1, the borrow-share ratio can be inflated until positions overflow

`p/market/market.gno:414-424` (and the same pattern at `:466`, `:508`,
`:514-516`). A full repayment charges the rounded-up debt and subtracts that
amount from `TotalBorrowAssets`, while burning only the position's own shares.
Each such repayment can leave `TotalBorrowAssets` almost one unit below the
fair value of the shares that remain. When `TotalBorrowAssets` is a few units,
each repetition multiplies shares per asset by up to (A+1)/A, and nothing
bounds the ratio.

The attacker only has to be a market's sole borrower, which every market is
at launch. Account W borrows, then repays down to 2 units; account Q
repeatedly borrows 1 and repays in full, paying 2 each time. 1,008 public
calls take `TotalBorrowShares` from 2^21 to 2^200 while `TotalBorrowAssets`
stays at 2. Afterwards a normal borrower's loan is accepted, and from then on
its `Repay`, `WithdrawCollateral`, `Liquidate` (even after a 90% collateral
crash) and the `IsLiquidatable` and `PositionJSON` views all abort with
"wmath: multiplication overflow". The collateral and the lent tokens are
locked for good, the debt keeps accruing, and no admin path can reset the
share totals. Shown at engine level and through the realm's public entry
points.

Fix: in `Repay`, `Liquidate` and the write-off, take only the rounded-down
value of the burned shares out of `TotalBorrowAssets`, credit the rounding
excess to suppliers, and write off any leftover assets when
`TotalBorrowShares` reaches zero. Add a minimum open debt per position (V28).
With the first change the reviewer's model keeps the ratio at 2^20 over
20,000 random operations.

## The testnet build (V2, V12, V13)

Three things make the onyx build unsafe as it stands, all because test tokens
cost nothing:

- Governance (V2): TDLN comes from a faucet, voting lasts an hour and the
  timelock ten minutes on testnet, and the guardian cannot cancel a role change
  governance queued. If `setup-markets.sh handover` runs, a stranger owns the
  markets about 70 minutes later. Build onyx with `--no-gov` until V2 to V5,
  V16 and V17 are fixed, or at least never run the handover there.
- Collateral (V12): the faucets hand out collateral worth far more than the
  GNOT that testers can get, so markets 2 and 4 can be emptied of every GNOT
  lent into them by strangers who never repay.
- The faucet limit (V13): the per-address hourly limit uses
  `cur.Previous().Address()`, which a realm varies freely with sub-identities.

Fix for the last two: accept only user callers in the faucets, cap what they
mint per period, and size each draw at about what the GNOT faucet gives in
value. The alternative is to lend a faucet stand-in for GNOT instead of
wugnot, at the cost of not exercising the real GNOT path on testnet.

## The deploy (V21, V23, V25)

On onyx a package becomes live only after the approval service enables it,
and it never retries a package whose import was still parked when it looked.
The deploy has to go one package at a time in dependency order, waiting
until each is live (`vm/qfile` answers and `vm/qinertpaths` no longer lists it)
before submitting the next, with a fee near the real cost (about 0.5 GNOT for
500M gas at the minimum price) instead of 10 GNOT. A manifest written by
`build_release.py` (network, chain id, deployer, commit, file hashes) and
checked by `deploy_tree.py` closes V21, and comparing any package already on
chain with the build closes V23.

## Fourth pass items on 2026-12-07

| Item | State |
| --- | --- |
| W9, signup connection leak | fixed (closed in `finally`) |
| G1, G2 | open, see V2 to V5 |
| W1, W2 | open, see V6 |
| W8 | open, see V18 |
| A1 | open, see V8 |
| D1 | open: withdrawals stay open during the grace |
| D2 | open, see V26 |
| P1 | open, see V10 |
| O3 | open: `sim/chain.py` reads whole responses with no size cap |
| O4 | open: `verify.py` unchanged, still unused |
| W4 | open: `/api/subscribe` has no Origin check |

## Checked and found sound

- Caller identity: every state-changing function takes the actor from
  `cur.Previous().Address()`; another realm or a sub-identity acts only as
  itself; no function takes an arbitrary `from`; `RepayFor` only lets the
  caller pay someone else's debt.
- Custody: pulls come only from the caller and payouts go only to the caller
  or the liquidator; per-market cash counters hold on every path; donations
  are ignored; coins sent with a call are refused and refunded.
- Rounding: shares minted and collateral seized round down; shares burned,
  debt and `need` round up; supply then withdraw and borrow then repay cannot
  profit. First-depositor and donation attacks fail on the virtual offsets.
- Liquidation: in 93 random cases at launch parameters, repaid never exceeded
  the offer, seized value never exceeded repaid times 1.1 plus one unit, and a
  maximal close-factor liquidation always restored health above 1.
- Fee rate and accrual: the curve is continuous at the kink, `FeeRemainder`
  makes fees independent of accrual frequency, accrual cannot overflow.
- uint256: `p/onbloc/uint256/v0` matched Python integers on 78 Div/Mod and 80
  MulDiv vectors, including the rare add-back branch, with correct overflow
  flags at 2^256.
- Timelock: no replay, expiry enforced, ETA fixed at queue time, the LLTV step
  re-checked at execution, the queue wiped on owner change.
- Oracle: `MeanTick` rounds toward minus infinity; `Observe` order and the
  window arithmetic are right; every read check fails closed; liquidations use
  the TWAP alone; supply, withdraw, repay and adding collateral never read it.
- Governance: no double voting with tokens, same-second locks and mints are
  excluded, titles are escaped in Markdown, arithmetic cannot overflow.
- App: argument order and types match every entry point, approvals are exact
  and never unlimited, amounts are BigInt end to end, every chain string goes
  through `esc()`, no chain-supplied URL becomes a link.
- Build: the onyx build rewrites every placeholder path, the admin addresses,
  both GnoSwap imports, the delays and the voting periods; the mainnet build
  refuses testnet code; `pkgaddr.py` matches the chain's derivation.

## Suggested order

Before the onyx deploy, because deployed packages cannot change:

1. V1 with V28, then V7, V8, V11 and V29 in `p/market`, each with the proof
   turned into a regression test.
2. V9, V10 and V26 in `r/markets`.
3. The testnet build: `--no-gov`, V12 and V13 in the faucets, V14, V33, and
   V34's `storm.py` guard.
4. V19 in the markets and season JSON writers.
5. The deploy tooling: V25, V21, V23, and action ids from the queue output.
6. The app: V22, V20, V41, V6, V18, V24, then V37 to V40.

Before mainnet, and before governance exists: V3 to V5, V15 to V17, V35 and
V36; V27; V30 to V32 and V43; and the open server items in the table above.

## Fix status (2026-12-07)

Operator, the same day: "yes to all fixes. leave governance. limit faucet".
The onyx build uses `--no-gov`, so the governance findings wait for mainnet.
Every contract fix below has its proof turned into a regression test:
`p/market/fifthpass_findings_test.gno`, `r/markets/zfifthpass_findings_test.gno`
(named to run after `markets_test.gno`, which expects a fresh realm), and the
tests next to each testnet package. All 13 packages pass, as do the app
tests (`node --test web/test/*.test.mjs`, 88) and the tests of the scripts,
bot, ops and sim (Python `unittest`, 119).

| # | Status | What changed |
| --- | --- | --- |
| V1 | fixed | A burn removes only the rounded-down value of the burned shares from `TotalBorrowAssets`; anything paid above it goes to suppliers. When the last debt share is burned, any debt left on the books is cleared from both totals. The invariant walk now also checks that shares per asset stay bounded and that no debt remains without shares. |
| V2 | avoided on testnet | `--no-gov`: TDLN and governance are not deployed and the markets stay with the deployer key. The TDLN faucet is limited like the others. |
| V3 to V5, V15 to V17, V35, V36 | open | Governance, left for mainnet by the operator. |
| V7 | fixed | After each liquidation, the debt above what the remaining collateral covers at the liquidation bonus is written off at once, so a dust remainder can no longer carry the loss. |
| V8 | fixed | The reserve share's remainder carries over between accruals (`ReserveRemainder`). |
| V9 | fixed | A risk or oracle change cannot execute while its market is paused, nor within one full delay after an unpause that came after it was queued. `RevokeGuardian` restarts the delay of every queued action. |
| V10 | fixed | Market creation and oracle changes pin the implementation live at queue time (shown in `AdminJSON` and the summary); `Execute` refuses if another is live. |
| V11 | fixed | Borrowers with debt may add collateral past the cap; `Borrow` refuses while total collateral is above the cap. |
| V12 | fixed for testnet | Faucet draws are 500 TGNS, 10 TUSD and 100 TDLN, about what the GNOT faucet gives in value. |
| V13 | fixed | The faucets serve user accounts only, once per address per 24 hours, and at most 100 draws per UTC day per token. |
| V14 | fixed | The season keeps a leaderboard index updated by `Award` and `Revoke`; no read sorts the holders, and `SeasonJSON` returns at most 100 entries. |
| V19 | fixed in markets and season | Both JSON writers emit printable ASCII only (`\u` escapes, surrogate pairs, U+FFFD for invalid UTF-8). The governance writer is left with governance. |
| V26 | fixed | The grace after an unpause lasts as long as the pause did, at most one hour. |
| V27 | fixed | `BorrowersJSON` replaces `Borrowers`; it and `LiquidatableJSON` visit at most 1,000 positions and check at most 200 borrowers per page. The liquidation bot pages with the cursor. |
| V28 | fixed | New market parameter `MinDebt` (at most the borrow cap), enforced on borrows and partial repayments; full repayment and liquidations are exempt. Governance proposals keep a market's value until governance is reworked. |
| V29 | fixed | Close factor at least 10%; LLTV at least 2 points above MaxLTV. |
| V30 to V32, V42, V43 | documented | `docs/ORACLE.md` now states the limits of the liquidity floor, the spike brake and check 4, the one-tick rounding, and corrects the other wording; the oracle policy comment matches. |
| V33 | fixed | The stand-in pool bounds ticks to GnoSwap's range, starts pools at cardinality 1 with GnoSwap's `IncreaseObservationCardinalityNext` (applied at the next price write), and has an owner-only `SetImplementation` to rehearse an upgrade. |
| V21 | fixed | `scripts/release_manifest.py` ties each network to one chain id, RPC and deployer; `build_release.py` refuses another deployer and writes `deloan-release.json` (network, chain id, deployer, commit, deploy order, sha256 of every file); `deploy_tree.py` refuses a tree, chain, remote or key that does not match it. |
| V23 | fixed | Packages already on chain are compared file by file (only the creator stamp in `gnomod.toml` is ignored); identical ones are skipped, a different one stops the run. |
| V25 | fixed | `deploy_tree.py` deploys one package at a time in the manifest's order, never submits a package whose imports are not live, waits until each is live (served and no longer parked), prices the fee from the chain (0.5 GNOT a package), estimates the storage deposits and refuses if the balance cannot cover them. A re-run resumes. |
| V34 | fixed | `CancelStorm` in the season (cancelled storms stay listed and marked; the app shows them). `storm.py` puts the starting price back on any error, Ctrl-C or SIGTERM, resumes or restores on a re-run, and refuses cancelled, unannounced or finished storms. `verify.py` decides survivors from the recorded price path and each market's minimum debt, pages the indexer and ignores cancelled storms. `setup-markets.sh` records the action ids its calls return, rehearses the cardinality step, and refuses the governance steps when governance is not deployed. |
| O3 and O4 | fixed | `sim/chain.py` caps answers at 8 MB and parses strictly; `verify.py` checks addresses first, awards only the automatic badges and parses the username answer strictly. |
| V6 | fixed in the app | Each network pins its markets realm and every token's key, realm, symbol and decimals; the approval spender is derived from the realm path in the browser; node answers that disagree turn the market's or the app's actions off. The governance page's lock approval now uses the pinned TDLN realm and the governance address derived in the browser, and a node naming others turns every governance action off. |
| V18 | fixed | The liquidation form defaults to what the close factor allows and the wallet can pay, and wraps and approves exactly the chosen amount. |
| V19 (app) | fixed | The app decodes the node's quoted strings in full (every escape, UTF-8), for markets, season and governance reads. |
| V20 | fixed in the repo | The app has a CSP of its own (since 2026-12-08 the app.deloan.xyz server; first a `/app/` path): it may connect to exactly the RPC nodes of its published networks; no inline styles remain; the app's files are revalidated on every load. Live once nginx is updated and the site published. |
| V22 | fixed | A published copy opens onyx and offers only deployed networks (onyx; mainnet once `deployed: true`); `?net=mainnet` says Deloan is not deployed there yet and reads nothing. The preview networks and the wallet shim exist only in development copies. |
| App open items | fixed | Market ids are pinned per network (onyx: 1 TGNS/GNOT, 2 GNOT/TGNS, 3 TUSD/GNOT, 4 GNOT/TUSD, the order `setup-markets.sh execute` creates them); a market missing from the map or lending another pair shows "Not verified" with its actions off. The governance page escapes every node value and checks the governance, founders and AdminJSON answers, showing malformed entries as unreadable. During the wait after an unpause, the lender's Withdraw is held with a reopening time (D1). |
| V24 | fixed | The Liquidations page follows the cursor (25 pages per scan, then "Scan further"). |
| V37 to V40 | fixed | Listeners after a silent reconnect and a re-check before signing; exact coin denominations; MAX with slack, collateral removal without debt while the oracle is down, the frozen-market rules, "1,5" refused; stale figures marked with actions off until a fresh read. |
| V41 | fixed | The explorer is `onyx.testnets.gno.land`; the GNOT faucet link is gno.land's faucet page. |
| W6, W13, O8 | fixed | Liquidation and season numbers escaped; the wallet shim never ships (publish.sh writes the published build flag); build_release.py matches the placeholder namespace on a word boundary. |
| W4 | fixed in the repo | `/api/subscribe` (both versions) accepts only a JSON content type and, when a browser sends Origin, only the site's own. The live service still runs the earlier copy. |
| D1 | fixed | After an unpause, `Withdraw` waits with `Liquidate` (as long as the pause lasted, at most one hour), so both sides reopen together; repaying and adding collateral stay open. A risk change waits one full delay from the reopening. The market page shows the reopening time. Test: `TestFourthPassD1WithdrawalsWaitWithLiquidations`. |

## Front end and website pass (2026-12-07, evening)

The app (web/) and the site (site/: pages, signup service, nginx config,
publish.sh) read again for correctness, security, the privacy notice,
accessibility, links and every number shown. All fixed in the repo; nothing
is live until the operator publishes.

| Finding | Status | What changed |
|---|---|---|
| F1 | fixed | The site said "0 losses across 1,920 simulated crashes of up to 50%". The 1,920 runs span four parameter sets, three windows, five caps and 75% crashes, and 184 of the 1,440 crashes of up to 50% lose something (none at the launch settings and caps). Now: "losses in simulated crashes of up to 50% at launch settings". |
| F2 | fixed | Stale site figures: "reviewed three times" is now five; "30 min" and "48 h" are the mainnet values (onyx runs a 10 minute window and delay), now marked so. The join text and the confirmation no longer promise mail "when the testnet opens". |
| F3 | decided 2026-12-08 | The site says "Open source" while the repository is private. The operator will make it public; the claim stays. License: GPL-3.0-or-later (`LICENSE`), chosen 2026-12-08. |
| F4 | fixed | A non-text topic or a malformed Content-Length made the signup handler raise: no answer (502 through nginx) and a traceback in the journal. Now ignored, or refused with 413. |
| F5 | fixed | The page's email check was looser than the service's (length limits), so some addresses passed the form and then got "Something went wrong". Same rule on both sides now; a rate-limited post (429) says so. |
| F6 | fixed | Wording rule: the signup form, its JSON, both services, the D1 schema and the database column used the banned word for the topics a reader ticks. Now "topics" everywhere; the service renames the column on its first start, rows untouched. Both nginx configs sent the dead FLoC entry in Permissions-Policy (a console error too), now gone. |
| F7 | fixed | Site pages had no caching rule and styles and scripts a 7-day one, all under unchanging names, so after a publish a browser could pair new pages with old scripts for days. Now everything but fonts and SVGs is revalidated on every load. |
| F8 | fixed | publish.sh shipped the app under whatever nginx config was live (under the old one the app cannot reach the chain and its files are kept 7 days), never restarted the signup service (so W4 would not go live), and printed HEAD's hash for a dirty tree. It now refuses until the live config equals the repo's, restarts deloan-signup when signup.py changed and checks it came back, and prints `git describe --dirty`. |
| F9 | fixed | `<main aria-live="polite">` made screen readers read the whole page again on every keystroke and every 20 second refresh. Removed; the page heading takes focus on navigation. |
| F10 | fixed | Every re-render (one every 20 seconds) dropped keyboard focus from buttons and links. An unchanged page is now left alone, and a changed one puts focus back on the same control, or the one that replaced it (Liquidate becoming Close). The username field has a label; both stylesheets honour reduced motion. |
| F11 | fixed | Oracle page: the spike brake and the liquidity floor both pause new borrowing and removing collateral from a loan (docs/ORACLE.md); the text said less. Timelock page: the guardian can also cancel a queued change, and the owner carries changes out. |
| F12 | fixed | The username check copied gno.land's reserved-prefix list, names of other projects; it now checks the format only and the registry refuses reserved names itself. |
| F13 | fixed | site/public/js/config.js described Cloudflare Pages as the live host. |

Checked and sound: every figure the app shows comes from the chain, except the
faucet buttons (500 TGNS, 10 TUSD, once per 24 hours, 100 draws a day: the
tokens' own constants) and the governance form's launch values (the launch
parameters); the privacy notice matches what the published copy and the
server do; every internal link and anchor resolves; gno.land's faucet page
lists the Onyx faucet; the security headers reach every path. Tests: app 88,
the render smoke test 16, a focus check and a signup service check (old
database migrated, bad input) in scratch.

Published 2026-12-08 at the operator's word: the nginx config installed and
reloaded, then publish.sh (site, app, signup service; the topics rename ran
on the live database). The app moved to its own host, app.deloan.xyz, with
its own CSP; the host waits for its DNS record and certificate. Until the
onyx realm is deployed the app says Deloan is not open there yet (a smoke
test run covers it, 17 in all) and opens by itself once the realm answers.
Live checks: pages 200 with the new headers; the signup endpoint answers
400 to bad input (no more dropped connection) and 403 to cross-site and
non-JSON posts.

## Reproducing

Each reviewer's proof tests and staging scripts are kept outside the
repository, one folder per area. They stage scratch copies of the packages
into a scratch GNOROOT, never into the toolchain, and run one package at a
time under a memory cap.
