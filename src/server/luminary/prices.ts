// Keeps Elysium's PriceMirror current where it matters (contracts/src/PriceFeeds.sol): the pool reads a price only when it
// pins an auction. Every tick, before pinning, when an auction holding orders calls within RELAY_AHEAD_SEC (or the
// mirror's oldest round is older than KEEP_ALIVE_SEC) and a Chainlink feed on HyperEVM holds a round newer than the
// one mirrored on Elysium, the operator calls PriceRelay.relay() on HyperEVM, which carries every feed's latest round
// to Elysium in one retryable ticket. Anyone can relay; the operator does it so no pin waits on someone else. Unused
// ticket fees are refunded to the operator on Elysium. The dashboard's marks read Chainlink on HyperEVM directly (nav.ts).
import { Contract, Interface } from "ethers";
import { provider, relayProvider } from "./chain";
import { rpc } from "./db";
import type { OpenAuction } from "./pool/committee";
import { FEED_ABI, deployment, operator } from "./pool/contract";

export const RELAY_ABI = new Interface([
  "function feeds() view returns (address[])",
  "function cost(uint256 gasLimit, uint256 maxFeePerGas) view returns (uint256)",
  "function relay(uint256 gasLimit, uint256 maxFeePerGas) payable returns (uint256)",
]);
export const MIRROR_ABI = new Interface(["function feeds() view returns (address[])"]);

const TICKET_GAS = 250_000n; // PriceMirror.update of five feeds uses about 150k
const MIN_FEE_PER_GAS = 1_000_000_000n; // 1 gwei; Elysium's minimum is 0.5 gwei, unused fees come back
const SUBMISSION_MARGIN = 100_000_000_000_000n; // 0.0001 HYPE: the submission fee is a few 1e-7 HYPE at today's base fee
const IN_FLIGHT_SEC = 120; // a ticket sent this recently is still landing: do not send another
const STATE = "price_relay";
const RELAY_AHEAD_SEC = 15 * 60; // relay this long before a call, so the ticket lands before the pin
const KEEP_ALIVE_SEC = 20 * 3_600; // and at least this often, inside the pool's 25-hour staleness limit

/** updatedAt of a feed's latest round, or 0 when it has none (a mirrored feed before its first ticket). */
async function updatedAt(address: string, on: ReturnType<typeof provider>): Promise<number> {
  try {
    const round = (await new Contract(address, FEED_ABI, on).getFunction("latestRoundData")()) as bigint[];
    return Number(round[3]);
  } catch {
    return 0;
  }
}

/** Relays when a call holding orders is near (or the mirror is getting old) and Chainlink is ahead of the mirror. */
export async function relayPrices() {
  const d = deployment();
  const now = Math.floor(Date.now() / 1000);
  const open = await rpc<OpenAuction[]>("lum_pool_open_auctions", {});
  const callSoon = open.some((a) => !a.pinned && a.orders.length > 0 && a.callTime <= now + RELAY_AHEAD_SEC);
  const [source, mirrored] = await Promise.all([
    new Contract(d.PriceRelay, RELAY_ABI, relayProvider()).getFunction("feeds")() as Promise<string[]>,
    new Contract(d.PriceMirror, MIRROR_ABI, provider()).getFunction("feeds")() as Promise<string[]>,
  ]);
  const [chainlink, mirror] = await Promise.all([Promise.all(source.map((f) => updatedAt(f, relayProvider()))), Promise.all(mirrored.map((f) => updatedAt(f, provider())))]);
  const behind = chainlink.filter((at, i) => at > (mirror[i] ?? 0)).length;
  const aging = mirror.some((at) => now - at > KEEP_ALIVE_SEC);
  if (behind === 0 || !(callSoon || aging)) return { idle: true };
  const last = await rpc<{ at: number; hash: string } | null>("lum_pool_get_state", { p_name: STATE });
  if (last && now - last.at < IN_FLIGHT_SEC) return { waiting: `ticket ${last.hash} landing (${behind} feeds behind)` };

  const l2 = await provider().getFeeData();
  const maxFeePerGas = [(l2.gasPrice ?? 0n) * 2n, MIN_FEE_PER_GAS].reduce((a, b) => (a > b ? a : b));
  const relay = new Contract(d.PriceRelay, RELAY_ABI, operator().connect(relayProvider()));
  // cost() prices the bridge's submission fee at the block's base fee, which a read-only call sees as 0 on HyperEVM:
  // add a margin (whatever the ticket does not use is refunded to the operator on Elysium)
  const value = ((await relay.getFunction("cost")(TICKET_GAS, maxFeePerGas)) as bigint) + SUBMISSION_MARGIN;
  const tx = await relay.getFunction("relay")(TICKET_GAS, maxFeePerGas, { value });
  await rpc("lum_pool_put_state", { p_name: STATE, p_value: { at: now, hash: tx.hash } });
  return { relayed: tx.hash, behind };
}
