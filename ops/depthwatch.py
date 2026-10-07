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
  TG_BOT_TOKEN, TG_CHAT_ID, SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS,
  SMTP_TO, SMTP_CC (from /etc/deloan/notify.env)
  DRY_RUN=1 prints alerts instead of sending them.
"""
import html, json, os, smtplib, sys, time, urllib.parse, urllib.request
from email.message import EmailMessage

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "sim"))
sys.path.insert(0, os.path.join(HERE, "sim"))  # installed layout

import chain                                  # noqa: E402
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
    }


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
                    "Pause the markets (Pause or PauseAll) until the pool trades again."))
    if LAUNCHED and r["cardinality"] < MIN_CARD:
        n = r["cardinality"]
        out.append(("cardinality", f"Pool keeps only {n} observation{'' if n == 1 else 's'} (< {MIN_CARD}).",
                    "The 30 min TWAP can become unreadable after bursts of swaps. Call "
                    "IncreaseObservationCardinalityNext on r/gnoswap/pool (permissionless)."))
    return out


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
    text_plain = title + "\n\n" + "\n".join(lines)
    if DRY:
        print("--- ALERT ---\n" + text_plain)
        return
    tok, chat = os.environ.get("TG_BOT_TOKEN"), os.environ.get("TG_CHAT_ID")
    host, user = os.environ.get("SMTP_HOST"), os.environ.get("SMTP_USER")
    to = (os.environ.get("SMTP_TO") or "").strip()
    if not (tok and chat) and not (host and user and to):
        # No channel configured yet: the alert must still land somewhere.
        print("ALERT (no channel configured; see /etc/deloan/notify.env)\n" + text_plain, file=sys.stderr)
        return
    if tok and chat:
        body = "<b>" + html.escape(title) + "</b>\n\n" + "\n".join(html.escape(l) for l in lines)
        data = urllib.parse.urlencode({"chat_id": chat, "text": body, "parse_mode": "HTML",
                                       "disable_web_page_preview": "true"}).encode()
        try:
            urllib.request.urlopen(f"https://api.telegram.org/bot{tok}/sendMessage", data, timeout=15)
        except Exception as e:  # never let one channel block the other
            print(f"telegram send failed: {type(e).__name__}", file=sys.stderr)
    if host and user and to:
        m = EmailMessage()
        m["Subject"] = title
        m["From"] = f"Deloan watch <{user}>"
        m["To"] = to
        cc = (os.environ.get("SMTP_CC") or "").strip()
        if cc:
            m["Cc"] = cc
        m.set_content(text_plain)
        rcpt = [a.strip() for a in (to + ("," + cc if cc else "")).split(",") if a.strip()]
        try:
            smtp = smtplib.SMTP(host, int(os.environ.get("SMTP_PORT") or 587), timeout=25)
            smtp.starttls()
            smtp.login(user, os.environ.get("SMTP_PASS", ""))
            smtp.send_message(m, to_addrs=rcpt)
            smtp.quit()
        except Exception as e:
            print(f"email send failed: {type(e).__name__}", file=sys.stderr)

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
        return 1
    if st.get("rpc_failures", 0) >= 3:
        send("Deloan watch: reading gnoland-1 again", [summary(r)])
    st["rpc_failures"] = 0

    with open(os.path.join(STATE_DIR, "depth.jsonl"), "a") as f:
        f.write(json.dumps(r) + "\n")

    probs = problems(r)
    keys = sorted(k for k, _, _ in probs)
    changed = keys != st.get("problems", [])
    due = probs and now - st.get("last_alert", 0) >= REMIND
    if probs and (changed or due):
        lines = []
        for _, what, todo in probs:
            lines += [what, "Next: " + todo, ""]
        send("Deloan watch" + ("" if LAUNCHED else " (pre-launch)") + ": " + ("reminder, still " if not changed else "") +
             f"{len(probs)} problem{'s' if len(probs) > 1 else ''}", lines + [summary(r)])
        st["last_alert"] = now
    elif not probs and st.get("problems"):
        send("Deloan watch: back to normal", [summary(r)])
        st["last_alert"] = now
    st["problems"] = keys
    st["last_unlocked"] = r["unlocked"]
    st["low"] = [k for k, below in (("depth_m1", r["safe_cap_m1_gns"] < CAP_M1),
                                    ("depth_m2", r["safe_cap_m2_gnot"] < CAP_M2)) if below]
    save_state(st)
    print(summary(r) + (" PROBLEMS: " + ",".join(keys) if keys else " OK"))
    return 0


if __name__ == "__main__":
    sys.exit(main())
