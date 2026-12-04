// V2 perps on HyperEVM: the server's own log index. HyperEVM's public RPC serves 1,000 blocks an eth_getLogs and
// throttles log reads hard, so this job reads the perps contracts' logs once, slowly, and stores them; the keepers and
// browsers read them from /api/v2/hevm-logs (PacedProvider in src/shielded/v2/hyperevm.ts does it for them).
import { JsonRpcProvider } from "ethers";
import { HYPEREVM, INDEXED, INDEX_CURSOR, getLogsPaced } from "@/shielded/v2/hyperevm";
import { rpc } from "../db";

const RANGE = 1_000; // the public RPC's widest eth_getLogs
const BUDGET_MS = 50_000; // the job runs every minute: catch up for 50 s, then hand over to the next run
const LIMIT = 10_000;
const FOLLOW_MS = 3_000;

export interface HevmLog {
  block: number;
  logIndex: number;
  address: string;
  blockHash: string;
  tx: string;
  txIndex: number;
  topics: string[];
  data: string;
}

/** Indexes the perps contracts' logs from the cursor towards the head, for at most BUDGET_MS. */
export async function indexHevm() {
  const started = Date.now();
  // a plain provider: a PacedProvider would serve eth_getLogs from this very index
  const chain = new JsonRpcProvider(HYPEREVM.rpcUrl, HYPEREVM.chainId, { staticNetwork: true });
  await rpc("lum_init_cursor", { p_name: INDEX_CURSOR, p_block: HYPEREVM.deployBlock - 1 });
  let from = Number(await rpc<number>("lum_get_cursor", { p_name: INDEX_CURSOR })) + 1;
  let head = await chain.getBlockNumber();
  let logs = 0;
  while (Date.now() - started < BUDGET_MS) {
    if (from > head) {
      // caught up: follow the head for the rest of the run, so callers ask the chain for a few blocks at most
      await new Promise((r) => setTimeout(r, FOLLOW_MS));
      head = await chain.getBlockNumber();
      continue;
    }
    const to = Math.min(head, from + RANGE - 1);
    let found;
    try {
      found = await getLogsPaced(chain, { address: [...INDEXED], fromBlock: from, toBlock: to });
    } catch (e) {
      if (/rate limit|-32005/i.test(String((e as Error)?.message)))
        return { logs, behind: head - from + 1, waiting: "RPC rate limit: resumes next run" };
      throw e;
    }
    await rpc("lum_v2_hevm_put", {
      p_cursor: INDEX_CURSOR,
      p_to: to,
      p_logs: found.map((l) => ({
        block: l.blockNumber,
        logIndex: l.index,
        address: l.address,
        blockHash: l.blockHash,
        tx: l.transactionHash,
        txIndex: l.transactionIndex,
        topics: l.topics,
        data: l.data,
      })),
    });
    logs += found.length;
    from = to + 1;
  }
  return { logs, head: from - 1, behind: Math.max(0, head - from + 1) };
}

/**
 * The indexed logs of `addresses` in [from, to], and `upTo`: the last block they cover completely (the index head, or
 * less when the answer was cut at LIMIT logs). The caller reads blocks past `upTo` again, from here or the chain.
 */
export async function hevmLogs(addresses: string[], from: number, to: number) {
  const head = Number(
    (await rpc<number | null>("lum_get_cursor", { p_name: INDEX_CURSOR })) ??
      HYPEREVM.deployBlock - 1,
  );
  const end = Math.min(to, head);
  if (from > end) return { upTo: end, logs: [] as HevmLog[] };
  const logs = await rpc<HevmLog[]>("lum_v2_hevm_logs", {
    p_addresses: addresses.map((a) => a.toLowerCase()),
    p_from: from,
    p_to: end,
    p_limit: LIMIT + 1,
  });
  if (logs.length <= LIMIT) return { upTo: end, logs };
  const last = logs[LIMIT]!.block; // cut before the block the limit fell in, so every block returned is whole
  return { upTo: last - 1, logs: logs.filter((l) => l.block < last) };
}
