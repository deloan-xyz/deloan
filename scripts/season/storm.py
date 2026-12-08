#!/usr/bin/env python3
"""Run an announced price storm on a testnet build's stand-in pool (owner key).

The price moves linearly from where it is to `--move` (e.g. -0.40 = token0
falls 40% against token1) over `--duration` seconds, holds for `--hold`
seconds, then returns to the starting price over `--recover` seconds so the
markets are usable again. The tick changes at most once per `--step`
seconds; the markets' TWAP then lags the move exactly as it would on a real
pool.

  storm.py --rpc tcp://HOST:PORT --chainid onyx-1 --keyhome DIR --key NAME \\
           --season gno.land/r/<ns>/deloan/testnet/season --storm 1 \\
           --pool gno.land/r/<ns>/deloan/testnet/pool --path '<token0>:<token1>:3000' \\
           --duration 3600 --move -0.40 --hold 1800 --recover 3600
  storm.py ... --restore    # end it now: put the recorded starting price back

The storm must be announced first (ScheduleStorm on the season realm). The
script refuses a storm that is not scheduled or was cancelled (CancelStorm),
checks again while it waits and right before the first change, and fits the
whole path inside the announced window.

The starting tick is recorded in a state file (--state, by default
storm-<id>-<pool>.json in the current directory) before the first change.
Whatever ends the run (the path finishing, an error, Ctrl-C, SIGTERM or
SIGHUP), the price is put back to that tick and read back to confirm. Run
the same command again after an interruption: within the storm's path it
resumes where the clock is; past it, it only makes sure the price is back.
Every tick change is read back too, so a failing setter stops the storm
instead of printing failures while the price stands still.

Fees: each change pays --gas-wanted at the chain's current gas price
(auth/gasprice) unless --gas-fee is given. The key password is read from
DELOAN_KEY_PASSWORD (empty if unset).
"""
import argparse, json, math, os, re, signal, subprocess, sys, time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "..", "sim"))
import chain  # noqa: E402

MIN_TICK, MAX_TICK = -887272, 887272
POOL_PATH_RE = re.compile(r"^[A-Za-z0-9_./-]+:[A-Za-z0-9_./-]+:\d+$")
TX_TIMEOUT = 120
CANCEL_CHECK = 300  # seconds between cancellation checks while waiting to start


class StormError(Exception):
    pass


class Stop(Exception):
    """A signal asked the run to end (the price is still put back)."""


def path_tick(plan, t):
    """The tick the storm sets at unix time t."""
    s, d, h, r = plan["start"], plan["duration"], plan["hold"], plan["recover"]
    base, target = plan["base"], plan["target"]
    if t < s:
        return base
    if t < s + d:
        return round(base + (target - base) * (t - s) / d)
    if t < s + d + h:
        return target
    if t < s + d + h + r:
        return round(target + (base - target) * (t - s - d - h) / r)
    return base


def plan_end(plan):
    return plan["start"] + plan["duration"] + plan["hold"] + plan["recover"]


def target_tick(base, move):
    t = base + round(math.log(1 + move) / math.log(1.0001))
    if not MIN_TICK <= t <= MAX_TICK:
        raise StormError(f"target tick {t} is outside the pool's range")
    return t


def find_storm(season, sid):
    """The storm `sid` from SeasonJSON; refuses a cancelled or missing one."""
    if season.get("finalized"):
        raise StormError("the season is finalized")
    for s in season.get("storms") or []:
        if s.get("id") == sid:
            cancelled = s.get("cancelled", False)
            if not isinstance(cancelled, bool) or not all(isinstance(s.get(k), int) for k in ("start", "end")):
                raise StormError(f"storm {sid}: unreadable entry {str(s)[:200]}")
            if cancelled:
                raise StormError(f"storm {sid} was cancelled: refusing to run it")
            return s
    raise StormError(f"storm {sid} is not scheduled on the season realm (ScheduleStorm first)")


class Chain:
    """The season, the pool's tick and SetTick, on the real chain."""

    def __init__(self, a):
        self.a = a
        self.rpc = chain.http_rpc(a.rpc)
        self.fee = a.gas_fee or f"{chain.fee_for(a.gas_wanted, chain.gas_price(self.rpc))}ugnot"

    def season(self):
        try:
            return json.loads(chain.qeval_string(chain.qeval(self.rpc, f"{self.a.season}.SeasonJSON(0)")))
        except ValueError as e:
            raise chain.RPCError(f"SeasonJSON: {e}")

    def read_tick(self):
        text = chain.qeval(self.rpc, f'{self.a.pool}.GetSlot0Tick("{self.a.path}")')
        lines = text.strip().split("\n")
        m = re.fullmatch(r"\((-?\d+) int32\)", lines[0])
        if not m or any(l != "(undefined)" for l in lines[1:]):
            raise chain.RPCError(f"GetSlot0Tick: unexpected answer {text[:120]!r}")
        return int(m.group(1))

    def set_tick(self, tick):
        a = self.a
        cmd = [a.gnokey, "maketx", "call", "-pkgpath", a.pool, "-func", "SetTick", "-args", a.path,
               "-args", str(tick), "-gas-fee", self.fee, "-gas-wanted", str(a.gas_wanted), "-broadcast",
               "-chainid", a.chainid, "-remote", a.rpc, "-home", a.keyhome, "-insecure-password-stdin", a.key]
        out = ""
        for _ in range(3):
            try:
                r = subprocess.run(cmd, input=os.environ.get("DELOAN_KEY_PASSWORD", "") + "\n",
                                   capture_output=True, text=True, timeout=TX_TIMEOUT)
                out = r.stdout + r.stderr
                if r.returncode == 0 and re.search(r"^OK!$", out, re.M):
                    break
            except subprocess.TimeoutExpired:
                out = f"gnokey did not return within {TX_TIMEOUT} s"
            time.sleep(3)  # a stale sequence number right after the last tx, or a slow node
        now = self.read_tick()
        if now != tick:
            raise StormError(f"SetTick {tick} did not take effect (the pool is at {now}): {out.strip()[-300:]}")


def load_state(path):
    try:
        with open(path) as f:
            return json.load(f)
    except FileNotFoundError:
        return None
    except ValueError:
        raise StormError(f"{path} is not readable JSON; fix or move it before running again")


def save_state(path, state):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(state, f, indent=1)
    os.replace(tmp, path)


def default_state_path(sid, pool_path):
    names = [p.rsplit(".", 1)[-1] for p in pool_path.split(":")[:2]] + [pool_path.rsplit(":", 1)[-1]]
    return f"storm-{sid}-{'-'.join(re.sub(r'[^A-Za-z0-9]', '', n) for n in names)}.json"


def new_plan(a, s, now, base):
    if a.start and a.start < s["start"]:
        raise StormError(f"--start {a.start} is before the storm's announced start {s['start']}")
    plan = {"storm": s["id"], "pool": a.pool, "path": a.path, "start": max(a.start or s["start"], math.ceil(now)),
            "duration": a.duration, "hold": a.hold, "recover": a.recover, "step": a.step,
            "base": base, "target": target_tick(base, a.move), "status": "running"}
    if plan_end(plan) > s["end"]:
        raise StormError(f"the storm would run until {plan_end(plan)}, past its announced end {s['end']}: "
                         "shorten --duration, --hold or --recover")
    return plan


def restore(ch, state, state_path, say):
    """Put the recorded starting tick back and read it back. True if it is back."""
    base = state["base"]
    try:
        if ch.read_tick() != base:
            ch.set_tick(base)
        say(f"price back at tick {base}")
        return True
    except (chain.RPCError, StormError) as e:
        say(f"PRICE NOT PUT BACK: {e}\n  the pool should be at tick {base}; run the same command with --restore "
            f"(state: {state_path})")
        return False


def follow(ch, plan, clock, sleep, say):
    """Set the path's tick whenever it differs from the pool's, until the path ends."""
    last = ch.read_tick() if clock() < plan_end(plan) else None
    while clock() < plan_end(plan):
        tick = path_tick(plan, clock())
        if tick != last:
            ch.set_tick(tick)
            say(f"{time.strftime('%H:%M:%S', time.gmtime(clock()))} tick {tick}")
            last = tick
        sleep(max(0.0, min(plan["step"], plan_end(plan) - clock())))


def wait_for_start(a, ch, clock, sleep, say):
    """Waits for the start, checking the storm is still on every CANCEL_CHECK
    seconds and once more at the start. Returns its SeasonJSON entry."""
    while True:
        s = find_storm(ch.season(), a.storm)
        left = (a.start or s["start"]) - clock()
        if left <= 0:
            return s
        say(f"waiting {int(left)} s for storm {a.storm} to start")
        sleep(min(left, CANCEL_CHECK))


def run(a, ch, clock=time.time, sleep=time.sleep, say=print, protect=lambda: None):
    """Runs (or resumes, or ends with --restore) the storm. Returns 0 when the
    price is back at the end, raises StormError when it could not be put back.
    `protect` is called before the final restore (main: ignore signals)."""
    path = a.state or default_state_path(a.storm, a.path)
    state = load_state(path)
    if state and (state.get("storm"), state.get("pool"), state.get("path")) != (a.storm, a.pool, a.path):
        raise StormError(f"{path} records storm {state.get('storm')} on {state.get('path')}, not this one")
    if state and state.get("status") == "done":
        say(f"storm {a.storm} already ran and its price was put back (state: {path})")
        return 0
    if a.restore:
        if not state:
            raise StormError(f"no recorded starting tick in {path}: nothing to put back")
        if not restore(ch, state, path, say):
            raise StormError(f"the price is not back at tick {state['base']}")
        state["status"] = "done"
        save_state(path, state)
        return 0

    if not state:
        s = wait_for_start(a, ch, clock, sleep, say)
        state = new_plan(a, s, clock(), ch.read_tick())
        save_state(path, state)  # before the first change, so a re-run can always put it back
        plan = state
        moves = abs(state["target"] - state["base"])
        txs = min(moves, a.duration // a.step + 1) + min(moves, a.recover // a.step + 1)
        say(f"storm {a.storm}: tick {state['base']} -> {state['target']} over {a.duration} s, hold {a.hold} s, "
            f"recover {a.recover} s; about {txs} transactions at {ch.fee} each (state: {path})")
    else:
        say(f"resuming storm {a.storm} from {path}: starting tick {state['base']}, target {state['target']}")
        plan = state
        try:
            find_storm(ch.season(), a.storm)
        except StormError as e:
            say(f"{e}; only putting the price back")
            plan = dict(state, start=0, duration=0, hold=0, recover=0)

    finished = False
    try:
        follow(ch, plan, clock, sleep, say)
        finished = True
    finally:
        protect()
        if not restore(ch, state, path, say):
            raise StormError(f"the price is not back at tick {state['base']}")
        if finished:
            state["status"] = "done"
            save_state(path, state)
    say("storm over")
    return 0


def main(argv=None):
    ap = argparse.ArgumentParser(description="Run an announced price storm (see the module doc).")
    for f in ("--rpc", "--chainid", "--keyhome", "--key", "--pool", "--path", "--season"):
        ap.add_argument(f, required=True)
    ap.add_argument("--storm", type=int, required=True, help="the id ScheduleStorm returned")
    ap.add_argument("--start", type=int, default=0, help="unix seconds; default: the storm's announced start")
    ap.add_argument("--duration", type=int, default=3600)
    ap.add_argument("--move", type=float, default=-0.40, help="relative price change of token0, e.g. -0.40")
    ap.add_argument("--hold", type=int, default=1800)
    ap.add_argument("--recover", type=int, default=3600)
    ap.add_argument("--step", type=int, default=60)
    ap.add_argument("--state", help="state file (default: storm-<id>-<pool>.json here)")
    ap.add_argument("--restore", action="store_true", help="put the recorded starting price back and stop")
    ap.add_argument("--gas-wanted", type=int, default=20_000_000)
    ap.add_argument("--gas-fee", help="per change, e.g. 20000ugnot (default: from the chain's gas price)")
    ap.add_argument("--gnokey", default=os.environ.get("DELOAN_GNOKEY", "gnokey"))
    a = ap.parse_args(argv)
    if not -0.95 <= a.move <= 3 or a.move == 0:
        ap.error("--move out of range")
    if min(a.duration, a.hold, a.recover) < 0 or a.step <= 0:
        ap.error("durations must not be negative and --step must be positive")
    if not POOL_PATH_RE.match(a.path):
        ap.error("--path must look like <token0>:<token1>:<fee>")

    def stop(signum, frame):
        raise Stop(f"signal {signum}")

    def protect():
        for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            signal.signal(sig, signal.SIG_IGN)  # a second signal must not cut the restore short

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGHUP, stop)
    try:
        return run(a, Chain(a), protect=protect)
    except (StormError, chain.RPCError) as e:
        print(f"STOP: {e}", file=sys.stderr)
        return 1
    except (KeyboardInterrupt, Stop):
        print("interrupted; any price change was put back. Run the same command to resume, or with --restore "
              "to end the storm.", file=sys.stderr)
        return 130


if __name__ == "__main__":
    sys.exit(main())
