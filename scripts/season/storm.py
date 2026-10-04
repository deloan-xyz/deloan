#!/usr/bin/env python3
"""Run a price storm on a testnet build's stand-in pool (owner key).

The price moves linearly from where it is to `--move` (e.g. -0.40 = token0
falls 40% against token1) over `--duration` seconds starting at `--start`,
holds for `--hold` seconds, then returns to the starting price over
`--recover` seconds so the markets are usable again. One SetTick per
`--step` seconds; the markets' TWAP then lags the move exactly as it would
on a real pool. Announce the storm on the season realm first
(ScheduleStorm) so players know it is coming.

  storm.py --rpc tcp://HOST:PORT --chainid onyx-1 --keyhome DIR --key NAME \
           --pool gno.land/r/<ns>/deloan/testnet/pool --path '<token0>:<token1>:3000' \
           --start 1790700000 --duration 3600 --move -0.40 --hold 1800 --recover 3600
"""
import argparse, math, os, re, subprocess, sys, time


def run(a, *args, capture=True):
    cmd = [a.gnokey, *args]
    return subprocess.run(cmd, input=os.environ.get("DELOAN_KEY_PASSWORD", "") + "\n", capture_output=capture, text=True)


def current_tick(a):
    out = run(a, "query", "vm/qeval", "-data", f'{a.pool}.GetSlot0Tick("{a.path}")', "-remote", a.rpc).stdout
    m = re.search(r"\((-?\d+) int32\)", out)
    if not m:
        sys.exit(f"cannot read tick: {out[-300:]}")
    return int(m.group(1))


def set_tick(a, tick):
    r = run(a, "maketx", "call", "-pkgpath", a.pool, "-func", "SetTick", "-args", a.path, "-args", str(tick),
            "-gas-fee", "1000000ugnot", "-gas-wanted", "20000000", "-broadcast", "-chainid", a.chainid,
            "-remote", a.rpc, "-home", a.keyhome, "-insecure-password-stdin", a.key)
    ok = "OK!" in r.stdout
    print(f"{time.strftime('%H:%M:%S', time.gmtime())} tick {tick} {'ok' if ok else 'FAILED ' + (r.stdout + r.stderr)[-200:]}", flush=True)


def main():
    ap = argparse.ArgumentParser()
    for f in ("--rpc", "--chainid", "--keyhome", "--key", "--pool", "--path"):
        ap.add_argument(f, required=True)
    ap.add_argument("--start", type=int, default=0, help="unix seconds; 0 = now")
    ap.add_argument("--duration", type=int, required=True)
    ap.add_argument("--move", type=float, required=True, help="relative price change of token0, e.g. -0.40")
    ap.add_argument("--hold", type=int, default=1800)
    ap.add_argument("--recover", type=int, default=3600)
    ap.add_argument("--step", type=int, default=60)
    ap.add_argument("--gnokey", default=os.environ.get("DELOAN_GNOKEY", "gnokey"))
    a = ap.parse_args()
    if not -0.95 <= a.move <= 3:
        sys.exit("--move out of range")

    start = a.start or int(time.time())
    if start > time.time():
        print(f"waiting {int(start - time.time())} s for the storm to start", flush=True)
        time.sleep(start - time.time())
    base = current_tick(a)
    target = base + round(math.log(1 + a.move) / math.log(1.0001))
    print(f"storm: tick {base} -> {target} over {a.duration} s, hold {a.hold} s, recover {a.recover} s", flush=True)

    def glide(frm, to, seconds):
        t0 = time.time()
        while True:
            f = min(1.0, (time.time() - t0) / seconds) if seconds else 1.0
            set_tick(a, round(frm + (to - frm) * f))
            if f >= 1.0:
                return
            time.sleep(a.step)

    glide(base, target, a.duration)
    time.sleep(a.hold)
    glide(target, base, a.recover)
    print("storm over", flush=True)


if __name__ == "__main__":
    main()
