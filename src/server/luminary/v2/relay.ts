// V2 relayer: sends users' V2 transactions from Luminary's wallet and pays their gas, so a user's wallet appears on chain
// only when it deposits. On Elysium (V2 spot) three pool calls qualify: transact (a private transfer or a withdrawal),
// placeOrder and reclaim. On HyperEVM (V2 private perps) also the perps calls: TicketDesk's placeOrder, reclaim and
// abandon (a call nobody settled in time, so its orders can be taken back),
// PositionDesk's claim and adjustMargin, OutcomeDesk's placeOrder, reclaim, abandon and claim (Private Outcomes, once
// deployed), and the lane's laneOut, complete and refund. None of them depends on who sends
// it. Each must carry no relayer fee (Luminary pays the gas; the proof then binds no relayer), must pass a simulation
// before anything is sent, and is sent once (keyed by its target and calldata, which also counts against a daily budget,
// V2_RELAY_DAILY, default 300). Deposits stay with the wallet: their tokens come from it.
// HyperEVM: a V2 proof needs ~3.9M gas and HyperEVM's small blocks hold 3M, so the HyperEVM relayer's address has big
// blocks on (scripts/hypercore-big-blocks.ts): its transactions land in the next big block (30M gas, once a minute).
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Interface, JsonRpcProvider, Wallet, concat, getAddress, keccak256 } from "ethers";
import D from "../../../../contracts/deployments/99901-v2.json";
import { HYPEREVM } from "@/shielded/v2/hyperevm";
import { provider } from "../chain";
import { rpc } from "../db";
import { UserError } from "../http";

export const RELAYABLE = new Interface([
  "function transact(tuple(bytes32 root, bytes32 aspRoot, bytes32[2] nullifiers, bytes32[2] outputs, uint8 kind, address asset, uint256 released, uint256 fee, address to, address relayer) t, bytes proof, bytes memo)",
  "function placeOrder(uint256 id, tuple(bytes32 root, bytes32 nullifier, bytes32 feeNullifier, bytes32 change, bytes32 feeChange, bytes32 commitment, address relayer, uint256 fee, bytes32 aspRoot) p, bytes proof, bytes sealedOrder)",
  "function reclaim(uint256 id, uint256 slot, bytes32 orderNullifier, bytes32 refund, bytes proof)",
]);

const TICKET = new Interface([
  "function placeOrder(uint256 id, tuple(bytes32 root, bytes32 nullifier, bytes32 change, bytes32 commitment, bool close, bool side, uint128 bucket, uint32 gen, bytes32 aspRoot) p, bytes proof, bytes sealedOrder)",
  "function reclaim(uint256 id, uint256 slot, bytes32 orderNullifier, bytes32 refund, bytes proof)",
  "function abandon(uint256 id)",
]);
const POSITION = new Interface([
  "function claim(uint32 market, tuple(bytes32 root, bytes32 nullifier, bytes32 payoutNote, bool side, uint128 bucket, uint32 gen, uint256 payout, uint256 released) k, bytes proof)",
  "function adjustMargin(uint32 market, tuple(bytes32 root, bytes32 nullifier, bytes32 marginNullifier, bytes32 newPosition, bytes32 marginOut, bool add, bool side, uint128 oldBucket, uint32 oldGen, uint128 newBucket, uint32 newGen, uint64 refPx, bytes32 aspRoot) g, bytes proof)",
]);
const OUTCOME = new Interface([
  "function placeOrder(uint256 id, tuple(bytes32 root, bytes32 nullifier, bytes32 change, bytes32 commitment, bytes32 aspRoot) p, bytes proof, bytes sealedOrder)",
  "function reclaim(uint256 id, uint256 slot, bytes32 orderNullifier, bytes32 refund, bytes proof)",
  "function abandon(uint256 id)",
  "function claim(uint32 market, bytes32 root, bytes32 nullifier, bytes32 payout, bytes proof)",
]);
const LANE = new Interface([
  "function laneOut(tuple(bytes32 root, bytes32 aspRoot, bytes32[2] nullifiers, bytes32[2] outputs, uint8 kind, address asset, uint256 amount, uint256 destChain, address destDesk, address destAsset, address exit) o, bytes proof)",
  "function complete(tuple(uint256 srcChain, address srcDesk, address srcAsset, uint256 id, uint256 destChain, address destDesk, address destAsset, uint8 kind, uint256 amount, address exit) l, bytes32 commitment, bytes depositProof, bytes exitSig)",
  "function refund(tuple(uint256 srcChain, address srcDesk, address srcAsset, uint256 id, uint256 destChain, address destDesk, address destAsset, uint8 kind, uint256 amount, address exit) l, bytes32 commitment, bytes depositProof, bytes[] sigs, bytes exitSig)",
]);

export type RelayNet = "elysium" | "hyperevm";

/** What the relayer sends on each chain: contract → the calls it accepts there. */
export const TARGETS: Record<RelayNet, Record<string, Interface>> = {
  elysium: {
    [getAddress(D.PoolV2)]: RELAYABLE,
    // the Elysium side of the lane, once deployed (contracts/script/DeployLaneE.s.sol)
    ...((D as unknown as Record<string, string>)["LaneDeskE"]
      ? { [getAddress((D as unknown as Record<string, string>)["LaneDeskE"]!)]: LANE }
      : {}),
  },
  hyperevm: {
    [HYPEREVM.PoolV2H]: RELAYABLE,
    [HYPEREVM.TicketDesk]: TICKET,
    [HYPEREVM.PositionDesk]: POSITION,
    [HYPEREVM.LaneDeskH]: LANE,
    // the stock desk, once deployed (contracts/script/DeployV2Stocks.s.sol)
    ...(HYPEREVM.StockTicketDesk ? { [HYPEREVM.StockTicketDesk]: TICKET, [HYPEREVM.StockPositionDesk]: POSITION } : {}),
    // Private Outcomes, once deployed: orders, take-backs, abandoning a call nobody settled, claims
    ...(HYPEREVM.OutcomeDesk ? { [HYPEREVM.OutcomeDesk]: OUTCOME } : {}),
  },
};

export interface RelayDeps {
  rpc: JsonRpcProvider;
  pool: string; // the default target (the chain's pool)
  relayer: Wallet;
  daily: number;
  targets?: Record<string, Interface>; // default: the pool's calls only
}

/** The relayer's key: V2_RELAYER_KEY, else the card relayer's (one wallet to keep funded), else, on this machine only,
 *  the mainnet keys file. */
function relayerKey(): string | undefined {
  const env = process.env["V2_RELAYER_KEY"]?.trim() || process.env["CARD_RELAYER_KEY"]?.trim();
  if (env || process.env["VERCEL"]) return env || undefined;
  try {
    const file = process.env["LUMINARY_KEYS"] ?? join(homedir(), ".luminary-mainnet", "keys.env");
    return (
      readFileSync(file, "utf8")
        .split(/\r?\n/)
        .find((l) => l.startsWith("CARD_RELAYER_KEY="))
        ?.slice("CARD_RELAYER_KEY=".length)
        .trim() || undefined
    );
  } catch {
    return undefined;
  }
}

/** The HyperEVM relayer's key: V2_HYPEREVM_RELAYER_KEY (a dedicated, unprivileged address with big blocks on), else, on
 *  this machine only, the keys file's entry of that name. Never an owner, keeper or deployer key. */
function hyperKey(): string | undefined {
  const env = process.env["V2_HYPEREVM_RELAYER_KEY"]?.trim();
  if (env || process.env["VERCEL"]) return env || undefined;
  try {
    const name = "V2_HYPEREVM_RELAYER_KEY=";
    const file = readFileSync(
      process.env["LUMINARY_KEYS"] ?? join(homedir(), ".luminary-mainnet", "keys.env"),
      "utf8",
    );
    return (
      file
        .split(/\r?\n/)
        .find((l) => l.startsWith(name))
        ?.slice(name.length)
        .trim() || undefined
    );
  } catch {
    return undefined;
  }
}

/** The relayer for `net` (Elysium by default), or null when no key is configured for it. */
export function relayFromEnv(net: RelayNet = "elysium"): RelayDeps | null {
  if (net === "hyperevm") {
    const key = hyperKey();
    if (!key) return null;
    const p = new JsonRpcProvider(
      process.env["HYPEREVM_RPC"] ?? HYPEREVM.rpcUrl,
      HYPEREVM.chainId,
      { staticNetwork: true },
    );
    return {
      rpc: p,
      pool: HYPEREVM.PoolV2H,
      relayer: new Wallet(key, p),
      daily: Number(process.env["V2_RELAY_DAILY"] ?? 300) || 300,
      targets: TARGETS.hyperevm,
    };
  }
  const key = relayerKey();
  if (!key) return null;
  const p = provider();
  return {
    rpc: p,
    pool: D.PoolV2,
    relayer: new Wallet(key, p),
    daily: Number(process.env["V2_RELAY_DAILY"] ?? 300) || 300,
    targets: TARGETS.elysium,
  };
}

/** Which call `data` to `to` is, checked against `targets`: a relayable V2 call carrying no relayer fee. Pool calls
 *  answer as before (transact, placeOrder, reclaim); the others as "<contract>.<call>", e.g. "ticket.placeOrder". */
export function relayTarget(targets: Record<string, Interface>, to: string, data: string): string {
  let addr: string;
  try {
    addr = getAddress(to);
  } catch {
    throw new UserError("the relayer sends to Luminary V2 contracts only");
  }
  const iface = targets[addr];
  if (!iface) throw new UserError("the relayer sends to Luminary V2 contracts only");
  if (iface === RELAYABLE) return relayKind(data);
  const parsed = (() => {
    try {
      return iface.parseTransaction({ data });
    } catch {
      return null;
    }
  })();
  if (!parsed) throw new UserError("the relayer does not send this call");
  const prefix = iface === TICKET ? "ticket" : iface === POSITION ? "position" : "lane";
  return `${prefix}.${parsed.name}`;
}

/** Which call `data` is, checked: a relayable V2 call carrying no relayer fee. */
export function relayKind(data: string): "transact" | "placeOrder" | "reclaim" {
  let parsed;
  try {
    parsed = RELAYABLE.parseTransaction({ data });
  } catch {
    parsed = null;
  }
  if (!parsed)
    throw new UserError("the relayer sends V2 transfers, withdrawals, orders and reclaims only");
  if (parsed.name === "transact" && BigInt(parsed.args[0].fee) !== 0n)
    throw new UserError("a relayed transfer carries no relayer fee: Luminary pays the gas");
  if (parsed.name === "placeOrder" && BigInt(parsed.args[1].fee) !== 0n)
    throw new UserError("a relayed order carries no relayer fee: Luminary pays the gas");
  return parsed.name as "transact" | "placeOrder" | "reclaim";
}

const outOfGas = (e: unknown) =>
  /insufficient funds/i.test(
    String(
      (e as { shortMessage?: string; message?: string })?.shortMessage ??
        (e as Error)?.message ??
        e,
    ),
  );

/** Sends one V2 call for a user and waits for it to be mined: { tx }. A call already sent answers with its transaction
 *  instead of sending again; anything refused before sending leaves nothing behind and can be retried. */
export async function relayV2(
  d: RelayDeps,
  data: string,
  to: string = d.pool,
): Promise<{ tx: string }> {
  const target = getAddress(to);
  const kind = relayTarget(d.targets ?? { [getAddress(d.pool)]: RELAYABLE }, target, data);
  // the Elysium pool's calls keep their original key (the calldata's hash); every other target's includes its address
  const hash =
    target === getAddress(d.pool) && d.targets !== TARGETS.hyperevm
      ? keccak256(data)
      : keccak256(concat([target, data]));
  const claim = await rpc<{ claimed: boolean; tx?: string | null; status?: string }>(
    "lum_v2_relay_claim",
    { p_hash: hash, p_kind: kind, p_daily: d.daily },
  );
  if (!claim.claimed) {
    if (!claim.tx)
      throw new UserError("this transaction is being sent: wait a few seconds and refresh");
    if (claim.status === "reverted")
      throw new UserError(
        "this transaction failed on chain before: refresh your balance and try again",
      );
    return { tx: claim.tx };
  }
  const release = () => rpc("lum_v2_relay_release", { p_hash: hash }).catch(() => undefined);
  let gas: bigint;
  try {
    // the estimate is the simulation. A proof's gas differs by chain: ~3.9M on Elysium, ~23.5M on HyperEVM (its BN254 and
    // modexp precompiles are priced as before EIP-1108/2565). Headroom is capped at 2M so a HyperEVM call stays inside a
    // 30M big block: one above the block's limit is dropped by the node, unsent.
    gas = await d.rpc.estimateGas({ from: d.relayer.address, to: target, data });
  } catch {
    await release();
    throw new UserError(
      "the pool refused this transaction (nothing was sent): refresh your balance and try again",
    );
  }
  let tx: string;
  try {
    // ponytail: one retry on a nonce clash (the same wallet also sends card payments); a per-wallet queue if it recurs
    const send = () =>
      d.relayer.sendTransaction({
        to: target,
        data,
        gasLimit: gas + (gas / 4n < 2_000_000n ? gas / 4n : 2_000_000n),
      });
    tx = (
      await send().catch((e) =>
        /nonce/i.test(String((e as Error).message)) ? send() : Promise.reject(e),
      )
    ).hash;
  } catch (e) {
    await release();
    if (outOfGas(e))
      throw new UserError(
        "the relayer is out of gas right now (nothing was sent): send from your wallet, or try again later",
      );
    console.error("v2 relay send failed", kind, String((e as Error).message).slice(0, 200));
    throw new UserError(
      "the relayer could not send this transaction (nothing was sent): try again in a minute",
    );
  }
  await rpc("lum_v2_relay_set", { p_hash: hash, p_status: "sending", p_tx: tx });
  // HyperEVM: the next big block can be a minute away
  const receipt = await d.rpc
    .waitForTransaction(tx, 1, d.targets === TARGETS.hyperevm ? 180_000 : 120_000)
    .catch(() => null);
  if (receipt)
    await rpc("lum_v2_relay_set", {
      p_hash: hash,
      p_status: receipt.status === 1 ? "mined" : "reverted",
      p_tx: null,
    });
  if (receipt && receipt.status !== 1)
    throw new UserError("the transaction failed on chain: refresh your balance and try again");
  return { tx };
}
