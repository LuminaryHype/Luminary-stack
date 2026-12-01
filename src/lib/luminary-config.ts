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

/** LUMI ("Luminaries") on Elysium: launched on Montra at block 14,758,978 (TOKEN.md). VITE_CA, a plain Vercel variable,
 * overrides it (the homepage CA shows the same address). */
export const LUMI_ADDRESS = "0xd564380a0e9752d25e4e8305e796a0a58d0456bf";
const CA = (import.meta.env?.VITE_CA ?? "").trim();
export const LUMI = { address: /^0x[0-9a-fA-F]{40}$/.test(CA) ? CA : LUMI_ADDRESS, decimals: 18 };

/** The team's own test wallets: shown, but never counted as outside use (/stats) and shown apart in vote tallies. The
 * deployment's role addresses (operator, deployer, owner, Safe and signers) are team wallets too (teamWallets()). */
export const TEAM_TEST_WALLETS = ["0x7893f5965c9AF0f7e4CeA7dDb6C39038cc0b4827", "0xbD45A2086f10965436F62A359c4E5c6324476384"];
export const teamWallets = (): Set<string> =>
  new Set(
    [DEPLOYMENT?.operator, DEPLOYMENT?.deployer, DEPLOYMENT?.owner, DEPLOYMENT?.safe, ...(DEPLOYMENT?.safeSigners ?? []), ...TEAM_TEST_WALLETS]
      .filter((a): a is string => Boolean(a))
      .map((a) => a.toLowerCase()),
  );
/** The LUMI a wallet holds for the terminal's holder alerts (checked in the browser, so a convenience, not a protocol gate). */
export const LUMI_HOLDER_MIN = 1;

export const assetOf = (symbol: string): Asset | undefined => (symbol === QUOTE.symbol ? QUOTE : ASSETS.find((a) => a.symbol === symbol));

export const txUrl = (hash: string) => `${CONFIG.explorer}/tx/${hash}`;
export const addressUrl = (address: string) => `${CONFIG.explorer}/address/${address}`;
