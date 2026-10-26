#!/usr/bin/env python3
"""Deloan pool watcher: alerts on Telegram and email.

Every run reads the live wugnot/GNS GnoSwap pool from a gnoland-1 node and
answers the questions the risk simulations (docs/RISK-SIMULATIONS.md) said
must be watched:

  1. Is the pool still deep enough for the borrow caps? The safe cap is half
     the borrowed amount at which a worst-case TWAP manipulation (attacker
     owns the in-range liquidity, pays only the router fee, pushes borrowers
     to full liquidation) starts to pay. It scales linearly with depth.
  2. Has GnoSwap halted its pools or router? (The markets then refuse price.)
  3. Once LAUNCHED=1: does the pool keep enough observations for the TWAP?
  5. Has GnoSwap swapped the pool implementation? (The markets then refuse
     price until the owner re-approves through the timelock.)
  6. Is the pool stuck locked for two runs in a row? (Swaps impossible while
     the TWAP keeps answering: pause the markets.)
  4. Can the watcher read the chain at all? (Alerts after 3 failures.)
  7. Is the pool's in-range liquidity above the markets' floor (MIN_LIQUIDITY)?
     Below it the markets refuse new borrows on their own; this says why.
  8. Has GnoSwap deployed a newer halt realm (halt/v2, v3)? The markets read
     halt/v1 only, so a halt there would go unseen on chain.
  9. Outside view from Kraken and KuCoin (ops/cex.py): do the two disagree
     by more than 5%? Has GNOT moved 20%+ within an hour? Has it moved 10%+
     while the pool price stayed within 2% (a pool nobody is arbitraging)?
     GNS trades only on GnoSwap, so this cannot check the GNOT/GNS ratio
     itself; it flags market stress the TWAP may lag behind.

Automatic freeze (off unless GUARDIAN_KEY is set, and only once LAUNCHED=1):
when a problem in AUTO_FREEZE first appears, the watcher calls Freeze on the
affected markets with the guardian key. Freeze stops new supply, borrowing
and collateral deposits; repaying, withdrawing and liquidations keep working,
and only the owner can unfreeze. The guardian can do nothing riskier, and
the owner can revoke a stolen guardian key at once (RevokeGuardian).

Depth problems count only after two low readings in a row (30 min): a
manipulation needs the pool to stay thin for a whole TWAP window, and LPs
moving positions makes single readings dip. Before LAUNCHED=1 the caps are
planned ones, and depth alerts say so instead of asking for a freeze.

Alerts go out when the set of problems changes, as a reminder every 24 h
while a problem lasts, and once when everything is back to normal. Every
reading is appended to $STATE_DIR/depth.jsonl as evidence for the phase gates.

Environment (defaults in brackets):
  RPC [https://rpc.gno.land]  STATE_DIR [/var/lib/deloan-watch]
  CAP_M1_GNS [225000]  CAP_M2_GNOT [35000]  (planned or live borrow caps)
  LAUNCHED [0]  MIN_CARDINALITY [1860]  POOL_IMPL [gno.land/r/gnoswap/pool/v1]
  alert channels: see ops/notify.py (TG_BOT_TOKEN, TG_CHAT_ID, SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS,
  SMTP_TO, SMTP_CC, SMTP_FROM, from /etc/deloan/notify.env)
  DRY_RUN=1 prints alerts instead of sending them.
  MIN_LIQUIDITY [0]  the floor set (or planned) on the markets, raw pool liquidity
  GUARDIAN_KEY []  gnokey key name of the guardian; empty = no automatic freeze
  GNOKEY [gnokey]  GNOKEY_HOME []  GUARDIAN_PASS_FILE [$CREDENTIALS_DIRECTORY/guardian-pass]
  MARKETS_PKG []  deployed markets realm path  CHAIN_ID [gnoland-1]  TX_REMOTE [$RPC]
  MARKET_IDS [1,2]  M1 lends GNS against GNOT, M2 lends GNOT against GNS
"""
import json, os, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "sim"))
sys.path.insert(0, os.path.join(HERE, "sim"))  # installed layout
sys.path.insert(0, HERE)                        # notify.py sits next to this file

import cex                                    # noqa: E402
import chain                                  # noqa: E402
import notify                                 # noqa: E402
from scenarios import PARAMS, manipulation    # noqa: E402
from v3pool import Pool                       # noqa: E402

RPC = os.environ.get("RPC", "https://rpc.gno.land")
STATE_DIR = os.environ.get("STATE_DIR", "/var/lib/deloan-watch")
CAP_M1 = float(os.environ.get("CAP_M1_GNS", "225000"))
CAP_M2 = float(os.environ.get("CAP_M2_GNOT", "35000"))
LAUNCHED = os.environ.get("LAUNCHED", "0") == "1"
MIN_CARD = int(os.environ.get("MIN_CARDINALITY", "1860"))  # the realm requires window + 60 (1800 s window)
POOL_IMPL = os.environ.get("POOL_IMPL", "gno.land/r/gnoswap/pool/v1")  # the implementation the markets pinned
DRY = os.environ.get("DRY_RUN") == "1"
MIN_LIQ = int(os.environ.get("MIN_LIQUIDITY", "0") or 0)
GUARDIAN_KEY = os.environ.get("GUARDIAN_KEY", "")
MARKETS_PKG = os.environ.get("MARKETS_PKG", "")
MARKET_IDS = [int(x) for x in os.environ.get("MARKET_IDS", "1,2").split(",") if x.strip()]
HALT_NEXT = ["gno.land/r/gnoswap/halt/v2", "gno.land/r/gnoswap/halt/v3"]
CEX_SPLIT = 0.05       # exchanges disagree
CEX_CRASH = 0.20       # GNOT move within an hour that freezes new risk
CEX_MOVE = 0.10        # GNOT move within an hour ...
POOL_STILL = 0.02      # ... while the pool price moved less than this
CEX_KEEP = 3 * 3600
# Problems that freeze markets automatically when a guardian key is set:
# None = every market; otherwise the market ids it concerns.
AUTO_FREEZE = {"halt_new": None, "cex_crash": None, "depth_m1": [1], "depth_m2": [2]}
SAFETY = 0.5
REMIND = 24 * 3600
PARAMS_LAUNCH = PARAMS["B 40/55/10"]


def reading():
    snap = chain.pool_snapshot(RPC)
    pool = Pool.from_dict(snap)
    card, card_next = chain.observation_cardinality(RPC)
    m1 = manipulation(PARAMS_LAUNCH, "m1", 0.949, pool=pool, recoup_pool_fee=True)
    m2 = manipulation(PARAMS_LAUNCH, "m2", 0.949, pool=pool, recoup_pool_fee=True)
    return {
        "time": int(time.time()), "height": snap["height"], "tick": snap["tick"],
        "price_gns_per_gnot": round(pool.price, 6),
        "gnot_to_drop_7_4pct": round(pool.token0_to_move_price(1 - 0.074) / 1e6),
        "gns_to_rise_8pct": round(pool.token1_to_move_price(1.08) / 1e6),
        "safe_cap_m1_gns": round(SAFETY * m1["breakeven_borrowed"] / 1e6),
        "safe_cap_m2_gnot": round(SAFETY * m2["breakeven_borrowed"] / 1e6),
        "cardinality": card, "cardinality_next": card_next,
        "halted": chain.gnoswap_halted(RPC),
        "impl": chain.pool_implementation(RPC),
        "unlocked": chain.pool_unlocked(RPC),
        "liquidity": int(snap["liquidity"]),
        "liquidity_mean": mean_liquidity(),  # what the markets check against the floor
        # Liquidity at which the safe caps would just equal the set caps
        # (safe caps scale linearly with depth): the floor to put on chain.
        "floor_suggest": int(int(snap["liquidity"]) * max(CAP_M1 / max(m1["breakeven_borrowed"] * SAFETY / 1e6, 1),
                                                           CAP_M2 / max(m2["breakeven_borrowed"] * SAFETY / 1e6, 1))),
        "halt_new": [p for p in HALT_NEXT if chain.package_exists(RPC, p)],
        "cex": cex.prices(),
    }


def mean_liquidity():
    # The pool keeps one observation until the cardinality is raised before
    # launch, so the 30 min lookback can fail; that is not an outage.
    try:
        return chain.mean_liquidity(RPC)
    except Exception:  # noqa: BLE001
        return None


def problems(r):
    out = []
    if r["halted"]:
        out.append(("halted", "GnoSwap has halted its pools or router.",
                    "Markets refuse price-dependent actions while this lasts. Nothing to do "
                    "unless it persists; then consider Freeze so no one is surprised."))
    if r["safe_cap_m1_gns"] < CAP_M1 and prev_low("depth_m1"):
        out.append(("depth_m1", f"Pool too shallow for {'' if LAUNCHED else 'the planned '}market 1 cap: safe borrow cap "
                                f"{r['safe_cap_m1_gns']:,} GNS < {CAP_M1:,.0f} GNS for two readings in a row.",
                    "A price-manipulation liquidation could now pay. Freeze market 1 and queue a lower borrow cap "
                    "(QueueSetParams)." if LAUNCHED else
                    "No market is live, so nothing to do now. If this keeps happening, lower the planned cap."))
    if r["safe_cap_m2_gnot"] < CAP_M2 and prev_low("depth_m2"):
        out.append(("depth_m2", f"Pool too shallow for {'' if LAUNCHED else 'the planned '}market 2 cap: safe borrow cap "
                                f"{r['safe_cap_m2_gnot']:,} GNOT < {CAP_M2:,.0f} GNOT for two readings in a row.",
                    "Freeze market 2 and queue a lower borrow cap (QueueSetParams)." if LAUNCHED else
                    "No market is live, so nothing to do now. If this keeps happening, lower the planned cap."))
    if r["impl"] != POOL_IMPL:
        out.append(("impl", f"GnoSwap switched the pool implementation to {r['impl']} (pinned: {POOL_IMPL}).",
                    "The markets refuse price until re-approved. Read the new code; if it is fine, "
                    "QueueSetOracle for the same pool (48 h); otherwise keep them frozen."))
    if not r["unlocked"] and prev_locked():
        out.append(("locked", "The GnoSwap pool has been locked for two runs: swaps are impossible, "
                              "yet the TWAP still answers.",
                    "The markets refuse the price of a locked pool on their own (no borrows, no "
                    "liquidations). If it lasts, find out why from GnoSwap."))
    if MIN_LIQ and r["liquidity_mean"] is not None and r["liquidity_mean"] < MIN_LIQ:
        out.append(("below_floor", f"Pool liquidity (30 min average) {r['liquidity_mean']:.3g} is below the "
                                   f"markets' floor {MIN_LIQ:.3g}.",
                    "The markets already refuse new borrows and collateral withdrawals on their own; "
                    "liquidations continue. Nothing to do unless it lasts; then lower caps." if LAUNCHED else
                    "No market is live. If it lasts, the planned floor or caps need another look."))
    if r["halt_new"]:
        out.append(("halt_new", f"GnoSwap deployed {', '.join(r['halt_new'])}; the markets only read halt/v1.",
                    "A halt in the new realm would go unseen on chain. Freeze the markets, read the new halt "
                    "code, and redeploy the oracle check against it before unfreezing."))
    out += cex_problems(r)
    if LAUNCHED and r["cardinality"] < MIN_CARD:
        n = r["cardinality"]
        out.append(("cardinality", f"Pool keeps only {n} observation{'' if n == 1 else 's'} (< {MIN_CARD}).",
                    "The 30 min TWAP can become unreadable after bursts of swaps. Call "
                    "IncreaseObservationCardinalityNext on r/gnoswap/pool (permissionless)."))
    return out


def cex_problems(r):
    """Kraken/KuCoin checks against the history kept in state (see docstring, 9)."""
    out, ps = [], r["cex"]
    if len(ps) == 2:
        a, b = ps.values()
        if abs(a / b - 1) > CEX_SPLIT:
            out.append(("cex_split", f"Kraken and KuCoin disagree on GNOT: {ps['kraken']:.5f} vs {ps['kucoin']:.5f} USD.",
                        "Usually one exchange's book is thin or stuck. No action on chain; watch the next readings."))
    now_p = cex.median(ps)
    hist = [h for h in _STATE.get("cex_hist", []) if r["time"] - h[0] <= CEX_KEEP]
    # The reading closest to an hour ago, at least 45 min old.
    old = [h for h in hist if 2700 <= r["time"] - h[0] <= 5400]
    if now_p and old:
        t0, p0, pool0 = min(old, key=lambda h: abs(r["time"] - h[0] - 3600))
        move = now_p / p0 - 1
        pool_move = r["price_gns_per_gnot"] / pool0 - 1
        mins = round((r["time"] - t0) / 60)
        if abs(move) >= CEX_CRASH:
            out.append(("cex_crash", f"GNOT moved {move:+.0%} on Kraken/KuCoin in {mins} min "
                                     f"({p0:.5f} to {now_p:.5f} USD); the pool moved {pool_move:+.1%}.",
                        "The TWAP lags a move this fast. New risk should wait: Freeze, and unfreeze once "
                        "the pool and the exchanges have settled."))
        elif abs(move) >= CEX_MOVE and abs(pool_move) < POOL_STILL:
            out.append(("pool_stale", f"GNOT moved {move:+.0%} on Kraken/KuCoin in {mins} min but the pool "
                                      f"price only {pool_move:+.1%}.",
                        "Either GNS moved with GNOT (then all is fine) or nobody is arbitraging the pool. "
                        "Compare GNS activity on GnoSwap; Freeze if the pool looks stuck."))
    if now_p:
        hist.append([r["time"], now_p, r["price_gns_per_gnot"]])
    r["_cex_hist"] = hist
    return out


def freeze(ids, why):
    """Freeze markets with the guardian key. Returns a line for the alert."""
    if not (LAUNCHED and GUARDIAN_KEY and MARKETS_PKG):
        return None
    done, failed = [], []
    for mid in (MARKET_IDS if ids is None else ids):
        cmd = [os.environ.get("GNOKEY", "gnokey"), "maketx", "call", "-pkgpath", MARKETS_PKG, "-func", "Freeze",
               "-args", str(mid), "-gas-fee", "1000000ugnot", "-gas-wanted", "30000000",
               "-chainid", os.environ.get("CHAIN_ID", "gnoland-1"),
               "-remote", os.environ.get("TX_REMOTE", RPC), "-broadcast", "-insecure-password-stdin"]
        if os.environ.get("GNOKEY_HOME"):
            cmd += ["-home", os.environ["GNOKEY_HOME"]]
        cmd.append(GUARDIAN_KEY)
        if DRY:
            print("would run:", " ".join(cmd))
            done.append(mid)
            continue
        pf = os.environ.get("GUARDIAN_PASS_FILE") or os.path.join(os.environ.get("CREDENTIALS_DIRECTORY", ""), "guardian-pass")
        try:
            pw = open(pf).read().strip()
            res = subprocess.run(cmd, input=pw + "\n", capture_output=True, text=True, timeout=120)
            (done if res.returncode == 0 else failed).append(mid)
        except Exception:  # noqa: BLE001
            failed.append(mid)
    line = f"Automatic freeze ({why}): " + (f"froze market {', '.join(map(str, done))}" if done else "nothing frozen")
    if failed:
        line += f"; FAILED for market {', '.join(map(str, failed))}, freeze by hand"
    return line + ". Only the owner can unfreeze (Unfreeze)."


_STATE = {}


def prev_locked():
    return _STATE.get("last_unlocked") is False


def prev_low(key):
    """True if the previous reading was already below the cap for this check."""
    return key in _STATE.get("low", [])


def load_state():
    try:
        return json.load(open(os.path.join(STATE_DIR, "state.json")))
    except (OSError, ValueError):
        return {"problems": [], "last_alert": 0, "rpc_failures": 0}


def save_state(s):
    tmp = os.path.join(STATE_DIR, "state.json.tmp")
    json.dump(s, open(tmp, "w"))
    os.replace(tmp, os.path.join(STATE_DIR, "state.json"))


def send(title, lines):
    notify.send(title, lines, sender="Deloan watch")


def summary(r):
    return (f"GNOT {r['price_gns_per_gnot']:.4f} GNS, height {r['height']}. Depth: "
            f"{r['gnot_to_drop_7_4pct']:,} GNOT moves it -7.4%, {r['gns_to_rise_8pct']:,} GNS moves it +8%. "
            f"Safe borrow caps: {r['safe_cap_m1_gns']:,} GNS / {r['safe_cap_m2_gnot']:,} GNOT "
            f"(set: {CAP_M1:,.0f} / {CAP_M2:,.0f}). Observations: {r['cardinality']}.")


def main():
    if os.environ.get("TEST_ALERT") == "1":
        send("Deloan watch: test message",
             ["Delivery check for the Deloan pool watcher. No action needed.",
              "Real alerts: pool too shallow for the borrow caps, GnoSwap halted, "
              "too few TWAP observations after launch, or the node unreadable."])
        return 0
    os.makedirs(STATE_DIR, exist_ok=True)
    st = load_state()
    _STATE.update(st)
    now = int(time.time())
    try:
        r = reading()
    except Exception as e:
        st["rpc_failures"] = st.get("rpc_failures", 0) + 1
        print(f"read failed ({st['rpc_failures']}): {type(e).__name__}: {e}", file=sys.stderr)
        if st["rpc_failures"] == 3:
            send("Deloan watch: cannot read gnoland-1",
                 [f"Three runs in a row failed to read the pool from {RPC}.",
                  "Why it matters: pool depth and GnoSwap halts are unwatched until this recovers.",
                  "Next: systemctl status gnoland-mainnet; journalctl -u deloan-watch -n 20"])
        save_state(st)
        # One slow answer from the public node is routine; the run only counts
        # as failed (and trips the health check) once the outage is real.
        return 1 if st["rpc_failures"] >= 3 else 0
    if st.get("rpc_failures", 0) >= 3:
        send("Deloan watch: reading gnoland-1 again", [summary(r)])
    st["rpc_failures"] = 0

    with open(os.path.join(STATE_DIR, "depth.jsonl"), "a") as f:
        f.write(json.dumps(r) + "\n")

    probs = problems(r)
    keys = sorted(k for k, _, _ in probs)
    changed = keys != st.get("problems", [])
    # Freeze only when a problem first appears, so an owner's unfreeze sticks.
    froze = [line for k in keys if k in AUTO_FREEZE and k not in st.get("problems", [])
             for line in [freeze(AUTO_FREEZE[k], k)] if line]
    due = probs and now - st.get("last_alert", 0) >= REMIND
    if probs and (changed or due):
        lines = []
        for _, what, todo in probs:
            lines += [what, "Next: " + todo, ""]
        lines += [l for l in froze] + ([""] if froze else [])
        send("Deloan watch" + ("" if LAUNCHED else " (pre-launch)") + ": " + ("reminder, still " if not changed else "") +
             f"{len(probs)} problem{'s' if len(probs) > 1 else ''}", lines + [summary(r)])
        st["last_alert"] = now
    elif not probs and st.get("problems"):
        send("Deloan watch: back to normal", [summary(r)])
        st["last_alert"] = now
    st["problems"] = keys
    st["last_unlocked"] = r["unlocked"]
    st["cex_hist"] = r.pop("_cex_hist", st.get("cex_hist", []))
    st["low"] = [k for k, below in (("depth_m1", r["safe_cap_m1_gns"] < CAP_M1),
                                    ("depth_m2", r["safe_cap_m2_gnot"] < CAP_M2)) if below]
    save_state(st)
    print(summary(r) + (" PROBLEMS: " + ",".join(keys) if keys else " OK"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
