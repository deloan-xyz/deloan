#!/usr/bin/env python3
"""setup-markets.sh against a stand-in gnokey (no chain, no keys, nothing
sent): action ids come from what the Queue calls return, are recorded in the
state file, and execute and handover act only on recorded ids; pools are
grown to the markets' observation floor; governance steps refuse on a build
without governance.

    python3 scripts/testnet/test_setup_markets.py
"""
import json, os, shutil, stat, subprocess, tempfile, unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "setup-markets.sh")
DEPLOYER = "g1cgvw7a8kvf32gncc87d5cf9289c3g052jmtf58"
GUARDIAN = "g1a8w8qnzhefrz7ty78cnt5uq77n4d2ahm4kngxz"
BASE = f"gno.land/r/{DEPLOYER}/deloan"
TGNS, TUSD, WUGNOT = f"{BASE}/testnet/tgns.TGNS", f"{BASE}/testnet/tusd.TUSD", "gno.land/r/gnoland/wugnot.wugnot"
POOLP, POOLU = f"{TGNS}:{WUGNOT}:3000", f"{TUSD}:{WUGNOT}:3000"

# Plays gnokey: list, query (gas price, qeval on the stand-in pool, qfile)
# and maketx call. The realm's queue already holds actions 1 to 6, so the
# markets get ids 7 to 10, not 1 to 4. FAKE_SAME_BLOCK=N: the first N price
# writes land in the same block as the last one and apply no cardinality rise.
FAKE_GNOKEY = r'''#!/usr/bin/env python3
import json, os, re, sys
path = os.environ["FAKE_STATE"]
st = json.load(open(path)) if os.path.exists(path) else {
    "next_action": 7, "next_market": 1, "queue": {}, "calls": [], "pools": {}, "writes": 0}
argv = sys.argv[1:]
def done(text, code=0):
    json.dump(st, open(path, "w"))
    print(text)
    sys.exit(code)
def flag(name):
    return argv[argv.index(name) + 1]
if argv[:1] == ["list"]:
    print("0. other (local) - addr: g1a8w8qnzhefrz7ty78cnt5uq77n4d2ahm4kngxz pub: gpub1x, path: <nil>")
    print("1. deloan-onyx (local) - addr: %s pub: gpub1y, path: <nil>" % os.environ["FAKE_DEPLOYER"])
    sys.exit(0)
if argv[:2] == ["query", "auth/gasprice"]:
    if os.environ.get("FAKE_NO_PRICE"):
        done("Error: connection refused", 1)
    done('height: 0\ndata: {\n  "gas": "1000",\n  "price": "1ugnot"\n}')
if argv[:2] == ["query", "vm/qfile"]:
    pkg = flag("-data")
    if os.environ.get("FAKE_GOV") and pkg.rsplit("/", 1)[-1] in ("gov", "founders"):
        done("height: 0\ndata: gnomod.toml\n" + pkg.rsplit("/", 1)[-1] + ".gno")
    done("Error: package %s is not available" % pkg, 1)
if argv[:2] == ["query", "vm/qeval"]:
    m = re.fullmatch(r'.*/testnet/pool\.(\w+)\("(.*)"\)', flag("-data"))
    fn, pool = m.group(1), st["pools"].get(m.group(2))
    if fn == "ExistsPoolPath":
        done("height: 0\ndata: (%s bool)" % ("true" if pool else "false"))
    if fn == "GetSlot0Tick":
        done("height: 0\ndata: (%d int32)\n(undefined)" % pool["tick"])
    if fn == "GetSlot0":
        if os.environ.get("FAKE_BAD_SLOT0"):
            done("height: 0\ndata: (nil gno.land/r/x/deloan/testnet/pool.Slot0)")
        done("height: 0\ndata: (struct{(%d uint16)} gno.land/r/x/deloan/testnet/pool.Slot0)" % pool["card"])
    done("Error: unexpected qeval", 3)
if argv[:2] != ["maketx", "call"]:
    print("unexpected: %r" % argv, file=sys.stderr)
    sys.exit(3)
sys.stdin.read()
opts, args, i = {}, [], 2
while i < len(argv):
    if argv[i] == "-args":
        args.append(argv[i + 1]); i += 2
    elif argv[i] in ("-broadcast", "-insecure-password-stdin"):
        i += 1
    elif argv[i].startswith("-"):
        opts[argv[i]] = argv[i + 1]; i += 2
    else:
        opts["key"] = argv[i]; i += 1
fn = opts["-func"]
st["calls"].append({"func": fn, "args": args, "fee": opts["-gas-fee"], "gas": opts["-gas-wanted"]})
if fn + " " + " ".join(args) == os.environ.get("FAKE_FAIL"):
    done("Data: action not ready\nError: transaction failed", 1)
result = ""
if fn == "CreatePool":
    if args[0] in st["pools"]:
        done("Data: testnet pool: exists\nError: transaction failed", 1)
    st["pools"][args[0]] = {"tick": int(args[1]), "card": 1, "next": 1}
elif fn == "IncreaseObservationCardinalityNext":
    t0, t1 = sorted(args[:2])
    p = st["pools"][t0 + ":" + t1 + ":" + args[2]]
    p["next"] = max(p["next"], int(args[3]))
elif fn == "SetTick":
    p = st["pools"][args[0]]
    st["writes"] += 1
    if st["writes"] > int(os.environ.get("FAKE_SAME_BLOCK", "0")):
        p["card"] = max(p["card"], p["next"])
    p["tick"] = int(args[1])
elif fn.startswith("Queue"):
    aid = st["next_action"]; st["next_action"] += 1
    st["queue"][str(aid)] = fn
    result = "" if os.environ.get("FAKE_NO_ID") else "(%d uint64)" % aid
elif fn == "Execute":
    if args[0] not in st["queue"]:
        done("Data: no such action\nError: transaction failed", 1)
    mid = 0
    if st["queue"].pop(args[0]) == "QueueCreateMarket":
        mid = st["next_market"]; st["next_market"] += 1
    result = "(%d uint64)" % mid
done(result + "\n\nOK!\nGAS WANTED: %s\nGAS USED:   30600000\nHEIGHT:     99\nEVENTS:     []\nTX HASH:    x" % opts["-gas-wanted"])
'''

MARKETS = ["tgns-gnot", "gnot-tgns", "tusd-gnot", "gnot-tusd"]


class SetupMarkets(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="setup-markets-test-")
        self.addCleanup(shutil.rmtree, self.dir)
        gk = os.path.join(self.dir, "gnokey")
        with open(gk, "w") as f:
            f.write(FAKE_GNOKEY)
        os.chmod(gk, os.stat(gk).st_mode | stat.S_IXUSR)
        self.state = os.path.join(self.dir, "ids.state")
        self.fake = os.path.join(self.dir, "fake.json")
        self.env = dict(os.environ, RPC="https://rpc.onyx.testnets.gno.land", CHAINID="onyx-1",
                        KEYHOME=os.path.join(self.dir, "nokeys"), KEY="deloan-onyx", DELOAN_GNOKEY=gk,
                        STATE=self.state, FAKE_STATE=self.fake, FAKE_DEPLOYER=DEPLOYER, POOL_WAIT="0")
        for k in ("GAS_FEE", "GAS_WANTED", "ACTIONS", "GUARDIAN", "FAKE_GOV", "FAKE_SAME_BLOCK"):
            self.env.pop(k, None)

    def run_script(self, cmd, **env):
        r = subprocess.run(["bash", SCRIPT, cmd], env=dict(self.env, **env), capture_output=True,
                           text=True, timeout=60, cwd=self.dir)
        return r.returncode, r.stdout + r.stderr

    def fake_state(self):
        if not os.path.exists(self.fake):
            return {"calls": [], "pools": {}}
        with open(self.fake) as f:
            return json.load(f)

    def calls(self, fn=None):
        return [c for c in self.fake_state()["calls"] if fn is None or c["func"] == fn]

    def recorded(self):
        with open(self.state) as f:
            return [line.split() for line in f if line.strip()]

    def test_pool_grows_the_cardinality_and_writes_the_price_again(self):
        code, out = self.run_script("pool")
        self.assertEqual(code, 0, out)
        seq = [(c["func"], c["args"]) for c in self.calls()]
        self.assertEqual(seq, [
            ("CreatePool", [POOLP, "-13905"]),
            ("IncreaseObservationCardinalityNext", [TGNS, WUGNOT, "3000", "660"]),
            ("SetTick", [POOLP, "-13905"]),
            ("CreatePool", [POOLU, "26594"]),
            ("IncreaseObservationCardinalityNext", [TUSD, WUGNOT, "3000", "660"]),
            ("SetTick", [POOLU, "26594"]),
        ])
        pools = self.fake_state()["pools"]
        self.assertEqual((pools[POOLP]["card"], pools[POOLU]["card"]), (660, 660))

    def test_pool_rerun_keeps_the_current_price(self):
        self.assertEqual(self.run_script("pool")[0], 0)
        n = len(self.calls())
        self.assertEqual(self.run_script("pool")[0], 0)  # both grown: nothing sent
        self.assertEqual(len(self.calls()), n)
        st = self.fake_state()
        st["pools"][POOLP].update(tick=-14000, card=1, next=1)  # e.g. made before cardinality mattered
        with open(self.fake, "w") as f:
            json.dump(st, f)
        code, out = self.run_script("pool")
        self.assertEqual(code, 0, out)
        self.assertEqual(len(self.calls("CreatePool")), 2)  # none after the first run
        self.assertEqual([(c["func"], c["args"][-1]) for c in self.calls()[n:]],
                         [("IncreaseObservationCardinalityNext", "660"), ("SetTick", "-14000")])

    def test_pool_write_in_the_same_block_is_retried(self):
        code, out = self.run_script("pool", FAKE_SAME_BLOCK="1")
        self.assertEqual(code, 0, out)
        self.assertEqual([c["args"][0] for c in self.calls("SetTick")], [POOLP, POOLP, POOLU])

    def test_pool_that_never_grows_stops(self):
        code, out = self.run_script("pool", FAKE_SAME_BLOCK="99")
        self.assertNotEqual(code, 0)
        self.assertIn("fewer than 660", out)
        self.assertEqual(self.calls("CreatePool")[-1]["args"][0], POOLP)  # stopped before the TUSD pool

    def test_unreadable_cardinality_stops_at_once(self):
        code, out = self.run_script("pool", FAKE_BAD_SLOT0="1")
        self.assertNotEqual(code, 0)
        self.assertIn("cannot read the observation cardinality", out)
        self.assertEqual(len(self.calls("SetTick")), 1)  # no blind retries

    def test_queue_records_the_returned_ids_and_min_debt(self):
        code, out = self.run_script("queue")
        self.assertEqual(code, 0, out)
        self.assertEqual(self.recorded(), [["queued", m, str(7 + i)] for i, m in enumerate(MARKETS)])
        queued = self.calls("QueueCreateMarket")
        self.assertEqual(len(queued), 4)
        for c, min_debt in zip(queued, ["40000000", "10000000", "1000000", "10000000"]):
            self.assertEqual(len(c["args"]), 20)          # minDebt added after the three caps
            self.assertEqual(c["args"][14], min_debt)
            self.assertLessEqual(int(min_debt), int(c["args"][12]))  # minDebt <= borrowCap
            self.assertEqual(c["args"][19], DEPLOYER)     # fee recipient
            self.assertEqual((c["gas"], c["fee"]), ("400000000", "400000ugnot"))  # 0.4 GNOT, not 2

    def test_execute_uses_only_recorded_ids(self):
        self.run_script("queue")
        code, out = self.run_script("execute")
        self.assertEqual(code, 0, out)
        self.assertEqual([c["args"] for c in self.calls("Execute")], [["7"], ["8"], ["9"], ["10"]])
        self.assertEqual(self.recorded()[4:], [["executed", m, str(i + 1)] for i, m in enumerate(MARKETS)])
        # Re-runs change nothing.
        self.assertEqual(self.run_script("queue")[0], 0)
        self.assertEqual(self.run_script("execute")[0], 0)
        self.assertEqual(len(self.calls("QueueCreateMarket")), 4)
        self.assertEqual(len(self.calls("Execute")), 4)

    def test_execute_without_recorded_ids_sends_nothing(self):
        code, out = self.run_script("execute")
        self.assertNotEqual(code, 0)
        self.assertIn("no action id recorded", out)
        self.assertEqual(self.calls("Execute"), [])

    def test_failed_execute_stops_and_resumes(self):
        self.run_script("queue")
        code, out = self.run_script("execute", FAKE_FAIL="Execute 9")
        self.assertNotEqual(code, 0)
        self.assertIn("did not execute", out)
        self.assertEqual([c["args"][0] for c in self.calls("Execute")], ["7", "8", "9"])
        self.assertEqual(len([r for r in self.recorded() if r[0] == "executed"]), 2)
        code, out = self.run_script("execute")
        self.assertEqual(code, 0, out)
        self.assertEqual([c["args"][0] for c in self.calls("Execute")], ["7", "8", "9", "9", "10"])

    def test_queue_without_a_returned_id_stops(self):
        code, out = self.run_script("queue", FAKE_NO_ID="1")
        self.assertNotEqual(code, 0)
        self.assertIn("returned no action id", out)
        self.assertEqual(len(self.calls("QueueCreateMarket")), 1)
        self.assertFalse(os.path.exists(self.state) and self.recorded())

    def test_fee_override_and_unreadable_price(self):
        code, out = self.run_script("queue", GAS_FEE="123ugnot")
        self.assertEqual(code, 0, out)
        self.assertEqual({c["fee"] for c in self.calls()}, {"123ugnot"})
        os.remove(self.state)
        code, out = self.run_script("queue", FAKE_NO_PRICE="1")
        self.assertNotEqual(code, 0)
        self.assertIn("cannot read the chain's gas price", out)
        self.assertEqual(len(self.calls("QueueCreateMarket")), 4)  # none more

    def test_governance_steps_refuse_without_governance(self):
        for cmd, env in (("handover-queue", {"GUARDIAN": GUARDIAN}), ("handover", {}),
                         ("allowlist", {"ALLOWLIST": "/dev/null"}), ("seal", {})):
            with self.subTest(cmd=cmd):
                code, out = self.run_script(cmd, **env)
                self.assertNotEqual(code, 0)
                self.assertIn("--no-gov", out)
                self.assertIn("nothing sent", out)
        self.assertEqual(self.calls(), [])

    def test_handover_uses_recorded_ids(self):
        gov = dict(FAKE_GOV="1")
        code, out = self.run_script("handover-queue", GUARDIAN=DEPLOYER, **gov)
        self.assertNotEqual(code, 0)
        self.assertIn("must not be the deployer", out)
        self.assertEqual(self.run_script("handover-queue", GUARDIAN=GUARDIAN, **gov)[0], 0)
        self.assertEqual(self.recorded(), [["queued", "guardian", "7"], ["queued", "owner", "8"]])
        code, out = self.run_script("handover", ACTIONS="1 2", **gov)
        self.assertNotEqual(code, 0)
        self.assertIn("ACTIONS is not read", out)
        self.assertEqual(self.run_script("handover", **gov)[0], 0)
        self.assertEqual([c["args"] for c in self.calls("Execute")], [["7"], ["8"]])
        self.assertEqual(len(self.calls("AcceptMarketsOwnership")), 1)


if __name__ == "__main__":
    unittest.main()
