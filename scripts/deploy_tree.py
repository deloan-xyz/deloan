#!/usr/bin/env python3
"""Deploy every gno package under one or more roots, in dependency order.

Usage: deploy_tree.py --remote tcp://HOST:PORT --chainid ID --home KEYHOME --key NAME ROOT...

Each package is a directory with a gnomod.toml. Imports between the packages
found are resolved into a topological order; packages already on chain are
skipped (packages are immutable, so a second addpkg would fail anyway). The
first failure stops the run and prints gnokey's full output. _test.gno and
filetests are never uploaded.

Reads the key password from the DELOAN_KEY_PASSWORD environment variable
(empty if unset) and never prints it.
"""
import argparse, os, re, shutil, subprocess, sys, tempfile, time

IMPORT_BLOCK_RE = re.compile(r'^import\s*\((.*?)\)', re.S | re.M)
IMPORT_LINE_RE = re.compile(r'^import\s+(?:[\w.]+\s+)?"([^"]+)"', re.M)
PATH_RE = re.compile(r'"(gno\.land/[pr]/[^"]+)"')


def a_gnokey():
    # Must be built from the SAME gno tree as the target chain: a mismatched
    # gnokey fails every tx with a misleading "signature verification failed".
    return os.environ.get("DELOAN_GNOKEY", "gnokey")


def module_path(d):
    for line in open(os.path.join(d, "gnomod.toml")):
        m = re.match(r'\s*module\s*=\s*"([^"]+)"', line)
        if m:
            return m.group(1)
    raise SystemExit(f"no module line in {d}/gnomod.toml")


def find_packages(roots):
    pkgs = {}
    for root in roots:
        for dirpath, dirnames, files in os.walk(root):
            dirnames[:] = [d for d in dirnames if d != "filetests"]
            if "gnomod.toml" in files:
                pkgs[module_path(dirpath)] = dirpath
    return pkgs


def imports(d):
    out = set()
    for f in os.listdir(d):
        if f.endswith(".gno") and not f.endswith("_test.gno") and "filetest" not in f:
            src = open(os.path.join(d, f)).read()
            for block in IMPORT_BLOCK_RE.findall(src):
                out |= set(PATH_RE.findall(block))
            out |= {p for p in IMPORT_LINE_RE.findall(src) if p.startswith("gno.land/")}
    return out


def topo(pkgs):
    deps = {p: {i for i in imports(d) if i in pkgs and i != p} for p, d in pkgs.items()}
    order, done, visiting = [], set(), set()

    def visit(p):
        if p in done:
            return
        if p in visiting:
            raise SystemExit(f"import cycle through {p}")
        visiting.add(p)
        for q in sorted(deps[p]):
            visit(q)
        visiting.discard(p)
        done.add(p)
        order.append(p)

    for p in sorted(pkgs):
        visit(p)
    return order


def on_chain(remote, path):
    r = subprocess.run([a_gnokey(), "query", "vm/qfile", "-data", path, "-remote", remote],
                       capture_output=True, text=True)
    return "not available" not in (r.stdout + r.stderr) and "data:" in r.stdout


def deploy(a, path, d):
    stage = tempfile.mkdtemp(prefix="deploy-")
    try:
        for f in os.listdir(d):
            src = os.path.join(d, f)
            if os.path.isfile(src) and (f == "gnomod.toml" or (f.endswith(".gno") and not f.endswith("_test.gno") and "filetest" not in f)):
                shutil.copy(src, stage)
        cmd = [a_gnokey(), "maketx", "addpkg", "-pkgdir", stage, "-pkgpath", path,
               "-gas-fee", a.gas_fee, "-gas-wanted", str(a.gas_wanted), "-broadcast",
               "-chainid", a.chainid, "-remote", a.remote, "-home", a.home,
               "-insecure-password-stdin", a.key]
        pw = os.environ.get("DELOAN_KEY_PASSWORD", "")
        r = subprocess.run(cmd, input=pw + "\n", capture_output=True, text=True)
        out = r.stdout + r.stderr
        ok = r.returncode == 0 and "OK!" in out
        gas = re.search(r"GAS USED:\s+(\d+)", out)
        return ok, out, gas.group(1) if gas else "?"
    finally:
        shutil.rmtree(stage)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--remote", required=True)
    ap.add_argument("--chainid", required=True)
    ap.add_argument("--home", required=True)
    ap.add_argument("--key", required=True)
    ap.add_argument("--gas-fee", default="10000000ugnot")
    ap.add_argument("--gas-wanted", type=int, default=500_000_000)
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("roots", nargs="+")
    a = ap.parse_args()

    pkgs = find_packages(a.roots)
    for path in topo(pkgs):
        if on_chain(a.remote, path):
            print(f"skip   {path} (already on chain)")
            continue
        if a.dry_run:
            print(f"would  {path}")
            continue
        for attempt in range(4):
            ok, out, gas = deploy(a, path, pkgs[path])
            # A tx sent right after the previous one can be signed with a stale
            # sequence number; that is the only failure worth retrying.
            if ok or "signature verification failed" not in out:
                break
            time.sleep(3)
        if not ok:
            print(f"FAIL   {path}\n{out}")
            sys.exit(1)
        print(f"ok     {path} gas={gas}")


if __name__ == "__main__":
    main()
