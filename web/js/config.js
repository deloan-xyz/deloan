// Network configuration. The site picks a network from ?net=... or, by
// default, from the hostname: the preview host serves the rehearsal chain.
const DEPLOYER = "g1vfkv284vqp2pcvu4yvsws4rp3px35p3rfn2g29";
// Testnet builds deploy under a separate testnet-only key.
const TESTNET_DEPLOYER = "g1uqwd88t53gl2trq4et9wh0z085y4308kjz04xx";
const testnetBase = `gno.land/r/${TESTNET_DEPLOYER}/deloan`;
// Governance (Founding NFTs + token votes) is built but launches later, once
// the tokenomics are settled. Flip this when the gov realms are deployed.
const TESTNET_GOVERNANCE = true;
const testnetGov = TESTNET_GOVERNANCE ? { gov: `${testnetBase}/gov`, founders: `${testnetBase}/founders` } : {};
const testnetFaucets = {
  tokens: [
    { pkg: `${testnetBase}/testnet/tgns`, func: "Faucet", symbol: "TGNS", amount: 10_000_000_000n, decimals: 6, every: "hour", note: "stands in for GNS" },
    { pkg: `${testnetBase}/testnet/tusd`, func: "Faucet", symbol: "TUSD", amount: 2_500_000_000n, decimals: 6, every: "hour", note: "is a test dollar" },
    { pkg: `${testnetBase}/testnet/tdln`, func: "Faucet", symbol: "TDLN", amount: 1_000_000_000n, decimals: 6, every: "hour", note: "is the test governance token" },
  ].filter((t) => TESTNET_GOVERNANCE || t.symbol !== "TDLN"),
};

// Where dollar values come from. No stablecoin exists on gno.land mainnet
// yet, so the site reads GNOT's USD price from CoinGecko (display only: the
// contracts price each market from its own pool). On testnets the test
// dollar TUSD is the dollar.
const USD_GNOT = { kind: "coingecko", id: "gno-land", label: "GNOT/USD from CoinGecko" };
const USD_TUSD = { kind: "token", symbol: "TUSD", label: "TUSD, the test dollar" };

export const NETWORKS = {
  mainnet: {
    name: "gno.land",
    chainId: "gnoland-1",
    rpc: ["https://rpc.gno.land"],
    realm: `gno.land/r/${DEPLOYER}/deloan/markets`,
    usd: USD_GNOT,
    explorer: "https://gno.land",
    gasPrice: 1n, // ugnot per 1000 gas (auth/gasprice on gnoland-1)
  },
  onyx: {
    name: "onyx testnet",
    chainId: "onyx-1",
    rpc: ["https://rpc.onyx.testnets.gno.land"],
    realm: `${testnetBase}/markets`,
    explorer: "https://onyx.gno.land",
    gasPrice: 1n,
    testnet: true,
    adenaNetwork: true,
    faucets: { ...testnetFaucets, gnot: "https://faucet.onyx.testnets.gno.land" },
    usd: USD_TUSD,
    season: `${testnetBase}/testnet/season`,
    ...testnetGov,
  },
  // The onyx build rehearsed on the private preview chain.
  "preview-onyx": {
    name: "Preview (onyx build)",
    chainId: "dev",
    rpc: ["/rpc"],
    realm: `${testnetBase}/markets`,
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
    usd: USD_GNOT,
    explorer: "",
    gasPrice: 1n,
    adenaNetwork: true, // offer to add it to Adena as a custom network
  },
};

// Which network this build of the site talks to. The production build sets
// this to "mainnet" explicitly; guessing from the hostname misfires behind
// tunnels and IPFS gateways. ?net=mainnet|preview overrides it for testing.
export const DEFAULT_NETWORK = "preview";

export function pickNetwork() {
  const q = new URLSearchParams(location.search).get("net");
  const key = q && NETWORKS[q] ? q : DEFAULT_NETWORK;
  return { key, ...NETWORKS[key] };
}
