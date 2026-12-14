"""Shared by build_release.py and deploy_tree.py.

- NETWORKS ties each network to one chain id, one public RPC and one deployer
  address, so a build made for one network cannot be deployed to another or
  under another key (fifth pass V21).
- The release manifest: build_release.py writes it into the output directory
  (network, chain id, deployer, commit, the packages in deploy order and the
  sha256 of every file) and deploy_tree.py refuses to deploy unless the files
  on disk, the chain it is pointed at and the signing key all match it.
- Package discovery and the dependency order, used by both.
"""
import hashlib, json, os, re, urllib.parse

MANIFEST = "deloan-release.json"
FORMAT = 1
ADDR_RE = re.compile(r"^g1[02-9ac-hj-np-z]{38}$")

# Changing a deployer here is a reviewed code change, on purpose: a build for
# the wrong key would occupy the real package paths for good. Mainnet and onyx
# use the same key, so the package paths are the same on both chains; a
# testnet build still cannot go to mainnet (chain id, stand-ins and testnet
# markers are checked).
NETWORKS = {
    "mainnet": {"chain_id": "gnoland-1", "remote": "https://rpc.gno.land",
                "deployer": "g1cgvw7a8kvf32gncc87d5cf9289c3g052jmtf58", "testnet": False},
    "onyx": {"chain_id": "onyx-1", "remote": "https://rpc.onyx.testnets.gno.land",
             "deployer": "g1cgvw7a8kvf32gncc87d5cf9289c3g052jmtf58", "testnet": True},
}

IMPORT_BLOCK_RE = re.compile(r'^import\s*\((.*?)\)', re.S | re.M)
IMPORT_LINE_RE = re.compile(r'^import\s+(?:[\w.]+\s+)?"([^"]+)"', re.M)
PATH_RE = re.compile(r'"(gno\.land/[pr]/[^"]+)"')
TESTNET_MARKERS = ("TESTNET", "/testnet/")


def uploadable(name):
    """The files a deploy uploads: gnomod.toml and non-test .gno sources."""
    return name == "gnomod.toml" or (name.endswith(".gno") and not name.endswith("_test.gno")
                                     and "filetest" not in name)


def module_path(d):
    with open(os.path.join(d, "gnomod.toml")) as f:
        for line in f:
            m = re.match(r'\s*module\s*=\s*"([^"]+)"', line)
            if m:
                return m.group(1)
    raise SystemExit(f"no module line in {d}/gnomod.toml")


def find_packages(roots):
    """{module path: directory} for every directory holding a gnomod.toml."""
    pkgs = {}
    for root in roots:
        for dirpath, dirnames, files in os.walk(root):
            dirnames[:] = sorted(d for d in dirnames if d != "filetests")
            if "gnomod.toml" in files:
                path = module_path(dirpath)
                if path in pkgs:
                    raise SystemExit(f"two directories declare {path}: {pkgs[path]} and {dirpath}")
                pkgs[path] = dirpath
    return pkgs


def imports(d):
    """Every gno.land import of the package's uploaded sources."""
    out = set()
    for f in sorted(os.listdir(d)):
        if f.endswith(".gno") and uploadable(f):
            with open(os.path.join(d, f)) as fh:
                src = fh.read()
            for block in IMPORT_BLOCK_RE.findall(src):
                out |= set(PATH_RE.findall(block))
            out |= {p for p in IMPORT_LINE_RE.findall(src) if p.startswith("gno.land/")}
    return out


def topo(pkgs):
    """The packages in dependency order (imports first), ties by path."""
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


def sha256_file(path):
    with open(path, "rb") as f:
        return hashlib.sha256(f.read()).hexdigest()


def tree_files(root):
    """{relative path: sha256} for every file under root except the manifest.
    Symbolic links are reported as such (a release tree never has any)."""
    out = {}
    for dirpath, dirnames, files in os.walk(root):
        dirnames.sort()
        for d in dirnames:
            if os.path.islink(os.path.join(dirpath, d)):
                out[os.path.relpath(os.path.join(dirpath, d), root)] = "symlink"
        for f in sorted(files):
            p = os.path.join(dirpath, f)
            rel = os.path.relpath(p, root)
            if rel == MANIFEST:
                continue
            out[rel] = "symlink" if os.path.islink(p) else sha256_file(p)
    return out


def normalize_remote(url):
    """scheme://host[:port] in lower case, without a default port or trailing slash."""
    u = urllib.parse.urlsplit(url.strip())
    scheme, host = u.scheme.lower(), (u.hostname or "").lower()
    port = u.port
    if (scheme, port) in (("https", 443), ("http", 80)):
        port = None
    if u.path.strip("/") or u.query or u.fragment or u.username:
        return url.strip()  # never equal to a table entry
    return f"{scheme}://{host}" + (f":{port}" if port else "")


def is_testnet_path(path):
    return "/deloan/testnet/" in path


def package_dir(path):
    """Where build_release.py puts a package: its path without gno.land/."""
    return path[len("gno.land/"):]


def make_manifest(root, network, deployer, commit, governance):
    net = NETWORKS[network]
    pkgs = find_packages([root])
    order = topo(pkgs)
    files = tree_files(root)
    packages = []
    for path in order:
        rel = os.path.relpath(pkgs[path], root)
        own = {os.path.basename(k): v for k, v in files.items() if os.path.dirname(k) == rel}
        packages.append({"path": path, "dir": rel, "files": dict(sorted(own.items()))})
    return {
        "format": FORMAT,
        "network": network,
        "chain_id": net["chain_id"],
        "remote": net["remote"],
        "deployer": deployer,
        "commit": commit,
        "governance": governance,
        "testnet_standins": any(is_testnet_path(p) for p in order),
        "packages": packages,
    }


def write_manifest(root, manifest):
    path = os.path.join(root, MANIFEST)
    with open(path, "w") as f:
        json.dump(manifest, f, indent=2)
        f.write("\n")
    return path


def load_manifest(root):
    path = os.path.join(root, MANIFEST)
    try:
        with open(path) as f:
            return json.load(f)
    except FileNotFoundError:
        raise SystemExit(f"no {MANIFEST} in {root}: deploy only a tree written by build_release.py "
                         "(--rehearsal is for the private rehearsal chain only)")
    except ValueError as e:
        raise SystemExit(f"{path} is not valid JSON: {e}")


def check_tree(root, m):
    """Problems that make the tree on disk unfit to deploy as manifest `m`;
    an empty list means the files are exactly the release that was built."""
    bad = []
    if m.get("format") != FORMAT:
        return [f"manifest format {m.get('format')!r}, expected {FORMAT}"]
    net = NETWORKS.get(m.get("network"))
    if not net:
        return [f"unknown network {m.get('network')!r} in the manifest"]
    deployer = m.get("deployer", "")
    for k in ("chain_id", "remote", "deployer"):
        if m.get(k) != net[k]:
            bad.append(f"manifest {k} {m.get(k)!r} does not match network {m['network']} ({net[k]})")
    if not ADDR_RE.match(deployer):
        bad.append(f"manifest deployer {deployer!r} is not a g1 address")
    want_files, order = {}, []
    path_re = re.compile(r"^gno\.land/[pr]/" + re.escape(deployer) + r"/deloan/[a-z0-9_]+(/[a-z0-9_]+)*$")
    for p in m.get("packages") or []:
        path, d = p.get("path", ""), p.get("dir", "")
        order.append(path)
        if not path_re.match(path):
            bad.append(f"{path!r} is not under the deployer's namespace gno.land/{{p,r}}/{deployer}/deloan/")
        if d != package_dir(path):
            bad.append(f"{path}: directory {d!r} is not {package_dir(path)!r}")
        for name, digest in (p.get("files") or {}).items():
            want_files[os.path.join(d, name)] = digest
    if not order:
        bad.append("the manifest lists no packages")
    have_files = tree_files(root)
    files_bad = [f"missing on disk: {rel}" for rel in sorted(set(want_files) - set(have_files))]
    files_bad += [f"not in the manifest: {rel}" for rel in sorted(set(have_files) - set(want_files))]
    files_bad += [f"changed since the build: {rel}" for rel in sorted(set(want_files) & set(have_files))
                  if want_files[rel] != have_files[rel]]
    if files_bad:
        return bad + files_bad
    pkgs = find_packages([root])
    if set(pkgs) != set(order):
        bad.append(f"packages on disk {sorted(pkgs)} differ from the manifest {sorted(order)}")
        return bad
    if topo(pkgs) != order:
        bad.append("the manifest's package order is not the dependency order of the files")
    standins = any(is_testnet_path(p) for p in order)
    if standins != bool(m.get("testnet_standins")):
        bad.append("the manifest's testnet_standins flag does not match its packages")
    if standins and not net["testnet"]:
        bad.append(f"the build contains testnet stand-ins and cannot go to {m['network']} ({net['chain_id']})")
    if not standins and net["testnet"]:
        bad.append(f"the build has no testnet stand-ins: a mainnet build cannot go to {m['network']} ({net['chain_id']})")
    if not net["testnet"]:
        for rel in sorted(have_files):
            with open(os.path.join(root, rel), errors="replace") as f:
                text = f.read()
            bad += [f"{rel}: testnet marker {w!r} in a mainnet build" for w in TESTNET_MARKERS if w in text]
    return bad


def check_target(m, chainid, remote, node_chain_id, key_address):
    """Problems with deploying manifest `m` to this chain with this key."""
    bad = []
    net = NETWORKS[m["network"]]
    if chainid != m["chain_id"]:
        bad.append(f"--chainid {chainid!r}: this build is for {m['network']}, chain id {m['chain_id']}")
    if normalize_remote(remote) != normalize_remote(net["remote"]):
        bad.append(f"--remote {remote!r}: this build is for {m['network']}, whose RPC is {net['remote']}")
    if node_chain_id != m["chain_id"]:
        bad.append(f"the node at {remote} reports chain id {node_chain_id!r}, not {m['chain_id']}")
    if key_address != m["deployer"]:
        bad.append(f"the signing key's address {key_address} is not this build's deployer {m['deployer']}")
    return bad
