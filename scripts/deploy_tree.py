#!/usr/bin/env python3
"""Deploy a Deloan release, one package at a time, in dependency order.

  deploy_tree.py --remote https://rpc.onyx.testnets.gno.land --chainid onyx-1 \\
                 --home KEYHOME --key NAME BUILD_DIR [--dry-run]

BUILD_DIR is a tree written by build_release.py. Nothing is sent unless:
- every file on disk matches the build's manifest (deloan-release.json),
- --chainid, --remote and the chain id the node itself reports are those of
  the manifest's network (NETWORKS in release_manifest.py), and a build with
  testnet stand-ins only goes to a testnet, a build without them only to
  mainnet,
- the signing key's address (read with `gnokey list`) is the manifest's
  deployer,
- every package the build imports from outside is live on the chain.

gno.land runs the "inert" code submission policy: an addpkg is stored but is
not live until a package approver enables it, and a package submitted while
one of its imports is still parked stays parked for good. So packages go one
at a time: after each addpkg the script polls until the chain serves the
package (vm/qfile answers with its files and vm/qinertpaths no longer lists
it), and it never submits a package whose imports are not all live. A
package still parked after --wait seconds stops the run with what to do.

A package already live is compared with the build, file by file (the creator
stamp the chain adds to gnomod.toml aside): identical is skipped, different
stops the run naming the package, because a package path can never be
deployed again. A package parked by an earlier run is waited for, not sent
again (--resubmit-parked replaces it with this build). So a re-run after any
stop is safe.

Cost: each addpkg pays gas-wanted (default 500M) times the chain's minimum
gas price, unless --gas-fee is given; the chain then charges a storage
deposit per byte (vm param storage_price) when it enables the package. The
script prints the expected total (fees plus an estimated deposit) before
sending anything and refuses if the deployer's balance cannot cover it; the
real deposit of each package is printed once it is live.

  deploy_tree.py --rehearsal --remote tcp://127.0.0.1:PORT --chainid dev ... ROOT...

deploys any trees, without a manifest, to the private rehearsal chain only
(chain id dev on a loopback address).

Reads the key password from DELOAN_KEY_PASSWORD (empty if unset) and never
prints it. Every check is a read; only the addpkg transactions write.
"""
import argparse, base64, json, math, os, re, shutil, subprocess, sys, tempfile, time
import urllib.parse, urllib.request

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import release_manifest as rm  # noqa: E402

DEFAULT_GAS_WANTED = 500_000_000
# Source bytes are a poor predictor of realm bytes (the chain stores the
# package as objects, plus whatever init writes), so the estimate errs high;
# the chain's real charge is printed per package.
STORAGE_FACTOR = 3.0
STORAGE_OVERHEAD = 8192
MAX_RESPONSE = 32 << 20
SUBMIT_TIMEOUT = 300
LOOPBACK = {"127.0.0.1", "localhost", "::1"}


class DeployError(Exception):
    pass


class NodeError(Exception):
    pass


def gnokey():
    # Must be built from the SAME gno tree as the target chain: a mismatched
    # gnokey fails every tx with a misleading "signature verification failed".
    return os.environ.get("DELOAN_GNOKEY", "gnokey")


def http_base(remote):
    u = urllib.parse.urlsplit(remote)
    if u.scheme == "tcp":
        return f"http://{u.netloc}"
    if u.scheme in ("http", "https"):
        return f"{u.scheme}://{u.netloc}"
    raise DeployError(f"--remote {remote!r}: expected https://, http:// or tcp://")


def parse_coins(text, denom="ugnot"):
    """The amount of `denom` in a coin list such as "100ugnot,5foo"."""
    total = 0
    for part in (text or "").split(","):
        if not part.strip():
            continue
        m = re.fullmatch(r"\s*(\d+)([a-z][a-z0-9/]*)\s*", part)
        if not m:
            raise NodeError(f"unreadable coins {text!r}")
        if m.group(2) == denom:
            total += int(m.group(1))
    return total


def first_line(log):
    """The useful line of a node's error log (its message, not the stack)."""
    for l in log.splitlines():
        if " - " in l and "errors.go" in l:
            return l.split(" - ", 1)[1]
    lines = [l for l in log.splitlines() if l.strip() and not l.startswith("--=")]
    return lines[0] if lines else ""


class Node:
    """Read-only queries over a node's HTTP RPC."""

    def __init__(self, remote, timeout=30):
        self.base = http_base(remote)
        self.timeout = timeout

    def _get(self, url):
        try:
            with urllib.request.urlopen(url, timeout=self.timeout) as r:
                body = r.read(MAX_RESPONSE + 1)
        except (OSError, ValueError) as e:
            raise NodeError(f"{self.base}: {type(e).__name__}: {e}")
        if len(body) > MAX_RESPONSE:
            raise NodeError(f"{self.base}: answer larger than {MAX_RESPONSE} bytes")
        try:
            return json.loads(body)
        except ValueError:
            raise NodeError(f"{self.base}: answer is not JSON")

    def abci(self, path, data=b""):
        """(bytes, None) when the query answered, (None, (error type, log)) when it refused."""
        url = f"{self.base}/abci_query?path=%22{urllib.parse.quote(path, safe='/:')}%22"
        if data:
            url += "&data=0x" + data.hex()
        out = self._get(url)
        try:
            base = out["result"]["response"]["ResponseBase"]
        except (KeyError, TypeError):
            raise NodeError(f"{self.base}: unexpected answer to {path}: {str(out)[:200]}")
        if base.get("Error"):
            return None, (str((base["Error"] or {}).get("@type", "?")), str(base.get("Log") or ""))
        return base64.b64decode(base.get("Data") or ""), None

    def need(self, path, data=b""):
        d, err = self.abci(path, data)
        if err:
            raise NodeError(f"{path} {data.decode(errors='replace')}: {err[0]} {first_line(err[1])}")
        return d

    def chain_id(self):
        try:
            return self._get(f"{self.base}/status")["result"]["node_info"]["network"]
        except (KeyError, TypeError):
            raise NodeError(f"{self.base}/status: no chain id in the answer")

    def package_files(self, path):
        """The file names of the package live at `path`, or None if none is."""
        d, err = self.abci("vm/qfile", path.encode())
        if err:
            if "InvalidPackage" in err[0] or "is not available" in err[1]:
                return None
            raise NodeError(f"vm/qfile {path}: {err[0]} {first_line(err[1])}")
        names = [n for n in d.decode().split("\n") if n]
        return names or None

    def package_file(self, path, name):
        return self.need("vm/qfile", f"{path}/{name}".encode())

    def inert_paths(self, prefix):
        return [p for p in self.need("vm/qinertpaths", prefix.encode()).decode().split("\n") if p]

    def package_meta(self, path):
        """vm/qpkgmeta_json: {"status": live|inert|absent, "creator", "reason", ...}, or None."""
        d, err = self.abci("vm/qpkgmeta_json", path.encode())
        if err:
            return None
        try:
            return json.loads(d)
        except ValueError:
            return None

    def storage(self, path):
        m = re.match(r"storage: (\d+), deposit: (\d+)", self.need("vm/qstorage", path.encode()).decode())
        return (int(m.group(1)), int(m.group(2))) if m else None

    def gas_price(self):
        """(gas, ugnot): the chain's current minimum price, `ugnot` per `gas` units."""
        try:
            j = json.loads(self.need("auth/gasprice"))
            gas, ugnot = int(j["gas"]), parse_coins(j["price"])
        except (ValueError, KeyError, TypeError):
            raise NodeError("auth/gasprice: unreadable answer")
        if gas <= 0:
            raise NodeError("auth/gasprice: zero gas unit")
        return gas, ugnot

    def param(self, key):
        d = self.need(f"params/{key}")
        return json.loads(d) if d.strip() else ""

    def balance(self, addr):
        d = self.need(f"bank/balances/{addr}")
        return parse_coins(json.loads(d) if d.strip() else "")

    def eval_bool(self, expr):
        d = self.need("vm/qeval", expr.encode()).decode().strip()
        if d not in ("(true bool)", "(false bool)"):
            raise NodeError(f"{expr}: expected a bool, got {d[:100]!r}")
        return d == "(true bool)"


# ---- what is on chain ----

def is_live(node, path):
    """Served by the chain: qfile answers with files and nothing is parked at the path."""
    return bool(node.package_files(path)) and path not in node.inert_paths(path)


def status(node, path):
    """'live', 'parked' or 'absent'."""
    if node.package_files(path):
        return "live"
    return "parked" if path in node.inert_paths(path) else "absent"


def gnomod_equal(local, chain):
    """gnomod.toml as built against the chain's copy, without the [addpkg]
    section (creator, height, max_deposit) that the chain stamps on deploy."""
    import tomllib
    try:
        a, b = tomllib.loads(local.decode()), tomllib.loads(chain.decode())
    except (ValueError, UnicodeDecodeError):
        return False
    a.pop("addpkg", None)
    b.pop("addpkg", None)
    return a == b


def compare(node, path, d):
    """Differences between the package live at `path` and the build in `d`
    (an empty list means identical)."""
    local = sorted(f for f in os.listdir(d) if rm.uploadable(f))
    remote = node.package_files(path) or []
    diffs = [f"{f}: missing on chain" for f in local if f not in remote]
    diffs += [f"{f}: on chain, not in the build" for f in remote if f not in local]
    for f in local:
        if f not in remote:
            continue
        with open(os.path.join(d, f), "rb") as fh:
            mine = fh.read()
        theirs = node.package_file(path, f)
        same = gnomod_equal(mine, theirs) if f == "gnomod.toml" else mine == theirs
        if not same:
            diffs.append(f"{f}: content differs")
    return diffs


def wait_live(node, path, wait, interval, clock=time.monotonic, sleep=time.sleep, say=print):
    """Poll until `path` is live. True once it is, False if `wait` seconds pass
    first. Raises if the chain stops holding it at all (an approver rejected
    it), seen three polls in a row so one lagging node cannot cause it."""
    deadline = clock() + wait
    told, absent, errors = None, 0, 0
    while True:
        try:
            if is_live(node, path):
                return True
            meta = node.package_meta(path) or {}
            absent = absent + 1 if meta.get("status") == "absent" else 0
            if absent >= 3:
                raise DeployError(f"{path} is neither live nor parked any more: the submission was rejected "
                                  "or never stored; nothing that imports it was sent")
            if meta.get("reason") and meta["reason"] != told:
                say(f"        chain: {meta['reason']}")
                told = meta["reason"]
        except NodeError as e:
            errors += 1
            if errors in (1, 10, 100):
                say(f"        (query failed, still waiting: {e})")
        if clock() >= deadline:
            return False
        sleep(interval)


# ---- the key ----

def key_address(home, key):
    """The address of `key` in the keybase at `home`, from `gnokey list`
    (names and public data only: no password is asked, nothing secret is shown)."""
    try:
        r = subprocess.run([gnokey(), "list", "-home", home], capture_output=True, text=True, timeout=60)
    except (OSError, subprocess.TimeoutExpired) as e:
        raise DeployError(f"gnokey list failed: {type(e).__name__}")
    return parse_key_list(r.stdout, key)


def parse_key_list(text, key):
    found = None
    for name, addr in re.findall(r"^\d+\. (\S+) \([^)]*\) - addr: (g1[0-9a-z]+)", text, re.M):
        if key in (name, addr):
            if found and found != addr:
                raise DeployError(f"two keys match {key!r}")
            found = addr
    if not found:
        raise DeployError(f"no key {key!r} in that keybase")
    return found


# ---- cost ----

def min_fee(gas_wanted, price):
    """The smallest fee the chain accepts for `gas_wanted` at price (gas, ugnot)."""
    gas, ugnot = price
    return max(1, -(-gas_wanted * ugnot // gas))


def source_bytes(d):
    return sum(os.path.getsize(os.path.join(d, f)) for f in os.listdir(d) if rm.uploadable(f))


def deposit_estimate(d, storage_price, factor=STORAGE_FACTOR, overhead=STORAGE_OVERHEAD):
    return (math.ceil(source_bytes(d) * factor) + overhead) * storage_price


def plan_cost(plan, pkgs, fee, storage_price, factor):
    """[(path, fee, deposit)] for every package still to pay for: a fee for
    each one to be sent, a deposit for each one not live yet."""
    rows = []
    for path, st in plan:
        if st == "live":
            continue
        rows.append((path, fee if st == "absent" else 0, deposit_estimate(pkgs[path], storage_price, factor)))
    return rows


def gnot(ugnot):
    return f"{ugnot / 1e6:,.3f} GNOT"


# ---- sending ----

def submit(a, path, d, fee):
    """One addpkg. Returns (gas used, height) or raises DeployError."""
    stage = tempfile.mkdtemp(prefix="deploy-")
    try:
        for f in sorted(os.listdir(d)):
            if os.path.isfile(os.path.join(d, f)) and rm.uploadable(f):
                shutil.copy(os.path.join(d, f), stage)
        cmd = [gnokey(), "maketx", "addpkg", "-pkgdir", stage, "-pkgpath", path,
               "-gas-fee", f"{fee}ugnot", "-gas-wanted", str(a.gas_wanted), "-broadcast",
               "-chainid", a.chainid, "-remote", a.remote, "-home", a.home,
               "-insecure-password-stdin", a.key]
        pw = os.environ.get("DELOAN_KEY_PASSWORD", "")
        for _ in range(4):
            try:
                r = subprocess.run(cmd, input=pw + "\n", capture_output=True, text=True, timeout=SUBMIT_TIMEOUT)
            except subprocess.TimeoutExpired:
                raise DeployError(f"gnokey did not return within {SUBMIT_TIMEOUT} s for {path}; it may or may "
                                  "not have been sent. Re-run: a parked or live package is detected.")
            out = r.stdout + r.stderr
            ok = r.returncode == 0 and re.search(r"^OK!$", out, re.M) is not None
            # A tx sent right after the previous one can be signed with a stale
            # sequence number; that is the only failure worth retrying.
            if ok or "signature verification failed" not in out:
                break
            time.sleep(3)
        if not ok:
            raise DeployError(f"addpkg {path} failed:\n{out}")
        gas = re.search(r"GAS USED:\s+(\d+)", out)
        height = re.search(r"HEIGHT:\s+(\d+)", out)
        return (gas.group(1) if gas else "?"), (height.group(1) if height else "?")
    finally:
        shutil.rmtree(stage)


# ---- checks before anything is sent ----

def check_rehearsal(a):
    host = urllib.parse.urlsplit(a.remote).hostname or ""
    bad = []
    if a.chainid != "dev":
        bad.append(f"--rehearsal is for the private rehearsal chain (chain id dev), not {a.chainid!r}")
    if host not in LOOPBACK:
        bad.append(f"--rehearsal only talks to a loopback node, not {a.remote!r}")
    return bad


def preflight(a, node, out=print):
    """What must hold before the first transaction. Returns (packages
    {path: dir}, deploy order, deployer address)."""
    if a.rehearsal:
        bad = check_rehearsal(a)
        if bad:
            raise DeployError("refusing:\n  " + "\n  ".join(bad))
        pkgs = rm.find_packages(a.roots)
        deployer = key_address(a.home, a.key)
        if node.chain_id() != "dev":
            raise DeployError(f"refusing: the node at {a.remote} is not the rehearsal chain (chain id dev)")
        return pkgs, rm.topo(pkgs), deployer
    if len(a.roots) != 1:
        raise DeployError("give exactly one build directory (written by build_release.py)")
    root = a.roots[0]
    m = rm.load_manifest(root)
    bad = rm.check_tree(root, m)
    if bad:
        raise DeployError("refusing: the tree does not match its manifest:\n  " + "\n  ".join(bad))
    deployer = key_address(a.home, a.key)
    bad = rm.check_target(m, a.chainid, a.remote, node.chain_id(), deployer)
    if bad:
        raise DeployError("refusing:\n  " + "\n  ".join(bad))
    out(f"build: {m['network']} ({m['chain_id']}), deployer {m['deployer']}, commit {m['commit'][:10]}, "
        f"{len(m['packages'])} packages, governance {m.get('governance')}; files match the manifest")
    return rm.find_packages([root]), [p["path"] for p in m["packages"]], deployer


def external_imports(pkgs):
    return sorted({i for d in pkgs.values() for i in rm.imports(d)} - set(pkgs))


def deploy(a, node, out=print, clock=time.monotonic, sleep=time.sleep, send=submit):
    pkgs, order, deployer = preflight(a, node, out)

    missing = [i for i in external_imports(pkgs) if not is_live(node, i)]
    if missing:
        raise DeployError("refusing: imported packages are not live on this chain: " + ", ".join(missing))
    cla = node.param("vm:p:syscla_pkgpath")
    if cla:
        try:
            signed = node.eval_bool(f'{cla}.HasValidSignature("{deployer}")')
        except NodeError:
            signed = True  # no CLA realm deployed: the chain skips the check too
        if not signed:
            raise DeployError(f"refusing: {deployer} has not signed the CLA at {cla}; addpkg would fail")

    price = node.gas_price()
    floor = min_fee(a.gas_wanted, price)
    fee = floor if a.gas_fee is None else parse_coins(a.gas_fee)
    if fee < floor:
        raise DeployError(f"refusing: --gas-fee {fee}ugnot is below the chain's minimum for "
                          f"{a.gas_wanted} gas ({floor}ugnot at {price[1]}ugnot per {price[0]} gas)")
    storage_price = parse_coins(node.param("vm:p:storage_price"))

    plan = [(p, status(node, p)) for p in order]
    rows = {r[0]: r for r in plan_cost(plan, pkgs, fee, storage_price, a.storage_factor)}
    total = sum(f + d for _, f, d in rows.values())
    balance = node.balance(deployer)
    out(f"fee per addpkg: {fee}ugnot ({a.gas_wanted} gas at {price[1]}ugnot per {price[0]} gas); "
        f"storage: {storage_price}ugnot a byte, charged when the chain enables a package")
    for p, st in plan:
        cost = f"  fee {gnot(rows[p][1])}, deposit about {gnot(rows[p][2])}" if p in rows else ""
        out(f"  {st:<7} {p}{cost}")
    out(f"expected cost: {gnot(total)} (fees {gnot(sum(r[1] for r in rows.values()))}, estimated deposits "
        f"{gnot(sum(r[2] for r in rows.values()))} at {a.storage_factor} x source bytes + {STORAGE_OVERHEAD} "
        f"bytes a package); balance of {deployer}: {gnot(balance)}")
    if total > balance:
        raise DeployError(f"refusing: the balance cannot cover the expected cost (short by {gnot(total - balance)}); "
                          "fund the deployer, or lower --storage-factor if the estimate is known to be high")
    if a.dry_run:
        out("dry run: nothing sent")
        return

    sent = 0
    for path, _ in plan:
        st = status(node, path)
        if st == "live":
            diffs = compare(node, path, pkgs[path])
            if diffs:
                raise DeployError(f"{path} is already on chain with different content, and a package path "
                                  "cannot be deployed again:\n  " + "\n  ".join(diffs))
            out(f"live    {path} (identical to the build, skipped)")
            continue
        if st == "parked":
            meta = node.package_meta(path) or {}
            if meta.get("creator") and meta["creator"] != deployer:
                raise DeployError(f"{path} is parked by {meta['creator']}, not by {deployer}")
            if not a.resubmit_parked:
                out(f"parked  {path} (sent earlier, height {meta.get('height', '?')}); waiting for approval, "
                    "not sending it again (--resubmit-parked replaces it with this build)")
        if st == "absent" or a.resubmit_parked:
            not_live = [i for i in sorted(rm.imports(pkgs[path])) if not is_live(node, i)]
            if not_live:
                raise DeployError(f"refusing to send {path}: its imports are not all live: " + ", ".join(not_live))
            need = fee + deposit_estimate(pkgs[path], storage_price, a.storage_factor)
            balance = node.balance(deployer)
            if balance < need:
                raise DeployError(f"refusing to send {path}: balance {gnot(balance)} is below its fee plus "
                                  f"estimated deposit ({gnot(need)})")
            gas, height = send(a, path, pkgs[path], fee)
            sent += 1
            out(f"sent    {path} gas={gas} height={height}; parked until approved, waiting up to {a.wait} s")
        t0 = clock()
        if not wait_live(node, path, a.wait, a.poll, clock=clock, sleep=sleep, say=out):
            raise DeployError(
                f"{path} is still not live after {a.wait} s, so nothing that imports it was sent.\n"
                "Re-run the same command later: live packages are compared and skipped, and this one is "
                "waited for again. If it never goes live, ask the package approvers about it.")
        diffs = compare(node, path, pkgs[path])
        if diffs:
            raise DeployError(f"{path} went live with content that differs from the build:\n  " + "\n  ".join(diffs))
        used = node.storage(path)
        charged = f"storage {used[0]} bytes, deposit {gnot(used[1])}" if used else "storage unknown"
        out(f"live    {path} after {clock() - t0:.0f} s; {charged}; balance {gnot(node.balance(deployer))}")
    out(f"done: all {len(order)} packages live and identical to the build ({sent} sent by this run)")


def main(argv=None):
    ap = argparse.ArgumentParser(description="Deploy a Deloan release one package at a time (see the module doc).")
    ap.add_argument("--remote", required=True)
    ap.add_argument("--chainid", required=True)
    ap.add_argument("--home", required=True)
    ap.add_argument("--key", required=True)
    ap.add_argument("--gas-wanted", type=int, default=DEFAULT_GAS_WANTED)
    ap.add_argument("--gas-fee", help="per addpkg, e.g. 500000ugnot (default: gas-wanted at the chain's minimum price)")
    ap.add_argument("--wait", type=int, default=1800, help="seconds to wait for each package to go live")
    ap.add_argument("--poll", type=int, default=15, help="seconds between liveness checks")
    ap.add_argument("--storage-factor", type=float, default=STORAGE_FACTOR,
                    help="estimated stored bytes per source byte, for the cost check")
    ap.add_argument("--resubmit-parked", action="store_true",
                    help="send a package again when an earlier submission of it is still parked")
    ap.add_argument("--rehearsal", action="store_true",
                    help="private rehearsal chain: no manifest, chain id dev, loopback only")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("roots", nargs="+")
    a = ap.parse_args(argv)
    try:
        deploy(a, Node(a.remote))
    except (DeployError, NodeError) as e:
        print(f"STOP: {e}", file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        print("interrupted: re-run the same command to continue (live packages are compared, parked ones "
              "waited for)", file=sys.stderr)
        return 130
    return 0


if __name__ == "__main__":
    sys.exit(main())
