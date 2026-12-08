// Network configuration. Which networks a copy offers, and which one it
// opens, depend on the build (build.js): the published copy talks to the onyx
// testnet; the development copy in this tree talks to the private preview
// chain. ?net=<name> picks another network the copy offers. A network whose
// markets realm is not deployed yet (deployed: false) is never offered: asked
// for by name, the app says so and reads nothing from it.
import { DEV } from "./build.js";

const DEPLOYER = "g1vfkv284vqp2pcvu4yvsws4rp3px35p3rfn2g29";
// Testnet builds deploy under a separate testnet-only key.
const TESTNET_DEPLOYER = "g1cgvw7a8kvf32gncc87d5cf9289c3g052jmtf58";
const testnetBase = `gno.land/r/${TESTNET_DEPLOYER}/deloan`;

// The tokens each network's markets may use. The app computes with these and
// checks the node's answers against them (trust.js): a node that lied about a
// token's realm or decimals could otherwise change what a signed approval or
// amount means.
const GNOT = { key: "gno.land/r/gnoland/wugnot.wugnot", realm: "gno.land/r/gnoland/wugnot", symbol: "GNOT", decimals: 6, wrapsNative: true };
const GNS = { key: "gno.land/r/gnoswap/gns.GNS", realm: "gno.land/r/gnoswap/gns", symbol: "GNS", decimals: 6, wrapsNative: false };
const TGNS = { key: `${testnetBase}/testnet/tgns.TGNS`, realm: `${testnetBase}/testnet/tgns`, symbol: "TGNS", decimals: 6, wrapsNative: false };
const TUSD = { key: `${testnetBase}/testnet/tusd.TUSD`, realm: `${testnetBase}/testnet/tusd`, symbol: "TUSD", decimals: 6, wrapsNative: false };
const TDLN = { key: `${testnetBase}/testnet/tdln.TDLN`, realm: `${testnetBase}/testnet/tdln`, symbol: "TDLN", decimals: 6, wrapsNative: false };

// Governance (Founding NFTs + token votes) is built but launches later, once
// the tokenomics are settled. Flip this when the gov realms are deployed.
// The token voters lock and the address they approve for it come from here
// and from the gov realm's path (address.js), never from a node's answer.
const TESTNET_GOVERNANCE = false;
const testnetGov = TESTNET_GOVERNANCE ? { gov: `${testnetBase}/gov`, founders: `${testnetBase}/founders`, govToken: TDLN } : {};

// Each market id and the pair it lends, where the ids are known. A market
// the node reports that is missing here, or lends another pair, is shown as
// not verified and cannot be used. Networks without a map trust the node's
// id for the pair (the pinned tokens still hold).
//
// Onyx: scripts/testnet/setup-markets.sh queues the four markets and
// executes them in its MARKETS order (tgns-gnot gnot-tgns tusd-gnot
// gnot-tusd; Execute is owner-only), and the realm numbers markets from 1 in
// the order they are executed. The script records each id Execute returned
// ("executed NAME ID" in its state file): after `execute`, check those lines
// read 1, 2, 3 and 4 in this order before publishing.
const TESTNET_MARKETS = {
  1: { loan: TGNS, collateral: GNOT },
  2: { loan: GNOT, collateral: TGNS },
  3: { loan: TUSD, collateral: GNOT },
  4: { loan: GNOT, collateral: TUSD },
};

// Testnet faucets: each gives once per address every 24 hours, to user
// accounts only, and at most 100 times per UTC day for everyone together.
const testnetFaucets = {
  cooldown: "24 hours",
  dailyDraws: 100,
  tokens: [
    { pkg: `${testnetBase}/testnet/tgns`, func: "Faucet", symbol: "TGNS", amount: 500_000_000n, decimals: 6, note: "stands in for GNS" },
    { pkg: `${testnetBase}/testnet/tusd`, func: "Faucet", symbol: "TUSD", amount: 10_000_000n, decimals: 6, note: "is a test dollar" },
    { pkg: `${testnetBase}/testnet/tdln`, func: "Faucet", symbol: "TDLN", amount: 100_000_000n, decimals: 6, note: "is the test governance token" },
  ].filter((t) => TESTNET_GOVERNANCE || t.symbol !== "TDLN"),
};

// Where dollar values come from. No stablecoin exists on gno.land mainnet
// yet, so a development copy reads GNOT's USD price from an outside price
// service (display only: the contracts price each market from its own pool).
// A published copy does not: the app's Content-Security-Policy lets it reach
// the RPC nodes alone, as the privacy notice says. On testnets the test
// dollar TUSD is the dollar.
const USD_GNOT = { kind: "coingecko", id: "gno-land", label: "GNOT/USD from CoinGecko" };
const USD_TUSD = { kind: "token", symbol: "TUSD", label: "TUSD, the test dollar" };

// Every network a published copy offers. Their RPC origins are the only ones
// the app's Content-Security-Policy lets it reach
// (site/deploy/nginx-deloan.xyz.conf; web/test/config.test.mjs keeps the two
// in step).
const PUBLISHED = {
  mainnet: {
    name: "gno.land",
    chainId: "gnoland-1",
    rpc: ["https://rpc.gno.land"],
    realm: `gno.land/r/${DEPLOYER}/deloan/markets`,
    // Not deployed yet. When it is: set this to true and add its market ids
    // (markets) once they are created, and gov, founders and govToken once
    // governance launches.
    deployed: false,
    tokens: [GNOT, GNS],
    usd: null, // values in GNOT: see USD_GNOT
    explorer: "https://gno.land",
    gasPrice: 1n, // ugnot per 1000 gas (auth/gasprice on gnoland-1)
  },
  onyx: {
    name: "onyx testnet",
    chainId: "onyx-1",
    rpc: ["https://rpc.onyx.testnets.gno.land"],
    realm: `${testnetBase}/markets`,
    deployed: true,
    tokens: [GNOT, TGNS, TUSD],
    markets: TESTNET_MARKETS,
    explorer: "https://onyx.testnets.gno.land", // gnoweb: realms at /r/...
    gasPrice: 1n,
    testnet: true,
    adenaNetwork: true,
    // GNOT comes from gno.land's faucet page (its Onyx entry);
    // faucet.onyx.testnets.gno.land is the service behind it, not a page.
    faucets: { ...testnetFaucets, gnot: "https://faucet.gno.land" },
    usd: USD_TUSD,
    season: `${testnetBase}/testnet/season`,
    ...testnetGov,
  },
};

// Local development only: the private rehearsal chain, reached through /rpc
// on the host serving the page.
const LOCAL = {
  // The onyx build rehearsed on the private preview chain.
  "preview-onyx": {
    name: "Preview (onyx build)",
    chainId: "dev",
    rpc: ["/rpc"],
    realm: `${testnetBase}/markets`,
    deployed: true,
    tokens: [GNOT, TGNS, TUSD],
    // Set up by the same script as onyx, so the same ids.
    markets: TESTNET_MARKETS,
    explorer: "",
    gasPrice: 1n,
    testnet: true,
    adenaNetwork: true,
    faucets: testnetFaucets,
    usd: USD_TUSD,
    season: `${testnetBase}/testnet/season`,
    ...testnetGov,
  },
  preview: {
    name: "Preview (rehearsal chain)",
    chainId: "dev",
    rpc: ["/rpc"],
    realm: "gno.land/r/deloan/markets",
    deployed: true,
    // No market map: scripts/rehearsal/seed.sh records the ids it gets.
    tokens: [GNOT, GNS],
    usd: USD_GNOT,
    explorer: "",
    gasPrice: 1n,
    adenaNetwork: true, // offer to add it to Adena as a custom network
  },
};

// Every network a copy knows, deployed or not. The published ones are also
// what the app's Content-Security-Policy must let it reach.
export function networksFor(dev = DEV) {
  return dev ? { ...PUBLISHED, ...LOCAL } : PUBLISHED;
}

export const NETWORKS = networksFor();

// The networks a copy offers: the ones it knows whose realm is deployed.
export function offeredNetworks(dev = DEV) {
  return Object.fromEntries(Object.entries(networksFor(dev)).filter(([, n]) => n.deployed === true));
}

// The network a copy opens without ?net=. Guessing from the hostname misfires
// behind tunnels and gateways, so it follows the build instead.
export const defaultNetwork = (dev = DEV) => (dev ? "preview" : "onyx");
export const DEFAULT_NETWORK = defaultNetwork();

// The source's placeholder namespace, gno.land/{p,r}/deloan/..., which only a
// release build rewrites (to gno.land/r/<deployer>/deloan/...). Matched as a
// whole path segment: gno.land/r/deloanx is not it, a bare gno.land/r/deloan is.
export const isPlaceholder = (path) => /^gno\.land\/[pr]\/deloan(\/|$)/.test(path);

// The network ?net= names, or the default. A known network that is not
// deployed comes back with deployed: false, and the app shows only that.
export function pickNetwork(search = globalThis.location?.search ?? "", dev = DEV) {
  const nets = networksFor(dev);
  const q = new URLSearchParams(search).get("net");
  const key = q && Object.hasOwn(nets, q) ? q : defaultNetwork(dev);
  if (nets[key].deployed !== true) return { key, ...nets[key], deployed: false };
  if (!dev && isPlaceholder(nets[key].realm)) throw new Error(`${key}: a published copy cannot use the placeholder realm ${nets[key].realm}`);
  return { key, ...nets[key] };
}

// A realm's page on the network's gnoweb: gno.land/r/... -> <explorer>/r/...
export function explorerUrl(net, path) {
  if (!net.explorer || !path.startsWith("gno.land/")) return "";
  return net.explorer + path.slice("gno.land".length);
}
