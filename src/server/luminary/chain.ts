import { JsonRpcProvider } from "ethers";
import { CONFIG, RELAY_CHAIN } from "@/lib/luminary-config";

let cached: JsonRpcProvider | undefined;

/** The chain the app serves (99901, Elysium mainnet). */
export const chainId = () => CONFIG.chainId;

/** Elysium mainnet. RPC_URL (server) overrides the public RPC, e.g. with an Alchemy endpoint. */
export function provider(): JsonRpcProvider {
  cached ??= new JsonRpcProvider(process.env["RPC_URL"]?.trim() || CONFIG.rpcUrl, chainId(), { staticNetwork: true });
  return cached;
}

let relayCached: JsonRpcProvider | undefined;

/** HyperEVM, the relay side. RELAY_RPC_URL (server) overrides the public RPC. */
export function relayProvider(): JsonRpcProvider {
  relayCached ??= new JsonRpcProvider(process.env["RELAY_RPC_URL"]?.trim() || RELAY_CHAIN.rpcUrl, RELAY_CHAIN.chainId, { staticNetwork: true });
  return relayCached;
}
