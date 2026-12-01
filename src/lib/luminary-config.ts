// Public network and contract configuration, shared by the browser, the server and scripts. Addresses come from the
// deployment file Deploy.s.sol writes (contracts/deployments/99901.json). Until it holds a deployment (chainId 99901),
// DEPLOYMENT is null and the app says the pool is not deployed.
import deployment from "../../contracts/deployments/99901.json";

/** A market token, or the quote token. */
export interface Asset {
  symbol: string;
  name: string;
  decimals: number;
  color: string;
}

/** The markets (contracts/script/Markets.sol), each priced by the Chainlink USD feed of its asset, relayed from HyperEVM. */
export const ASSETS = [
  { symbol: "UBTC", name: "Bitcoin", decimals: 8, color: "#ff704b" },
  { symbol: "UETH", name: "Ether", decimals: 18, color: "#c2cdd3" },
  { symbol: "USOL", name: "Solana", decimals: 9, color: "#a7c7dd" },
  { symbol: "WHYPE", name: "HYPE", decimals: 18, color: "#8cb5d1" },
] as const satisfies readonly Asset[];
export type Market = (typeof ASSETS)[number]["symbol"];
export const MARKETS: readonly Market[] = ASSETS.map((a) => a.symbol);

/** Every market quotes in USDC: a buy locks it, a sell receives it. */
export const QUOTE = { symbol: "USDC", name: "USD Coin", decimals: 6, color: "#8fb0c4" } as const satisfies Asset;

/** The chain's native coin: gas, deposit fees and relayer fees. */
export const NATIVE = "HYPE";

export interface Deployment {
  chainId: number;
  deployBlock: number;
  operator: string;
  deployer: string;
  owner: string; // the TimelockController (48 h) that owns the pool and the gate
  safe: string; // the Safe that controls the timelock
  safeSigners: string[];
  AuctionPool: string;
  PrintRegistry: string;
  RfqDesk: string;
  ScreeningGate: string;
  DisclosureRegistry: string;
  PriceMirror: string; // the relayed Chainlink prices on Elysium
  PriceRelay: string; // on HyperEVM: sends them
  feeds: Record<string, string>; // symbol → MirroredFeed
  tokens: Record<string, string>; // symbol → token
}

export const CHAIN_ID = 99901;
export const CHAIN_HEX = "0x1863d";

export const DEPLOYMENT: Deployment | null = deployment.chainId === CHAIN_ID ? (deployment as unknown as Deployment) : null;

export const CONFIG = {
  chainId: CHAIN_ID,
  chainName: "Elysium",
  rpcUrl: "https://rpc.elysium.kinetiq.xyz",
  explorer: "https://elysium.kinetiq.xyz/explorer",
} as const;

/** HyperEVM, where the Chainlink feeds and PriceRelay live. */
export const RELAY_CHAIN = { chainId: 999, rpcUrl: "https://rpc.hyperliquid.xyz/evm", explorer: "https://hyperevmscan.io" } as const;

/** LUMI on Elysium: the address the homepage shows as its CA (VITE_CA, a plain Vercel variable), or null while unset. */
const CA = (import.meta.env?.VITE_CA ?? "").trim();
export const LUMI = /^0x[0-9a-fA-F]{40}$/.test(CA) ? { address: CA, decimals: 18 } : null;
/** The LUMI a wallet holds to unlock holder perks in the terminal (checked in the browser; nothing is sent to a server). */
export const LUMI_HOLDER_MIN = 1;

export const assetOf = (symbol: string): Asset | undefined => (symbol === QUOTE.symbol ? QUOTE : ASSETS.find((a) => a.symbol === symbol));

export const txUrl = (hash: string) => `${CONFIG.explorer}/tx/${hash}`;
export const addressUrl = (address: string) => `${CONFIG.explorer}/address/${address}`;
