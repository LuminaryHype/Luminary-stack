// V2 spot on Elysium (DeployV2Spot.s.sol; HyperEVM's 2M-gas normal blocks cannot take a user's ~3.9M-gas V2 proof): the
// server indexes PoolV2's logs so browsers sync from one feed instead of the chain, and publishes V2's association set
// exactly as V1's (pool/association.ts): every depositor is screened against Chainalysis's sanctions oracle (shared
// verdict cache) and V2's ScreeningGate, the approved deposit labels' root is posted by the operator (through V1's
// nonce-managed sender), and browsers fetch the label list to prove their label is in it. Fails closed like V1: an
// unscreened depositor stays out.
import { Contract, Interface } from "ethers";
import { FEE_LABEL, aspLeaf, hex, ready, rootOf } from "@/shielded/protocol";
import D from "../../../../contracts/deployments/99901-v2.json";
import { provider } from "../chain";
import { rpc } from "../db";
import { screen } from "../pool/association";
import { sendOperator } from "../pool/sends";

export const V2 = { chainId: 99901, pool: D.PoolV2, gate: D.ScreeningGate, deployBlock: 15_761_903 } as const;
const CHUNK = 50_000; // Elysium's RPC serves wide ranges (100 ms blocks: about 80 minutes a range)
const CHUNKS_PER_RUN = 20;
const MAX_PAGE = 5_000; // a range answering this many logs or more is split (providers cap pages around 10,000)
const CURSOR = "v2e_logs";
const POOL = new Interface(["event Deposited(address indexed from, uint8 kind, address indexed asset, uint256 amount, bytes32 commitment, uint256 label)"]);
const GATE = new Interface([
  "function allowed(address) view returns (bool)",
  "function isAssociationRoot(bytes32) view returns (bool)",
  "function latestAssociationRoot() view returns (bytes32)",
  "function postAssociationRoot(bytes32)",
]);
const evm = provider;

export interface V2Log {
  id: number;
  block: number;
  logIndex: number;
  tx: string;
  topics: string[];
  data: string;
}

/** Indexes PoolV2's logs from the cursor up to the chain head, a bounded number of ranges per run. */
export async function indexV2() {
  const rpcEvm = evm();
  await rpc("lum_init_cursor", { p_name: CURSOR, p_block: V2.deployBlock - 1 });
  let from = Number(await rpc<number>("lum_get_cursor", { p_name: CURSOR })) + 1;
  const head = await rpcEvm.getBlockNumber();
  let logs = 0;
  for (let i = 0; i < CHUNKS_PER_RUN && from <= head; i++) {
    let to = Math.min(head, from + CHUNK - 1);
    let found;
    for (;;) {
      try {
        found = await rpcEvm.getLogs({ address: V2.pool, fromBlock: from, toBlock: to });
      } catch (e) {
        if (/rate limit/i.test(String((e as Error)?.message))) return { logs, behind: head - from + 1, waiting: "RPC rate limit: resumes next run" };
        throw e;
      }
      // a provider may cut a large answer short: a page this full is read again over half the range before the cursor moves
      if (found.length < MAX_PAGE) break;
      if (to === from) throw new Error(`block ${to}: a full log page in one block; the cursor stays before it`);
      to = from + Math.floor((to - from) / 2);
    }
    if (found.length) {
      await rpc("lum_v2_put_logs", {
        p_logs: found.map((l) => ({ block: l.blockNumber, logIndex: l.index, tx: l.transactionHash, topics: l.topics, data: l.data })),
      });
    }
    await rpc("lum_set_cursor", { p_name: CURSOR, p_block: to });
    logs += found.length;
    from = to + 1;
  }
  return { logs, behind: Math.max(0, head - from + 1) };
}

/** Logs after `id`, in chain order (what the browser syncs from). */
export const v2LogsAfter = (id: number, limit = 2_000) => rpc<V2Log[]>("lum_v2_logs_after", { p_id: id, p_limit: limit });

async function allLogs() {
  const out: V2Log[] = [];
  for (let page = await v2LogsAfter(0, 5_000); page.length; page = await v2LogsAfter(page.at(-1)!.id, 5_000)) out.push(...page);
  return out;
}

/** Posts V2's association root when the approved deposit labels changed. */
export async function publishV2Association() {
  const gate = new Contract(V2.gate, GATE, evm());
  const topic = POOL.getEvent("Deposited")!.topicHash;
  const deposits = (await allLogs())
    .filter((l) => l.topics[0] === topic)
    .map((l) => {
      const e = POOL.parseLog(l)!;
      return { from: String(e.args.from).toLowerCase(), label: BigInt(e.args.label) };
    });
  const depositors = [...new Set(deposits.map((d) => d.from))];
  const { verdicts, errors } = await screen(depositors);
  const allowed = new Map(await Promise.all(depositors.map(async (a) => [a, Boolean(await gate.getFunction("allowed")(a))] as const)));
  const approved = (a: string) => verdicts[a]?.ok === true && allowed.get(a) === true;
  const labels = [FEE_LABEL, ...deposits.filter((d) => approved(d.from)).map((d) => d.label)];
  const report = { labels: labels.length, unscreened: depositors.filter((a) => !verdicts[a]).length, ...(errors.length ? { error: errors.join("; ").slice(0, 300) } : {}) };

  await ready();
  const root = hex(rootOf(labels.map(aspLeaf)));
  // recorded first (and kept recorded while the root stands: browsers need its labels to prove against it)
  await rpc("lum_v2_put_association", { p_root: root, p_labels: labels.map(String) });
  if (root === String(await gate.getFunction("latestAssociationRoot")()).toLowerCase()) return { idle: true, ...report };
  const tx = await sendOperator(V2.gate, GATE.encodeFunctionData("postAssociationRoot", [root]), "v2-association");
  return tx ? { posted: root, tx, ...report } : { waiting: "an operator transaction is still pending", ...report };
}

/** The newest recorded V2 association whose root the gate currently accepts, or null. */
export async function currentV2Association(): Promise<{ root: string; labels: string[] } | null> {
  const gate = new Contract(V2.gate, GATE, evm());
  for (const a of await rpc<{ root: string; labels: string[] }[]>("lum_v2_recent_associations", { p_limit: 8 })) {
    if (await gate.getFunction("isAssociationRoot")(a.root)) return a;
  }
  return null;
}
