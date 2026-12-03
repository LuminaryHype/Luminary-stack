// V2 relayer: sends users' V2 transactions from Luminary's wallet and pays their gas, so a user's wallet appears on chain
// only when it deposits. Three calls qualify, none of which depends on who sends it: transact (a private transfer or a
// withdrawal), placeOrder and reclaim. Each must carry no relayer fee (Luminary pays the gas; the proof then binds no
// relayer), must pass a simulation before anything is sent, and is sent once (keyed by its calldata's hash, which also
// counts against a daily budget, V2_RELAY_DAILY, default 300). Deposits stay with the wallet: their tokens come from it.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type JsonRpcProvider, Interface, Wallet, keccak256 } from "ethers";
import D from "../../../../contracts/deployments/99901-v2.json";
import { provider } from "../chain";
import { rpc } from "../db";
import { UserError } from "../http";

export const RELAYABLE = new Interface([
  "function transact(tuple(bytes32 root, bytes32 aspRoot, bytes32[2] nullifiers, bytes32[2] outputs, uint8 kind, address asset, uint256 released, uint256 fee, address to, address relayer) t, bytes proof, bytes memo)",
  "function placeOrder(uint256 id, tuple(bytes32 root, bytes32 nullifier, bytes32 feeNullifier, bytes32 change, bytes32 feeChange, bytes32 commitment, address relayer, uint256 fee, bytes32 aspRoot) p, bytes proof, bytes sealedOrder)",
  "function reclaim(uint256 id, uint256 slot, bytes32 orderNullifier, bytes32 refund, bytes proof)",
]);

export interface RelayDeps {
  rpc: JsonRpcProvider;
  pool: string;
  relayer: Wallet;
  daily: number;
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

/** The Elysium relayer, or null when no key is configured. */
export function relayFromEnv(): RelayDeps | null {
  const key = relayerKey();
  if (!key) return null;
  const p = provider();
  return {
    rpc: p,
    pool: D.PoolV2,
    relayer: new Wallet(key, p),
    daily: Number(process.env["V2_RELAY_DAILY"] ?? 300) || 300,
  };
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
export async function relayV2(d: RelayDeps, data: string): Promise<{ tx: string }> {
  const kind = relayKind(data);
  const hash = keccak256(data);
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
  try {
    await d.rpc.call({ from: d.relayer.address, to: d.pool, data });
  } catch {
    await release();
    throw new UserError(
      "the pool refused this transaction (nothing was sent): refresh your balance and try again",
    );
  }
  let tx: string;
  try {
    // ponytail: one retry on a nonce clash (the same wallet also sends card payments); a per-wallet queue if it recurs
    const send = () => d.relayer.sendTransaction({ to: d.pool, data, gasLimit: 6_000_000n });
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
  const receipt = await d.rpc.waitForTransaction(tx, 1, 120_000).catch(() => null);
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
