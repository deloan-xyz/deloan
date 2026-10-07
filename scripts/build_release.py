#!/usr/bin/env python3
"""Build a deployable copy of Deloan for one deployer address.

Usage: build_release.py --deployer g1... --commit SHA --out DIR [--network mainnet|onyx]

- rewrites the placeholder namespace gno.land/{p,r}/deloan/... to
  gno.land/{p,r}/<deployer>/deloan/... in imports, gnomod.toml and links
- sets initialAdmin in r/markets/config.gno to the deployer
- drops _test.gno files and never copies test/stubs
- refuses to build if anything test-only or rehearsal-only survives
- refuses unless the checkout is clean and HEAD is exactly --commit (the
  audited commit), and unless the timelock constants are the real ones
- prints the sha256 of every output file, to compare with what is deployed

--network onyx builds a TESTNET release for a chain without GnoSwap: it adds
the stand-ins in testnet/ (price pool, halt switch, TGNS and TUSD tokens), points the
markets realm's two GnoSwap imports at them, and shortens the timelock to
10 minutes. A mainnet build refuses to contain any of that.

The output tree is then deployed with deploy_tree.py.
"""
import argparse, hashlib, os, re, shutil, subprocess, sys

PKGS = ["p/wmath", "p/feerate", "p/market", "p/tickprice", "r/markets"]
TESTNET_PKGS = ["testnet/pool", "testnet/halt", "testnet/tgns", "testnet/tusd", "testnet/tdln", "testnet/season"]
# Governance votes with a token: testnet builds use the TDLN stand-in; a
# mainnet build includes governance only when given the real token's key.
GOV_PKGS = ["r/founders", "r/gov"]
GOV_TOKEN_SRC = 'const govToken = "gno.land/r/deloan/testnet/tdln.TDLN"'
TESTNET_VOTING = "3600 // TESTNET BUILD ONLY (mainnet: 1 day minimum, 5 days at launch)"
GNOSWAP_POOL = "gno.land/r/gnoswap/pool"
GNOSWAP_HALT = "gno.land/r/gnoswap/halt/v1"
TESTNET_DELAY = "600 // TESTNET BUILD ONLY (mainnet: 24 h / 48 h)"
TEST_ADMIN = "g1v3jkcmmpdckkzerdd9h97h6lta047h6lffak4g"
FORBIDDEN = ["REHEARSAL", "StubSet", "testtokens", TEST_ADMIN]
ADDR_RE = re.compile(r"^g1[02-9ac-hj-np-z]{38}$")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--deployer", required=True)
    ap.add_argument("--out", required=True)
    ap.add_argument("--commit", required=True, help="the audited commit; HEAD must equal it")
    ap.add_argument("--network", choices=["mainnet", "onyx"], default="mainnet")
    ap.add_argument("--gov-token", help="mainnet: grc20reg key of the governance token; without it governance is left out")
    ap.add_argument("--no-gov", action="store_true", help="onyx: leave governance (founders, gov, TDLN) out")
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
    testnet = a.network != "mainnet"

    def ns(text):
        text = re.sub(r"gno\.land/([pr])/deloan/", rf"gno.land/\1/{a.deployer}/deloan/", text)
        return re.sub(r"\(/r/deloan/", f"(/r/{a.deployer}/deloan/", text)

    def testnet_rewrite(text):
        # Imports first, while still in the placeholder namespace.
        text = text.replace(f'"{GNOSWAP_HALT}"', '"gno.land/r/deloan/testnet/halt"')
        text = text.replace(f'"{GNOSWAP_POOL}"', '"gno.land/r/deloan/testnet/pool"')
        text = re.sub(r"^(\tMinDelay +int64 = ).*$", rf"\g<1>{TESTNET_DELAY}", text, flags=re.M)
        text = re.sub(r"^(\tLaunchDelay int64 = ).*$", rf"\g<1>{TESTNET_DELAY}", text, flags=re.M)
        text = re.sub(r"^(\t(?:LaunchVotingPeriod|MinVotingPeriod)\s+int64\s+= ).*$", rf"\g<1>{TESTNET_VOTING}", text, flags=re.M)
        return text

    if testnet and a.no_gov:
        pkgs = PKGS + [p for p in TESTNET_PKGS if p != "testnet/tdln"]
    elif testnet:
        pkgs = PKGS + TESTNET_PKGS + GOV_PKGS
    elif a.gov_token:
        if not re.match(r"^gno\.land/r/[a-z0-9_/]+\.[A-Za-z0-9]+$", a.gov_token):
            sys.exit(f"--gov-token must be a grc20reg key like gno.land/r/<ns>/<pkg>.<SYMBOL>: {a.gov_token}")
        if a.gov_token.startswith("gno.land/r/deloan/"):
            sys.exit("--gov-token must be the deployed token's real path, not the placeholder namespace")
        gov = open(os.path.join(src, "r/gov/gov.gno")).read()
        for name, value in (("LaunchNFTBps", "3000"), ("LaunchQuorumBps", "1000"), ("TokenFloorBps", "1000"),
                            ("LaunchVotingPeriod", "5 * 24 * 3600"), ("MinVotingPeriod", "24 * 3600"),
                            ("MaxVotingPeriod", "7 * 24 * 3600")):
            if not re.search(rf"^\t{name}\s+(?:u?int64)\s+= {re.escape(value)}\b", gov, re.M):
                sys.exit(f"refusing to build: {name} is not {value}")
        pkgs = PKGS + GOV_PKGS
    else:
        pkgs = PKGS
        print("note: governance left out (no --gov-token); the markets stay with the deployer key", file=sys.stderr)
    for pkg in pkgs:
        parts = pkg.split("/")
        kind, name = ("r", "/".join(parts)) if parts[0] == "testnet" else (parts[0], parts[1])
        dst = os.path.join(a.out, kind, a.deployer, "deloan", name)
        os.makedirs(dst)
        for f in sorted(os.listdir(os.path.join(src, pkg))):
            if f.endswith("_test.gno") or not (f.endswith(".gno") or f == "gnomod.toml"):
                continue
            text = open(os.path.join(src, pkg, f)).read()
            if testnet:
                text = testnet_rewrite(text)
            elif GOV_TOKEN_SRC in text:
                text = text.replace(GOV_TOKEN_SRC, f'const govToken = "{a.gov_token}"')
            text = ns(text).replace(TEST_ADMIN, a.deployer)
            open(os.path.join(dst, f), "w").write(text)

    forbidden = FORBIDDEN if testnet else FORBIDDEN + ["TESTNET", "/testnet/"]
    bad = []
    for root, _, files in os.walk(a.out):
        for f in files:
            text = open(os.path.join(root, f)).read()
            bad += [f"{os.path.join(root, f)}: {w}" for w in forbidden if w in text]
            if testnet and (f'"{GNOSWAP_POOL}"' in text or f'"{GNOSWAP_HALT}"' in text):
                bad.append(f"{os.path.join(root, f)}: GnoSwap import left in a testnet build")
            if "gno.land/p/deloan/" in text or "gno.land/r/deloan/" in text:
                bad.append(f"{os.path.join(root, f)}: placeholder namespace left")
    if bad:
        shutil.rmtree(a.out)
        sys.exit("refusing to build:\n  " + "\n  ".join(bad))
    n = len(pkgs)
    print(f"built {n} packages ({a.network}) for {a.deployer} from {head[:10]} in {a.out}")
    for root, _, files in sorted(os.walk(a.out)):
        for f in sorted(files):
            p = os.path.join(root, f)
            print(hashlib.sha256(open(p, "rb").read()).hexdigest(), os.path.relpath(p, a.out))


if __name__ == "__main__":
    main()
