# Deloan

A money market for gno.land, built as isolated lending markets.

Phase 0 is two markets on the GNOT/GNS pair (borrow GNS against GNOT, and GNOT
against GNS), priced from the GnoSwap wugnot/GNS pool TWAP and valued in GNOT.
There is no USD price and no stablecoin on gnoland-1 yet.

## Layout

    p/wmath    256-bit fixed-point maths, share conversions, fee compounding
    p/feerate  kinked utilization fee rate model
    p/market   accounting engine of one isolated market (pure, no tokens)
    p/tickprice  GnoSwap tick -> price (Uniswap V3 TickMath, matches GnoSwap bit for bit)
    r/markets    the realm: token movement, GnoSwap TWAP oracle, guardian + timelock, Render
    test/stubs   TEST ONLY: GnoSwap pool stand-in and two mintable tokens (never deployed)
    scripts/     check.sh (lint + tests against the mainnet toolchain)

## Using a market

Approve the markets realm on the token you move (the token realm's `Approve`),
then call `Supply`, `SupplyCollateral`, `Borrow`, `Repay`, `Withdraw` or
`WithdrawCollateral`. `Liquidate` is open to anyone. `Render` shows markets,
positions (`:position/<id>/<addr>`) and the timelock queue (`:admin`).

## Roles

The guardian acts instantly but can only make markets safer (freeze, pause,
cancel queued changes). Every owner action (new market, parameters, oracle
tolerances, fee recipient, roles, delay) waits in a public queue for at least
24 h (48 h at launch). Neither role can move user funds.

## Oracle policy

Price = GnoSwap pool TWAP. New risk (borrow, collateral withdrawal) also needs
spot within MaxDeviation ticks of the TWAP. Liquidation uses the TWAP alone.
New risk also needs the pool's liquidity, averaged over the same window, at
or above the market's floor (MinLiquidity). If the TWAP cannot be read,
borrowing, collateral withdrawal and liquidation all stop; supply, withdraw,
repay and adding collateral continue. The same happens while GnoSwap has
halted or locked the pool, or swapped its code: a halted or locked pool still
answers reads, but with a frozen price nobody can trade at. Full description,
attacks and known limits: docs/ORACLE.md.

Source uses the placeholder namespace `gno.land/{p,r}/deloan`; the deploy script
rewrites it to the dedicated deployer address.

## Test

    ./scripts/check.sh           # VERBOSE=1 for per-test output

## Pool watcher

`ops/depthwatch.py` runs every 15 min (`deloan-watch.timer`, installed by
`ops/install-watch.sh`) and alerts on Telegram and email when the wugnot/GNS
pool gets too shallow for the borrow caps, when GnoSwap halts, when the node
cannot be read, and (after launch, `LAUNCHED=1`) when the pool keeps too few
TWAP observations. Credentials: `/etc/deloan/notify.env` (root, 600).
History: `/var/lib/deloan-watch/depth.jsonl`. Test delivery:
`systemd-run --wait -p DynamicUser=yes -p EnvironmentFile=/etc/deloan/notify.env -E TEST_ALERT=1 /usr/bin/python3 /opt/deloan-watch/depthwatch.py`
