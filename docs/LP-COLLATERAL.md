# Borrowing against GnoSwap LP positions

Goal: a user borrows against a GnoSwap liquidity position while that position
keeps earning on GnoSwap. Status: design, not built. Facts below were read from
GnoSwap's mainnet source and checked with queries on 2026-10-06 (position/v1,
staker/v1, pool/v1; GnoSwap halt level NONE).

## How GnoSwap positions work

- A position is an NFT (`gnft`, a standard grc721 ledger). Its owner, an
  approved address or an operator can transfer it. A realm can own one and
  act on it like any owner. There is no receive hook: a realm pulls an NFT
  with `TransferFrom` after the user approves it (two messages, one
  transaction).
- `IncreaseLiquidity`, `DecreaseLiquidity` and `Reposition` are owner only.
  `DecreaseLiquidity` collects fees first and pays both tokens to the caller.
  A 1% withdrawal fee applies to collected swap fees, not to principal.
- Staking: the owner approves the staker and calls `StakeToken`. The staker
  then owns the NFT and locks it (no transfer, no decrease). The depositor is
  always the caller: nobody can stake on someone else's behalf, and a deposit
  cannot be transferred.
- Rewards: GNS emissions go to tiered pools only (today only wugnot/GNS:3000,
  tier 1, about 462k GNS a day to stakers) and only while in range; external
  incentives in GNS or wugnot. A 1% fee is taken from rewards.
- Warm-up: a deposit earns 30% of its share for 5 days, 50% for 10, 70% for
  30, then 100%. It restarts on every stake.
- Unstaking returns the NFT to the depositor and leaves a reward checkpoint
  that anyone can trigger to pay out (to the depositor).

## Mainnet today

- wugnot/GNS:3000 holds about 5.0M GNOT and 29.0M GNS (about 49M GNS of
  position value); 98.8% of that value is staked, in 428 positions. The top 10
  positions hold 67.6% of the value.
- Every pool's observation cardinality is 1: no time-weighted price can be
  read until it is grown (the same launch item as the existing markets).
- `GetPositionTokenBalances` values a position at the SPOT price and must not
  be used for collateral.

## Options

| Option | How | Works today | Cost to the user |
| --- | --- | --- | --- |
| A. Deloan holds and stakes | Deloan pulls the NFT, stakes it as depositor, harvests GNS and fees and forwards them; liquidates by unstaking | Yes | Warm-up restarts on entry and exit (about 15-17% of value for a fully warmed position at today's rate); none for a new position |
| B. User stays staked, Deloan holds a lien | Needs a staker change (deposit transfer keeping warm-up, or a controller role separate from the reward recipient) | No: needs GnoSwap to upgrade its staker | None |
| C. Unstaked positions only | Deloan holds the NFT, no staking | Yes | Earns swap fees only; covers about 1.2% of liquidity |

Recommendation: build A, and ask GnoSwap in parallel for B's hook, which also
removes A's warm-up cost for people who are already staked.

## Risks the design must handle

- Valuation: token amounts at the TWAP for the position's liquidity and range
  (TickMath is already in p/tickprice; LiquidityAmounts is to add), also at
  stressed prices, taking the minimum. Uncollected fees and rewards are not
  collateral. A position out of range is entirely the falling token.
- Reflexivity: the collateral is the oracle pool's own depth. Liquidations
  remove the liquidity that the price and the liquidators rely on, so LP
  collateral is capped as a share of the pool's liquidity.
- Liquidation: unstake, then either hand the NFT to the liquidator (no price
  dependence, all or nothing) or decrease liquidity and pay out the tokens.
  Partial liquidation restakes the rest and restarts its warm-up.
- GnoSwap's admin powers: halts (withdraw halt blocks unstake and decrease),
  instant implementation upgrades of pool, position and staker, role changes.
  Pin all three implementation paths and treat a halt as "price unavailable".
- Reward accounting: collect in the same transaction as any unstake; reward
  gas grows with time since the last collect, so a keeper harvests regularly.

## Size

About 4 to 6 weeks before a review pass: LP valuation and an NFT collateral
model (p/market holds fungible collateral only) with liquidation, 2 to 3
weeks; staking, harvest and forwarding, 1 to 2 weeks; LP risk simulations,
about 1 week. Test stubs for gnft, position and staker are needed.
