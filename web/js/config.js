// Network configuration. The site picks a network from ?net=... or, by
// default, from the hostname: the preview host serves the rehearsal chain.
const DEPLOYER = "g1vfkv284vqp2pcvu4yvsws4rp3px35p3rfn2g29";

export const NETWORKS = {
  mainnet: {
    name: "gno.land",
    chainId: "gnoland-1",
    rpc: ["https://rpc.gno.land"],
    realm: `gno.land/r/${DEPLOYER}/deloan/markets`,
    explorer: "https://gno.land",
    gasPrice: 1n, // ugnot per 1000 gas (auth/gasprice on gnoland-1)
  },
  preview: {
    name: "Preview (rehearsal chain)",
    chainId: "dev",
    rpc: ["/rpc"],
    realm: "gno.land/r/deloan/markets",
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
