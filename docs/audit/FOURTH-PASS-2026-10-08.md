# Fourth pass: the ops scripts, the web code, and the contract delta

Commit `ff3bda8`, 2026-10-08. Four reviewers worked in parallel on separate
areas, read-only, each reporting only what it could demonstrate. Findings were
then re-verified independently before they were written down here.

This pass exists because the three earlier passes covered the contracts and
nothing else. The ops scripts, the landing site and the app were all built
after the third pass and had never been reviewed. The contracts were
re-examined only for what changed since.

Scope and method:

- Ops: every script in `ops/`, `scripts/`, `site/deploy/` and `bot/`, read and
  reasoned about, never executed.
- Web: `site/public`, `site/server`, `site/functions` and `web/`, with five
  harmless requests against the live site.
- Contracts: the diff from the post-third-pass tree to HEAD, plus a fresh
  adversarial pass on the money paths. Every contract finding has a failing
  test written in a scratch copy and run there. The repository was not
  modified.

Baseline: `./scripts/check.sh` is green at `ff3bda8`, and every pre-existing
test still passes with the new tests added.

A note on provenance: the third pass recorded commit `009d9fa`, which no longer
exists. The rename to Deloan rewrote history. The last tree still holding
`p/irm` is `3c65505`, and the contract delta audited here is `3c65505..HEAD`.

## Verdict in one paragraph

Nothing found lets anyone take user funds, act as another user, or read a
secret. The site and the signup endpoint are in good shape. What the pass did
find is one governance defect that lets a very small holding capture the
markets realm, one that lets a very small holding redirect every market's
reserve, and a protocol revenue leak that anyone can trigger for the cost of
gas. The two governance findings are the most serious thing in this document
and both are pre-launch, so they cost nothing to fix now.

## Findings

| # | Area | Severity | Finding | State |
|---|---|---|---|---|
| G2 | r/gov | high | While the founders allowlist is unsealed the NFT side counts for nothing, so about 1.1% of the token supply passes supermajority proposals, including `owner` and `revoke-guardian`. Governance can then be handed the markets. | open |
| G1 | r/gov | high | The quorum is a fraction of a weighted scale in which an absent side contributes nothing, so about 1.4% of the token supply carries an ordinary proposal, including `fee` and `oracle`. | open |
| W1 | web/ | high | The app takes token decimals from the chain response, so a hostile node makes the screen read what the user typed while the signed transaction carries a different amount. | open, app not deployed |
| W2 | web/ | high | The approval target also comes from the chain response, so a hostile node can have an allowance signed to an address of its choosing. | open, app not deployed |
| A1 | p/market | medium | The reserve split floors with no remainder, so calling the permissionless `Accrue` often enough erases the protocol's reserve while the borrower still pays the full fee. | open |
| D1 | r/markets | medium | The hour of liquidation grace after an unpause freezes liquidations but leaves supplier withdrawals open, so an unpause during a fall becomes a run. | open |
| O3 | ops | high | The watcher's RPC reader has no cap on response size or on the number of per-tick queries, and a false parse drives a wrong "pause the markets" alert. | open |
| O4 | ops | high | `verify.py` interpolates unvalidated indexer strings into chain expressions and into `Award` arguments signed by the owner key. | open, script unused so far |
| W4 | site | medium | `/api/subscribe` accepts cross-site posts, so any page can subscribe its visitors and overwrite an existing subscriber's record. | open |
| W8 | web/ | medium | Liquidation approves and wraps the full debt when the contract takes at most half, so a liquidator moves roughly twice the GNOT needed. | open |
| P1 | r/markets | low | A queued `SetOracle` re-pins the pool implementation at execution, so an action already in flight blesses an implementation that got none of the 48 hours of notice. | open |
| D2 | r/markets | low | A revoked guardian still buys an extra hour of frozen liquidations, because lifting the pause always restarts the grace. | open |
| W9 | site | low | The signup service leaks a database connection per request and will eventually hit its memory cap. | open |

Smaller items are listed under "Minor" at the end.

## G2, a small holding passes supermajority proposals while the allowlist is unsealed

`r/gov/gov.gno:252-273`: until `founders.IsSealed()` the NFT side is given zero
supply and zero weight, so "the token side decides alone". `Passed` at
`:508-525` is written so that a side with no power cannot block, which means
the NFT guard is skipped entirely rather than failing. `TokenFloorBps` floors
only the denominator, at 10% of supply, so a lone locker needs
`quorum x floor`, about 1.0% of supply, and an unopposed yes clears the
supermajority test trivially.

Demonstrated: with a supply of 1,000,000 tokens, locking 11,000 as the only
locker passes a supermajority proposal. Those kinds are `guardian`,
`revoke-guardian`, `owner`, `weights` and `rules`. So that holding can remove
the guardian, which is the only instant brake, and then take the owner role
through the ordinary 48 hour timelock. `markets.AcceptMarketsOwnership` checks
only that the guardian and owner differ, not that the founders are sealed, so
the handover is legitimate while the NFT side is worth nothing.

The owner role cannot move user funds directly, but it can repoint a market's
oracle onto any existing pool pairing the same two tokens, and pool creation
is permissionless. That is a drain path bounded by the borrow caps. The
governance capture is confirmed; the end to end drain was reasoned, not built.

Fix: require `founders.IsSealed()` in `AcceptMarketsOwnership`; make a side
with no power fail the supermajority test rather than skip it; measure quorum
against the power that exists rather than against a scale an absent side does
not fill; and consider making `oracle` a supermajority kind.

Test: `TestAuditG2_UnsealedFoundersLetTheTokenSidePassSuperProposals`.

## G1, the real quorum is about 1.4% of supply, and it carries fee and oracle

`Tally` weights the token side at 70% of the scale and lets an absent NFT side
contribute nothing to turnout, so an unopposed, unattended proposal needs the
token side to reach only `10/70` of `TokLocked`, and `TokLocked` is floored at
10% of supply. The product is about 1.43% of the whole supply, locked alone.
The comment on `TokenFloorBps` is true as far as it goes, but the residual bar
is not the documented 10%.

Demonstrated end to end through both timelocks: with a supply of 6,000, a
holder locking 90 and voting yes carried `ProposeFeeRecipient`, and after the
voting period and the markets delay, market 1's reserve recipient was that
holder. The vote still passed with the NFT side weighted in and silent.

`ProposeOracle` and `ProposeFeeRecipient` are both ordinary kinds, so on 1.4%
of supply and with nobody paying attention an actor can redirect every
market's reserve to itself, repoint an oracle, move risk parameters anywhere
inside the hard limits, freeze markets, list markets, and cancel the owner's
own queued changes. The guardian can cancel these two kinds, which is the only
backstop and needs an alert guardian inside 48 hours.

Fix: as G2, plus raising `TokenFloorBps` so the product means something, and
making `oracle` and `fee` supermajority kinds.

Test: `TestAuditG1_OnePercentOfSupplyPassesAnOrdinaryProposal`.

## A1, the reserve can be erased by calling Accrue often

The earlier fix for lost fees carries `FeeRemainder` at WAD precision, and that
holds. The reserve is then recomputed from each interval's already floored
integer fee and floored again, with no remainder of its own
(`p/market/market.gno:238-242`). At a 10% reserve factor, any interval whose
integer fee is 1 to 9 yields a reserve of zero, and the whole reserve for that
interval goes to the suppliers. The borrower still pays the full fee. Mirrored
in `SupplyBalanceAt`, so previews stay consistent with accrual.

Measured on the market from the earlier review, 200,000,000 supplied and
100,000,000 borrowed at a 10% reserve factor:

- accrued once after an hour: the borrower pays 513, the recipient gets 50
- accrued every 5 seconds for that hour: the borrower pays 513, the recipient
  gets 0
- accrued every 5 seconds for a day: 12,329 charged, 0 collected

`Accrue` is permissionless by design, so anyone can do this for gas alone, and
a large supplier has a motive: suppressing the reserve raises their own yield
by about a ninth at launch parameters. The threshold is any market with roughly
under 6,300 GNS borrowed at the launch curve, which every market is in its
first days. Above it the loss shrinks to the per-interval floor rather than
disappearing.

No user funds and no solvency effect. Protocol revenue only.

Fix: carry the reserve's dropped fraction the way the fee's is carried, either
by splitting at WAD precision with a second remainder or by accumulating what
is owed until it reaches one unit, and mirror it in `SupplyBalanceAt`. Add a
walk assertion that the supplier gain plus the reserve equals the fee charged
within bounded dust, independent of how often accrual happens.

Tests: `TestAuditA1_ReserveErasedByFrequentAccrue`,
`TestAuditA1b_SmallMarketNeverBooksAReserve`.

## D1, the liquidation grace protects borrowers at the suppliers' expense

`Unpause` sets `LiquidationsFrom` an hour ahead (`r/markets/admin.gno:236-247`)
and `Liquidate` refuses until then, but `Withdraw` has no such check
(`markets.gno:103-111`).

Demonstrated: a lender supplies 1,000,000 and a borrower takes 600 against
1000 of collateral. The guardian pauses as the price falls, the collateral
drops about 17%, and the owner unpauses. For the next hour the position cannot
be liquidated by anyone, and `IsLiquidatable` reports it as safe, while the
lender withdrew 400,000 of the 1,000,000.

So the grace is an hour in which the book can only get worse: the debt keeps
accruing, the position cannot be deleveraged, and the suppliers watching the
chain leave first with the liquidity. It inverts the intent, and it does so at
exactly the moment a run is most likely.

Fix: reopen both sides together, or scope the grace to positions that went
underwater during the pause, or drop it and hold the pause instead.

Test: `TestAuditD1_GraceBlocksLiquidationsButNotWithdrawals`.

## D2 and P1

`D2`: lifting a pause always restarts the grace, so an owner who revokes a
stolen guardian key and unpauses still waits an hour for liquidations, even
though the attacker lost all power two transactions earlier. Bounded at one
hour per pause. Arm the grace from the pause timestamp, or let the owner lift
it explicitly. Test: `TestAuditD2_GuardianBuysAnExtraHourAfterRevocation`.

`P1`: the implementation pin added by the third pass works and fails closed as
documented, but `setTolerances` re-pins from live state at execution time. A
window tweak queued before an upstream pool upgrade therefore blesses, on
execution, an implementation nobody reviewed, defeating the notice the pin
exists to provide. Capture the implementation path into the queued action and
abort at execution if it differs. Test:
`TestAuditP1_QueuedSetOracleBlessesAnUnseenImplementation`.

## W1 and W2, the app trusts the node it talks to

`refreshMarkets` takes `MarketsJSON()` and `AdminJSON()` straight into state
with no comparison against anything pinned (`web/js/app.js:28-37`).

`W1`: token decimals come from that response and feed `parseUnits`
(`app.js:400`). A node answering 12 instead of 6 means the field, the preview
and the confirmation list all read "100 GNS" while the transaction carries one
hundred million. The wallet shows the base unit figure, so nothing on screen
reveals the difference.

`W2`: the approval target is also from that response, both the token realm and
the market address (`plan.js:46`, `app.js:431`). A node can name its own path
or address while the step text still reads "Allow the market to take 100 GNS"
using the symbol it supplied. The market address is derivable on the client, so
there is no reason to learn it over the wire at all.

Neither is exploitable today: the app is not deployed and both need control of
the node or the connection. One fix covers both: pin each token's symbol,
decimals and realm plus the market address per network in `web/js/config.js`,
and refuse to build a plan when the chain disagrees.

This is the gate to put in before the app is published anywhere.

## The site and the signup endpoint

`W4`: `signup.py` checks no content type and nginx checks no origin, so a plain
cross-site post reaches the handler without a preflight. The per-address rate
limit then spreads across every visitor of the attacker's page, third parties
get subscribed without knowing, and a post carrying a known subscriber's
address overwrites that subscriber's gno.land address and topics and fills
in a consent timestamp the notice presents as the visitor's own. Require
`application/json`, require the origin to be this site or absent, and never let
an existing row's address be changed without a confirmation step.

`W9`: `with _lock, db() as conn:` commits but never closes, so every post
leaves a connection behind. Against the unit's 128 MB cap the form eventually
goes down until it restarts. Close the connection, or keep one per thread.

`W12`: the notice promises an unsubscribe link in every message and a record
kept so nobody is mailed again, and the schema has no token, no unsubscribed
marker and no suppression list. Add them before the first send.

`W10`: the address pattern excludes only whitespace and the at sign, so a
submitted address beginning with an equals sign lands in a cell a spreadsheet
will evaluate when the export is opened. Restrict the local part, or prefix
every exported cell.

`W11`: the rate limiter keys on the whole client address. Latent, since there
is no AAAA record yet, but on the day there is one a single allocation gets
effectively unlimited buckets. Key on a /64. There is also no daily cap.

`W5` and `W14`: the alternative serverless implementation ships no CSP and no
HSTS and its size check is bypassable by a missing or oversized length header,
and it raises a 500 on a body that is not an object. It is a supported path, so
it should match the live one.

`W6`: the app interpolates numeric and id fields from the chain response into
HTML without escaping, in about a dozen places. Nothing reaches those sinks
from the URL, the hash or local storage, so it needs the same attacker as W1
and W2, and the live site's CSP would block inline handlers. The app has no
server config of its own, so whoever publishes it has no CSP to inherit.
Escape them, coerce the numeric ones, and give the app a CSP.

`W7`: the app fetches a dollar price from a third party roughly every minute
for every visitor, which the notice does not mention and which is the only
remote dependency in either tree. It cannot change a signed amount but it can
change what a position looks like to be worth. Name it in the notice or proxy
it.

`W13`: the development wallet shim is gated on the selected network rather
than on the build, and two shipped network entries carry the development chain
id, so a crafted link loads it on a published copy and fakes a connected
wallet. Gate it on a build flag and drop `web/dev` from whatever publishes the
app.

## The ops scripts

`O3`: `sim/chain.py` issues one request per initialised tick with no cap on how
many, and the count comes from the response, so a node can push the run past
its start timeout and stop the depth record that the borrow cap rests on. The
body is read with an unbounded `json.load` and the socket timeout is per
operation, not a deadline, and the unit sets no memory cap. And `first_bool`
treats anything that is not literally true as false, which both hides a halt
and manufactures a "pause the markets" alert from a malformed answer. Cap the
ticks, bound the read, add a memory cap, and make the bool parse strict so a
bad answer becomes a failure the caller already handles.

`O4`: `verify.py` takes addresses from indexer events, never validates them,
and interpolates them into chain expressions and, with `--award`, into
arguments signed by the owner key. A value containing a quote escapes the
string. Validate the address shape, allowlist the badge, and clean the reason
text. The anti-farming check is also a substring test on free text, which
fails open on an error. Parse the result shape instead.

`O5`: `liqbot.py` pages borrowers without checking the cursor advances, so a
realm or node that repeats a cursor loops forever and the bot stops
liquidating. Neither subprocess call has a timeout. A liquidation the bot
cannot complete is retried every interval forever, paying the gas fee each
time, with no backoff and no alert. For a protocol whose solvency depends on
liquidations happening, this loop's availability is a security property.

`O6`: `publish.sh` installs `signup.py` and never restarts the service, so a
fix to the endpoint looks applied and is not. Its two moves are also not the
atomic swap the comment claims, and the docroot does not exist between them.

`O7`: a failed delivery is recorded as delivered. `notify.py` catches every
send error by design, and both callers then stamp the alert as sent, so an
alert lost to an outage on both channels is suppressed for the next 12 or 24
hours. Have `send` report whether any channel accepted. The RPC failure alert
also fires on exactly the third failure and never again.

`O8`: the release build rewrites and checks the placeholder namespace only with
a trailing slash, so a bare reference would neither be rewritten nor caught,
and that guard is the last thing between a typo and a mainnet deploy pointing
at a namespace Deloan does not own. No such reference exists today. Match on a
word boundary.

`O9`: `deploy_tree.py` decides a package is already on chain with a substring
test and no return code check, so a node whose error text happens to contain
`data:` makes the script report success for a realm never uploaded. For a
script that runs once against mainnet, a false "already deployed" is the worst
outcome it has.

`O10`: an interrupted storm leaves the testnet pool at the storm price, with
every borrower liquidatable and no recovery, because the glide back is not in a
`finally`. A failing tick setter is also ignored, so a storm can print failures
for its whole duration and then "recover" a price that never moved.

## Checked and found healthy

Contracts: the rename from `p/irm` to `p/feerate` is clean, structurally line
for line identical once the names are mapped, with no stale reads, no two names
aliasing one field, the annual to per-second conversion in exactly one place,
and the reserve taken from the right base without double counting. Every delta
edit to access control, pause and the timelock strengthens rather than weakens,
and the 5 percentage point LLTV step cannot be stacked or bypassed. The
invariant file is byte identical to the pre-rename tree and no bound was
loosened. All eight third-pass fixes are present. The placeholder admin address
from before the rename survives nowhere. `p/wmath`, `p/feerate` and
`p/tickprice` hold under overflow, division and rounding review, with rounding
directions against the user throughout. Liquidation arithmetic charges at most
the offer and at most the debt, leaves no unhealthy position unliquidatable at
an adequate offer and no healthy position liquidatable, and bad debt stays
capped so total borrows never exceed total supply. Token movement only ever
goes from the caller and to the caller or the liquidator, with per-market cash
checks aborting any cross-market payout.

Site: the live CSP is strict with no inline script, there are no remote assets
at all and the font is self-hosted, SQL is parameterised in both
implementations, the consent timestamp is the server's and cannot be forged,
there is no enumeration oracle and no CORS header, errors carry no internals,
and the service is bound to loopback inside a tightly sandboxed unit that
cannot reach the network. The body size is bounded twice, the rate limit was
confirmed live, and the proxy strips any client-supplied forwarded address
while the service reads none. Nothing personal reaches a log. The deployed
configuration is byte identical to the repo.

App: nothing secret ships in client code, no privileged path is reachable from
the browser, the RPC endpoint and chain id are pinned so no link can inject
them, amounts are exact integers end to end with the floating point values
confined to display, approvals are for the exact amount and never infinite,
and every action shows its ordered steps before signing.

## Suggested order

1. G2 and G1, before any token exists, since both are free to fix now and
   expensive later.
2. A1 and D1, before mainnet.
3. O3 through O5, the RPC trust boundary on the deployed watcher and the bot.
4. W1 and W2, before the app is published anywhere.
5. W4, O6 and W9, since the site is live.
6. The rest as the files are next touched.

## Minor

Recorded without detail: the event key that adds two market ids; `Accrue`
returning early without clearing the fee remainder, worth at most one base unit
and in the protocol's favour; the invariant snapshot excluding the fee
remainder, which is the coverage gap that let A1 through; no view of the
reserve recipient, so a change to it is invisible; `founders.pad` panicking past
ten digits; `SupplyBefore` being wrong for a time strictly inside the mint
history; `Unlock` being able to drive a counter negative on a chain where time
does not advance; `MeanTick` being able to panic despite a comment saying it
never does; the signup service returning 413 for an empty body and setting no
cache header; a source field stored without an allowlist; the notice saying the
database is readable only by the service when root can read it too; the
proposal form losing precision through a double when a percentage is not a
whole number; the default network in the app config pointing at a path no build
step sets; the test lock file sitting at a predictable world-writable path; a
missing scheme check on the RPC URL; a half-configured mailer failing quietly;
and several temporary directories and files left behind when their script
aborts.
