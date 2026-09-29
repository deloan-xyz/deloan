#!/usr/bin/env python3
"""Build a deployable copy of Deloan for one deployer address.

Usage: build_release.py --deployer g1... --commit SHA --out DIR

- rewrites the placeholder namespace gno.land/{p,r}/deloan/... to
  gno.land/{p,r}/<deployer>/deloan/... in imports, gnomod.toml and links
- sets initialAdmin in r/markets/config.gno to the deployer
- drops _test.gno files and never copies test/stubs
- refuses to build if anything test-only or rehearsal-only survives
- refuses unless the checkout is clean and HEAD is exactly --commit (the
  audited commit), and unless the timelock constants are the real ones
- prints the sha256 of every output file, to compare with what is deployed

The output tree is then deployed with deploy_tree.py.
"""
import argparse, hashlib, os, re, shutil, subprocess, sys

PKGS = ["p/wmath", "p/irm", "p/market", "p/tickprice", "r/markets"]
TEST_ADMIN = "g1v3jkv6tnw45hgttpv3kkjmjlta047h6l7h2m6v"
FORBIDDEN = ["REHEARSAL", "StubSet", "testtokens", TEST_ADMIN]
ADDR_RE = re.compile(r"^g1[02-9ac-hj-np-z]{38}$")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--deployer", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--commit", required=True, help="the audited commit; HEAD must equal it")
    a = ap.parse_args()
    if not ADDR_RE.match(a.deployer):
        sys.exit(f"not a g1 address: {a.deployer}")
    src = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    if os.path.exists(a.out):
        sys.exit(f"{a.out} exists; refusing to overwrite")
    git = lambda *args: subprocess.run(["git", "-C", src, *args], capture_output=True, text=True, check=True).stdout.strip()
    if git("status", "--porcelain"):
        sys.exit("refusing to build: the checkout has uncommitted changes")
    head = git("rev-parse", "HEAD")
    want = git("rev-parse", "--verify", a.commit + "^{commit}")
    if head != want:
        sys.exit(f"refusing to build: HEAD {head[:10]} is not the requested commit {want[:10]}")
    admin = open(os.path.join(src, "r/markets/admin.gno")).read()
    for name, value in (("MinDelay", "24 * 3600"), ("LaunchDelay", "48 * 3600"), ("MaxDelay", "30 * 24 * 3600")):
        if not re.search(rf"^\t{name}\s+int64 = {re.escape(value)}\s*$", admin, re.M):
            sys.exit(f"refusing to build: {name} is not {value}")

    def ns(text):
        text = re.sub(r"gno\.land/([pr])/deloan/", rf"gno.land/\1/{a.deployer}/deloan/", text)
        return re.sub(r"\(/r/deloan/", f"(/r/{a.deployer}/deloan/", text)

    for pkg in PKGS:
        kind, name = pkg.split("/")
        dst = os.path.join(a.out, kind, a.deployer, "deloan", name)
        os.makedirs(dst)
        for f in sorted(os.listdir(os.path.join(src, pkg))):
            if f.endswith("_test.gno") or not (f.endswith(".gno") or f == "gnomod.toml"):
                continue
            text = ns(open(os.path.join(src, pkg, f)).read())
            if pkg == "r/markets" and f == "config.gno":
                text = text.replace(TEST_ADMIN, a.deployer)
            open(os.path.join(dst, f), "w").write(text)

    bad = []
    for root, _, files in os.walk(a.out):
        for f in files:
            text = open(os.path.join(root, f)).read()
            bad += [f"{os.path.join(root, f)}: {w}" for w in FORBIDDEN if w in text]
            if "gno.land/p/deloan/" in text or "gno.land/r/deloan/" in text:
                bad.append(f"{os.path.join(root, f)}: placeholder namespace left")
    if bad:
        shutil.rmtree(a.out)
        sys.exit("refusing to build:\n  " + "\n  ".join(bad))
    print(f"built {len(PKGS)} packages for {a.deployer} from {head[:10]} in {a.out}")
    for root, _, files in sorted(os.walk(a.out)):
        for f in sorted(files):
            p = os.path.join(root, f)
            print(hashlib.sha256(open(p, "rb").read()).hexdigest(), os.path.relpath(p, a.out))


if __name__ == "__main__":
    main()
