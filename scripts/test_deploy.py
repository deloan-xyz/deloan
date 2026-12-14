#!/usr/bin/env python3
"""Offline checks for the release manifest and deploy_tree.py (no network,
no keys, nothing sent): a fake node stands in for the chain.

    python3 scripts/test_deploy.py
"""
import io, os, shutil, sys, tempfile, types, unittest
from contextlib import redirect_stdout

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import deploy_tree as dt  # noqa: E402
import release_manifest as rm  # noqa: E402

ONYX = rm.NETWORKS["onyx"]["deployer"]
MAIN = rm.NETWORKS["mainnet"]["deployer"]
OTHER = "g1a8w8qnzhefrz7ty78cnt5uq77n4d2ahm4kngxz"


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write(text)


def make_tree(root, deployer, testnet):
    """A small release: p/.../wmath, r/.../markets importing it and an
    outside package, and (testnet) r/.../testnet/pool."""
    base = f"gno.land/%s/{deployer}/deloan/%s"
    pkgs = [("p", "wmath", "package wmath\n\nfunc One() int { return 1 }\n", [])]
    if testnet:
        pkgs.append(("r", "testnet/pool", "package pool\n\n// TESTNET ONLY\nfunc Tick() int { return 0 }\n", []))
    imp = [base % ("p", "wmath"), "gno.land/p/nt/avl/v0"] + ([base % ("r", "testnet/pool")] if testnet else [])
    src = "package markets\n\nimport (\n" + "".join(f'\t"{i}"\n' for i in imp) + ")\n\nfunc F() {}\n"
    pkgs.append(("r", "markets", src, imp))
    for kind, name, code, _ in pkgs:
        d = os.path.join(root, kind, deployer, "deloan", name)
        write(os.path.join(d, "gnomod.toml"), f'module = "{base % (kind, name)}"\ngno = "0.9"\n')
        write(os.path.join(d, name.split("/")[-1] + ".gno"), code)
    return [base % (k, n) for k, n, _, _ in pkgs]


def stamped(gnomod, creator):
    return gnomod + f'\n[addpkg]\n  creator = "{creator}"\n  height = 1523241\n  max_deposit = "100000000ugnot"\n'


class FakeNode:
    """The chain as deploy_tree sees it. `approve` moves a parked package
    live (as the approval service would), stamping gnomod.toml."""

    def __init__(self, chain_id="onyx-1", balance=100_000_000, deployer=ONYX):
        self.chain = chain_id
        self.live = {"gno.land/p/nt/avl/v0": {"gnomod.toml": b'module = "gno.land/p/nt/avl/v0"\n', "tree.gno": b"x"}}
        self.parked = {}
        self.balances = {deployer: balance}
        self.deployer = deployer
        self.sent = []
        self.price = (1000, 1)

    def chain_id(self):
        return self.chain

    def package_files(self, path):
        return sorted(self.live[path]) if path in self.live else None

    def package_file(self, path, name):
        return self.live[path][name]

    def inert_paths(self, prefix):
        return sorted(p for p in self.parked if p.startswith(prefix))

    def package_meta(self, path):
        if path in self.live:
            return {"path": path, "status": "live"}
        if path in self.parked:
            return {"path": path, "status": "inert", "creator": self.deployer, "height": 7,
                    "reason": "waiting for a package approver to enable it", "pending": True}
        return {"path": path, "status": "absent"}

    def storage(self, path):
        return 1000, 100_000

    def gas_price(self):
        return self.price

    def param(self, key):
        return {"vm:p:storage_price": "100ugnot", "vm:p:syscla_pkgpath": ""}[key]

    def balance(self, addr):
        return self.balances.get(addr, 0)

    def eval_bool(self, expr):
        return True

    def park(self, path, d):
        files = {}
        for f in os.listdir(d):
            if rm.uploadable(f):
                with open(os.path.join(d, f), "rb") as fh:
                    files[f] = fh.read()
        files["gnomod.toml"] = stamped(files["gnomod.toml"].decode(), self.deployer).encode()
        self.parked[path] = files

    def approve(self, path):
        self.live[path] = self.parked.pop(path)


def args(root, **kw):
    a = dict(remote="https://rpc.onyx.testnets.gno.land", chainid="onyx-1", home="/nonexistent", key="deloan-onyx",
             gas_wanted=500_000_000, gas_fee=None, wait=60, poll=5, storage_factor=dt.STORAGE_FACTOR,
             resubmit_parked=False, rehearsal=False, dry_run=False, roots=[root])
    a.update(kw)
    return types.SimpleNamespace(**a)


class Clock:
    def __init__(self):
        self.t = 0.0
        self.on_sleep = None

    def __call__(self):
        return self.t

    def sleep(self, s):
        self.t += s
        if self.on_sleep:
            self.on_sleep()


class Manifest(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="deloan-test-")
        self.addCleanup(shutil.rmtree, self.root)

    def build(self, network, deployer=None, testnet=None):
        deployer = deployer or rm.NETWORKS[network]["deployer"]
        testnet = rm.NETWORKS[network]["testnet"] if testnet is None else testnet
        paths = make_tree(self.root, deployer, testnet)
        m = rm.make_manifest(self.root, network, deployer, "9ed44e5" + "0" * 33, "left out")
        rm.write_manifest(self.root, m)
        return m, paths

    def test_round_trip_and_deploy_order(self):
        m, paths = self.build("onyx")
        self.assertEqual(rm.check_tree(self.root, rm.load_manifest(self.root)), [])
        order = [p["path"] for p in m["packages"]]
        self.assertLess(order.index(paths[0]), order.index(paths[2]))  # wmath before markets
        self.assertLess(order.index(paths[1]), order.index(paths[2]))  # pool before markets
        self.assertTrue(m["testnet_standins"])
        self.assertEqual((m["chain_id"], m["remote"]), ("onyx-1", "https://rpc.onyx.testnets.gno.land"))

    def test_changed_extra_and_missing_files(self):
        m, _ = self.build("onyx")
        f = os.path.join(self.root, "p", ONYX, "deloan", "wmath", "wmath.gno")
        with open(f, "a") as fh:
            fh.write("// edited\n")
        write(os.path.join(self.root, "p", ONYX, "deloan", "wmath", "extra.gno"), "package wmath\n")
        os.remove(os.path.join(self.root, "r", ONYX, "deloan", "markets", "markets.gno"))
        bad = "\n".join(rm.check_tree(self.root, m))
        self.assertIn("changed since the build: p/%s/deloan/wmath/wmath.gno" % ONYX, bad)
        self.assertIn("not in the manifest: p/%s/deloan/wmath/extra.gno" % ONYX, bad)
        self.assertIn("missing on disk: r/%s/deloan/markets/markets.gno" % ONYX, bad)

    def test_testnet_build_refuses_mainnet(self):
        # The fifth pass slip: a testnet build made for the mainnet deployer,
        # labelled mainnet (hashes made to match).
        self.build("mainnet", testnet=True)
        bad = "\n".join(rm.check_tree(self.root, rm.load_manifest(self.root)))
        self.assertIn("testnet stand-ins and cannot go to mainnet", bad)
        self.assertIn("testnet marker", bad)
        # The same tree under another deployer but labelled mainnet.
        shutil.rmtree(self.root)
        os.makedirs(self.root)
        self.build("onyx")
        m = rm.make_manifest(self.root, "mainnet", OTHER, "0" * 40, "x")
        bad = "\n".join(rm.check_tree(self.root, m))
        self.assertIn("does not match network mainnet", bad)
        self.assertIn("testnet stand-ins and cannot go to mainnet", bad)

    def test_mainnet_build_refuses_testnet(self):
        self.build("onyx", deployer=ONYX, testnet=False)
        bad = "\n".join(rm.check_tree(self.root, rm.load_manifest(self.root)))
        self.assertIn("no testnet stand-ins", bad)
        shutil.rmtree(self.root)
        os.makedirs(self.root)
        self.build("mainnet")
        m = rm.make_manifest(self.root, "onyx", OTHER, "0" * 40, "x")
        bad = "\n".join(rm.check_tree(self.root, m))
        self.assertIn("no testnet stand-ins", bad)
        self.assertIn("does not match network onyx", bad)

    def test_package_outside_the_deployer_namespace(self):
        self.build("onyx", deployer=OTHER)
        m = rm.make_manifest(self.root, "onyx", OTHER, "0" * 40, "x")
        bad = "\n".join(rm.check_tree(self.root, m))
        self.assertIn("manifest deployer", bad)

    def test_target_checks(self):
        m, _ = self.build("onyx")
        ok = rm.check_target(m, "onyx-1", "https://rpc.onyx.testnets.gno.land:443/", "onyx-1", ONYX)
        self.assertEqual(ok, [])
        self.assertIn("--chainid", rm.check_target(m, "gnoland-1", m["remote"], "onyx-1", ONYX)[0])
        self.assertIn("--remote", rm.check_target(m, "onyx-1", "https://rpc.gno.land", "onyx-1", ONYX)[0])
        self.assertIn("reports chain id", rm.check_target(m, "onyx-1", m["remote"], "gnoland-1", ONYX)[0])
        self.assertIn("not this build's deployer", rm.check_target(m, "onyx-1", m["remote"], "onyx-1", OTHER)[0])

    def test_normalize_remote(self):
        self.assertEqual(rm.normalize_remote("HTTPS://RPC.gno.land:443/"), "https://rpc.gno.land")
        self.assertNotEqual(rm.normalize_remote("https://rpc.gno.land/x"), "https://rpc.gno.land")
        self.assertNotEqual(rm.normalize_remote("http://rpc.gno.land"), "https://rpc.gno.land")


class Pieces(unittest.TestCase):
    def test_key_list(self):
        out = ("0. other (local) - addr: %s pub: gpub1x, path: <nil>\n"
               "1. deloan-onyx (local) - addr: %s pub: gpub1y, path: <nil>\n") % (OTHER, ONYX)
        self.assertEqual(dt.parse_key_list(out, "deloan-onyx"), ONYX)
        self.assertEqual(dt.parse_key_list(out, ONYX), ONYX)
        with self.assertRaises(dt.DeployError):
            dt.parse_key_list(out, "deloan")
        with self.assertRaises(dt.DeployError):
            dt.parse_key_list("", "deloan-onyx")

    def test_fee_and_coins(self):
        self.assertEqual(dt.min_fee(500_000_000, (1000, 1)), 500_000)  # 0.5 GNOT
        self.assertEqual(dt.min_fee(1, (1000, 1)), 1)
        self.assertEqual(dt.min_fee(1500, (1000, 1)), 2)  # rounds up
        self.assertEqual(dt.parse_coins("100000000ugnot"), 100_000_000)
        self.assertEqual(dt.parse_coins("5foo,7ugnot"), 7)
        self.assertEqual(dt.parse_coins(""), 0)
        with self.assertRaises(dt.NodeError):
            dt.parse_coins("lots")

    def test_gnomod_stamp_is_ignored(self):
        mine = b'module = "gno.land/r/x/deloan/markets"\ngno = "0.9"\n'
        self.assertTrue(dt.gnomod_equal(mine, stamped(mine.decode(), ONYX).encode()))
        self.assertTrue(dt.gnomod_equal(mine, b'module = "gno.land/r/x/deloan/markets"\ngno = "0.9"\n\n[addpkg]\n  creator = "g1"\n'))
        self.assertFalse(dt.gnomod_equal(mine, b'module = "gno.land/r/x/deloan/other"\ngno = "0.9"\n'))
        self.assertFalse(dt.gnomod_equal(mine, b'module = "gno.land/r/x/deloan/markets"\ngno = "0.9"\nprivate = true\n'))
        self.assertFalse(dt.gnomod_equal(mine, b"not toml ["))

    def test_compare(self):
        root = tempfile.mkdtemp()
        self.addCleanup(shutil.rmtree, root)
        paths = make_tree(root, ONYX, True)
        pkgs = rm.find_packages([root])
        node = FakeNode()
        path = paths[0]
        node.park(path, pkgs[path])
        node.approve(path)
        self.assertEqual(dt.compare(node, path, pkgs[path]), [])
        node.live[path]["wmath.gno"] += b"// changed\n"
        self.assertEqual(dt.compare(node, path, pkgs[path]), ["wmath.gno: content differs"])
        node.live[path]["wmath_test.gno"] = b"package wmath\n"
        self.assertIn("wmath_test.gno: on chain, not in the build", dt.compare(node, path, pkgs[path]))
        del node.live[path]["gnomod.toml"]
        self.assertIn("gnomod.toml: missing on chain", dt.compare(node, path, pkgs[path]))


class Liveness(unittest.TestCase):
    def setUp(self):
        self.node, self.clock, self.log = FakeNode(), Clock(), []
        self.node.parked["gno.land/r/x/deloan/markets"] = {"gnomod.toml": b"", "m.gno": b""}

    def wait(self, wait=60):
        return dt.wait_live(self.node, "gno.land/r/x/deloan/markets", wait, 5, clock=self.clock,
                            sleep=self.clock.sleep, say=self.log.append)

    def test_goes_live_after_approval(self):
        polls = []

        def tick():
            polls.append(1)
            if len(polls) == 3:
                self.node.approve("gno.land/r/x/deloan/markets")
        self.clock.on_sleep = tick
        self.assertTrue(self.wait())
        self.assertEqual(len(polls), 3)
        self.assertIn("waiting for a package approver", self.log[0])

    def test_files_alone_are_not_live_while_listed_inert(self):
        # A live private package with a redeploy parked over it: qfile answers
        # but qinertpaths still lists it, so it is not "live" yet.
        self.node.live["gno.land/r/x/deloan/markets"] = {"gnomod.toml": b"", "m.gno": b""}
        self.assertFalse(self.wait(wait=20))

    def test_stays_parked_until_the_deadline(self):
        self.assertFalse(self.wait(wait=60))
        self.assertGreaterEqual(self.clock.t, 60)
        self.assertLess(self.clock.t, 70)

    def test_rejected_submission_stops(self):
        del self.node.parked["gno.land/r/x/deloan/markets"]
        with self.assertRaises(dt.DeployError):
            self.wait()

    def test_query_errors_keep_waiting(self):
        calls = []
        real = self.node.package_files

        def flaky(path):
            calls.append(path)
            if len(calls) < 3:
                raise dt.NodeError("timeout")
            return real(path)
        self.node.package_files = flaky
        self.clock.on_sleep = lambda: len(calls) >= 2 and self.node.approve("gno.land/r/x/deloan/markets")
        self.assertTrue(self.wait())


class Deploy(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp(prefix="deloan-test-")
        self.addCleanup(shutil.rmtree, self.root)
        self.paths = make_tree(self.root, ONYX, True)
        rm.write_manifest(self.root, rm.make_manifest(self.root, "onyx", ONYX, "a" * 40, "left out (--no-gov)"))
        self.pkgs = rm.find_packages([self.root])
        self.node = FakeNode()
        self.clock = Clock()
        self.clock.on_sleep = self.approve_all
        self.saved = dt.key_address
        dt.key_address = lambda home, key: ONYX
        self.addCleanup(setattr, dt, "key_address", self.saved)

    def approve_all(self):
        for p in list(self.node.parked):
            self.node.approve(p)

    def send(self, a, path, d, fee):
        for imp in rm.imports(d):
            self.assertTrue(dt.is_live(self.node, imp), f"{path} sent before its import {imp} was live")
        self.node.sent.append((path, fee))
        self.node.balances[ONYX] -= fee
        self.node.park(path, d)
        return "1", "2"

    def run_deploy(self, **kw):
        out = io.StringIO()
        with redirect_stdout(out):
            dt.deploy(args(self.root, **kw), self.node, clock=self.clock, sleep=self.clock.sleep, send=self.send)
        return out.getvalue()

    def test_one_at_a_time_in_order(self):
        out = self.run_deploy()
        order = [p["path"] for p in rm.load_manifest(self.root)["packages"]]
        self.assertEqual([p for p, _ in self.node.sent], order)
        self.assertTrue(all(fee == 500_000 for _, fee in self.node.sent))
        self.assertIn("expected cost", out)
        self.assertIn("done: all 3 packages live", out)

    def test_parked_package_stops_the_run(self):
        self.clock.on_sleep = None  # no approval ever comes
        with self.assertRaises(dt.DeployError) as e:
            self.run_deploy()
        self.assertIn("still not live", str(e.exception))
        self.assertEqual(len(self.node.sent), 1)  # nothing that imports it was sent

    def test_identical_live_package_is_skipped(self):
        first = self.paths[0]
        self.node.park(first, self.pkgs[first])
        self.node.approve(first)
        out = self.run_deploy()
        self.assertNotIn(first, [p for p, _ in self.node.sent])
        self.assertIn(f"live    {first} (identical to the build, skipped)", out)

    def test_different_live_package_stops(self):
        first = self.paths[0]
        self.node.park(first, self.pkgs[first])
        self.node.approve(first)
        self.node.live[first]["wmath.gno"] = b"package wmath\n// older build\n"
        with self.assertRaises(dt.DeployError) as e:
            self.run_deploy()
        self.assertIn(first, str(e.exception))
        self.assertIn("cannot be deployed again", str(e.exception))
        self.assertEqual(self.node.sent, [])

    def test_parked_from_an_earlier_run_is_waited_for(self):
        first = self.paths[0]
        self.node.park(first, self.pkgs[first])
        out = self.run_deploy()
        self.assertNotIn(first, [p for p, _ in self.node.sent])
        self.assertIn(f"parked  {first}", out)
        self.assertIn("done", out)

    def test_balance_too_low_sends_nothing(self):
        self.node.balances[ONYX] = 3_000_000
        with self.assertRaises(dt.DeployError) as e:
            self.run_deploy()
        self.assertIn("cannot cover the expected cost", str(e.exception))
        self.assertEqual(self.node.sent, [])

    def test_fee_below_the_chain_minimum(self):
        with self.assertRaises(dt.DeployError):
            self.run_deploy(gas_fee="1000ugnot")

    def test_outside_import_not_live(self):
        del self.node.live["gno.land/p/nt/avl/v0"]
        with self.assertRaises(dt.DeployError) as e:
            self.run_deploy()
        self.assertIn("gno.land/p/nt/avl/v0", str(e.exception))
        self.assertEqual(self.node.sent, [])

    def test_wrong_chain_key_or_remote(self):
        for kw, word in ((dict(chainid="gnoland-1"), "--chainid"), (dict(remote="https://rpc.gno.land"), "--remote")):
            with self.assertRaises(dt.DeployError) as e:
                self.run_deploy(**kw)
            self.assertIn(word, str(e.exception))
        dt.key_address = lambda home, key: OTHER
        with self.assertRaises(dt.DeployError) as e:
            self.run_deploy()
        self.assertIn("not this build's deployer", str(e.exception))
        self.node.chain = "gnoland-1"
        self.assertEqual(self.node.sent, [])

    def test_edited_tree_is_refused(self):
        with open(os.path.join(self.pkgs[self.paths[0]], "wmath.gno"), "a") as f:
            f.write("// not reviewed\n")
        with self.assertRaises(dt.DeployError) as e:
            self.run_deploy()
        self.assertIn("changed since the build", str(e.exception))

    def test_dry_run_sends_nothing(self):
        out = self.run_deploy(dry_run=True)
        self.assertIn("dry run: nothing sent", out)
        self.assertEqual(self.node.sent, [])

    def test_rehearsal_only_on_loopback_dev(self):
        a = args(self.root, rehearsal=True)
        self.assertEqual(len(dt.check_rehearsal(a)), 2)
        a = args(self.root, rehearsal=True, chainid="dev", remote="tcp://127.0.0.1:26857")
        self.assertEqual(dt.check_rehearsal(a), [])


if __name__ == "__main__":
    unittest.main()
