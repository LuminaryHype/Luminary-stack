import {
  type Filter,
  type JsonRpcPayload,
  JsonRpcProvider,
  type JsonRpcResult,
  type Log,
  id,
  toQuantity,
} from "ethers";

// Luminary V2 on HyperEVM mainnet (chain 999): the private perps deployment of 3 Dec 2026 (block 52,936,762), with the
// perps desks replaced on 4 Dec 2026 by ones using the HyperEVM verifier builds and order proofs bound to their sealed
// copies (DeployV2Perps.s.sol). Only the contracts
// the app, the relayer and the keepers use; all of them are public on chain.

const RANGE = 1_000; // HyperEVM's public RPC refuses eth_getLogs over wider ranges
// a refusal worth retrying: a rate limit, or "invalid block height" (a node behind the one that answered the block number)
const limited = (m: string) => /rate limit|-32005|429|too many|invalid block height/i.test(m);
const pause = (i: number) => new Promise((r) => setTimeout(r, 1_000 * 2 ** i));

// our server's index of the perps contracts' logs (server/luminary/v2/hevm.ts); keepers can point HEVM_INDEX elsewhere
const INDEX_URL =
  typeof window !== "undefined"
    ? "/api/v2/hevm-logs"
    : (globalThis.process?.env["HEVM_INDEX"] ?? "https://useluminaries.com/api/v2/hevm-logs");

type IndexedLog = {
  block: number;
  logIndex: number;
  address: string;
  blockHash: string;
  tx: string;
  txIndex: number;
  topics: string[];
  data: string;
};
type RpcFilter = {
  address?: string | string[];
  topics?: (string | string[] | null)[];
  fromBlock?: string;
  toBlock?: string;
  blockHash?: string;
};

/** Whether a log's topics match an eth_getLogs topic filter (null matches anything, a list any of its entries). */
export const topicsMatch = (topics: string[], want: RpcFilter["topics"] = []) =>
  want.every(
    (t, i) =>
      t === null ||
      (Array.isArray(t) ? t : [t]).some((x) => x.toLowerCase() === topics[i]?.toLowerCase()),
  );

/**
 * The provider for HyperEVM's public RPC, which throttles hard (about 100 requests a minute per address, far fewer log
 * reads) and serves 1,000 blocks an eth_getLogs:
 * - eth_getLogs on the perps contracts (INDEXED) is served from our server's index, and only the blocks the index has
 *   not reached yet (usually the last few seconds) are asked of the chain, in 1,000-block pieces. If the index cannot
 *   be reached, the chain serves the whole range. Logs are on chain either way; the index only saves the reads.
 * - any request the RPC rate-limits is retried: up to 6 times, 1 s doubling to 32 s. Other errors pass through.
 */
export class PacedProvider extends JsonRpcProvider {
  override async _send(payload: JsonRpcPayload | JsonRpcPayload[]): Promise<JsonRpcResult[]> {
    const list = Array.isArray(payload) ? payload : [payload];
    const served = await Promise.all(list.map((p) => this.fromIndex(p)));
    if (served.every((s) => !s)) return this.paced(payload);
    const rest = list.filter((_, i) => !served[i]);
    const got = rest.length ? await this.paced(rest) : [];
    return list.map((p, i) => served[i] ?? got.find((r) => r.id === p.id) ?? got[rest.indexOf(p)]!);
  }

  private async paced(payload: JsonRpcPayload | JsonRpcPayload[]): Promise<JsonRpcResult[]> {
    for (let i = 0; ; i++) {
      try {
        const r = await super._send(payload);
        const hit = r.some((x) => {
          const e = (x as { error?: { code?: number; message?: string } }).error;
          return !!e && (e.code === -32005 || limited(e.message ?? ""));
        });
        if (!hit || i >= 6) return r;
      } catch (e) {
        if (i >= 6 || !limited(String((e as Error).message))) throw e;
      }
      await pause(i);
    }
  }

  /** An eth_getLogs answered from the index plus the chain for the blocks past it; null when the index cannot serve it. */
  private async fromIndex(p: JsonRpcPayload): Promise<JsonRpcResult | null> {
    if (p.method !== "eth_getLogs") return null;
    const f = (p.params as RpcFilter[])[0]!;
    const addresses = [f.address ?? []].flat().map((a) => a.toLowerCase());
    const hex = /^0x[0-9a-f]+$/i;
    if (
      f.blockHash ||
      !addresses.length ||
      !addresses.every((a) => WATCHED.has(a)) ||
      !hex.test(f.fromBlock ?? "") ||
      !hex.test(f.toBlock ?? "")
    )
      return null;
    const from = Number(f.fromBlock);
    const to = Number(f.toBlock);
    const logs: unknown[] = [];
    let next = from;
    try {
      while (next <= to) {
        const r = (await (
          await fetch(`${INDEX_URL}?address=${addresses.join(",")}&from=${next}&to=${to}`)
        ).json()) as { ok: boolean; data: { upTo: number; logs: IndexedLog[] } };
        if (!r.ok) break;
        for (const l of r.data.logs)
          if (topicsMatch(l.topics, f.topics))
            logs.push({
              address: l.address,
              blockNumber: toQuantity(l.block),
              blockHash: l.blockHash,
              transactionHash: l.tx,
              transactionIndex: toQuantity(l.txIndex),
              logIndex: toQuantity(l.logIndex),
              topics: l.topics,
              data: l.data,
              removed: false,
            });
        if (r.data.upTo < next) break; // the index has not reached `next` yet
        next = r.data.upTo + 1;
      }
    } catch {
      // the index is unreachable: the chain serves what is left
    }
    for (let a = next; a <= to; a += RANGE) {
      const piece = {
        ...p,
        params: [
          { ...f, fromBlock: toQuantity(a), toBlock: toQuantity(Math.min(to, a + RANGE - 1)) },
        ],
      };
      const [r] = await this.paced(piece);
      if (!r || "error" in r) return { ...(r as JsonRpcResult), id: p.id };
      logs.push(...(r.result as unknown[]));
    }
    return { id: p.id, result: logs };
  }
}

/** The provider for `url`: paced (and index-served) on HyperEVM's public RPC, a plain one elsewhere. */
export const rpcFor = (url: string, chainId?: number) =>
  url.includes("rpc.hyperliquid.xyz")
    ? new PacedProvider(url, chainId, { staticNetwork: true })
    : new JsonRpcProvider(url, chainId, { staticNetwork: true });

/** eth_getLogs, paced like PacedProvider even on a plain provider (a paced one already retries by itself). */
export async function getLogsPaced(rpc: JsonRpcProvider, filter: Filter): Promise<Log[]> {
  for (let i = 0; ; i++) {
    try {
      return await rpc.getLogs(filter);
    } catch (e) {
      if (rpc instanceof PacedProvider || i >= 6 || !limited(String((e as Error).message))) throw e;
      await pause(i);
    }
  }
}

export const HYPEREVM = {
  chainId: 999,
  rpcUrl: "https://rpc.hyperliquid.xyz/evm",
  deployBlock: 52_936_762,
  PoolV2H: "0x0aD2E81aBAE1e4709aC8B557DD391aAD90bB623e",
  TicketDesk: "0x3a38BD0b3CB7b63E8097c7b1193805B80F4f4D71",
  TicketBook: "0xf72d72af3d9176f398Dd3d541DB33F4AF8977Dd7",
  PositionDesk: "0xdDc5a64d4CAB2848F306565C3efB0FeF807Fb29f",
  CoreDesk: "0x6824eBebbda9218cF560e9baa9796e21a7d3d177",
  MarketRegistry: "0x36712BB0b206a73531825b2389d5502d22e7E77A",
  RefReader: "0x412A6dF56cb56aB0963D3a0fc02566914E67F0a0",
  // the stock desk (HyperCore's xyz dex, HIP-3; contracts/script/DeployV2Stocks.s.sol, deployed 7 Dec 2026)
  StockTicketDesk: "0xB1d9F88B323dF8B0ed15eF5786297e445AaE5d1e",
  StockTicketBook: "0x70E7bCc07Fa7804Bb35F6336D8aF6dE16bbCFF8d",
  StockPositionDesk: "0xE1660c48465EFF366C9b58D56df6BAeb0772855e",
  StockCoreDesk: "0x8559A7098365F5F2c196f2a829B5259c1d1bC4FB",
  // Private Outcomes (OutcomeDesk, HIP-4): deployed 7 Dec 2026 (DeployV2Outcomes.s.sol), replacing the 3 Dec desk
  OutcomeDesk: "0xC5634bD0Ab5C3752b50e8610dA795b7395A41f42",
  // owner of MarketRegistry and OutcomeDesk since the hand-off to the Safe (contracts/script/HandOverV2.s.sol, 9 Dec 2026);
  // the timelock (48 h) does anything through it, its lister only lists a new weekly outcome (scripts/list-outcome.ts)
  OutcomeAdmin: "0xaCDE57Af3198F378cf95842a7572E9BB613789C0",
  // V2's owner since 9 Dec 2026: a 48-hour TimelockController whose only proposer, canceller and executor is the 2-of-3
  // Safe (V1's, same address on both chains); the alert job reports everything queued on it
  Timelock: "0x584E30d298d3772A54c436f9e5bE7c4a5dac56f4",
  Safe: "0x6Cc54Bb49D9f26b2968A09F2019021D77381EA97",
  LaneDeskH: "0xe47A85359F83719FbfB257d70FD7e99E70E23E5E", // replaced 4 Dec 2026 (DeployLaneH): exit-signed lanes, dedicated attester
  usdc: "0xb88339CB7199b77E23DB6E890353E22632Ba630f", // Circle USDC, 6 decimals
  // the perps keeper's operator sealing keys (public halves; scripts/perps-operator-keys.ts): ticket orders are sealed to
  // them, and only the keeper that derives them from its own key (scripts/ticket-keeper.ts) can open them
  operatorViewPub: "0x029b30fa470caee6d5bf071391d3217979a22cecd4121c9b58b04b20187fee338f",
  operatorPqPub:
    "0x2e3a16551c4d9eda81aa4a2d50a320a20b638e81003fb7b27c14b699a4812873bb549c529c4625a34cbcfb99652670c806eac35a57460b0c1fef5737480834139c3e58a28f3947301ee4bc6b863a90357f42b72096bc5dffd47719553cf65322739c230c636430023bfd3512d832c860f79506810e849192ca83ad7598c84163bfead8666e457af4417907f86e3a9a0be2c10bb2a934f42567dcd8a059a03cf00ac26c2285e06a191eb579ca77ccb52b2ac5d44027f4633d631ae1a0045c4879e87c3c7bb69a42672caf1b4a2b1c58d43231745a0dd5c85878061862f98682066b8a6152251badd390a6d19076b933a9977c110dbbc7e0345df6d4909a352f55896d59d24267fa48f84183b22cad4c96ae46b201cbd426375c4e1f0c4d4ee958d6e44f0dc8a333a95d03db8bd0f417a3940311264a13665b3a88136e980a105886debc21e73a6293896c72288350a05e58018494eabd10666466847fbf2b468bc60182ba0348e3022e158d6d05407f864fbfa005345527d86b608b260e4286a6ad3349e985cd0bb09888488ab9c86f33343d86238c16f3be54544a8de781e32306d777b7816315b936b6db7152570791704168eb6b1e864a8b6f1585b5f40a0b3738cb818671479b96d6794d5b3bba1c0f52ea735261843a6376bbc86d6b481781760929e1cbcaec67d957143d02c3dc7662a5f9ca229a53c20c4e73c32b1c34b4997bc383b276253c921ada9a6792122b4a1b4b103ae10bbc2238c8a126aef48288bb7905cfd71113e5a796eb01b8a322ada703542883cd40739542c179a7a9709a563d41a7f1d31e3f0262fd5a570f2a901bf6ae6e19ce71db03cc284c93344e05179c3e0036c106afeeb589eadba728d6778fc3331b154212c139183645b827ba56914be13079941c0ad83a73eeab537536b57feaabecf9397c0c8fa28c1575fa3e89e0634ce38f19618ba931a92eb7c368c1981981622cfc644ff7409bc4c1ded3b3835abb0d762d2823ac767a8f69483e04c94fdc037dade2361ba1ceab0a2325d710f8906ea7109996119fc832089160ca9a51129be54ed3a9995cfc75d5433f7102563a40a294bb60e86116994b9e312a63c81198f5c1cf464b9d91bcbe311143a94027b6a07004843642eb814548c843615d6e00687a79344c7891ca5bb96dd6c764434a76986684e3742cca7711b7602f69c7e7a014e2d872586a4add560722c25772651bc1d41c97b03b13a520f6d9b8c22903312ba11a1c9731264499056d8c69cc675aadbcb5086e0930b103bf326023a7f399d4cc5e22543e24828ee7311df6f72a311b0eccd001079222ae5c9a64754e5cf7870a59400ce19a99b92156c421b6236cbef62e5fb8960fdc86a226121cb9a1da5a6ca38386158c314cf95b8ff1594530387a1bbcb0cc5daf205ac90cad86ea467037974a983b534a528e30690463331268aa9246c345bc873e778f03f1155df16d06f4170042cf1c3087617c54dc8416107b8620c023d82c31f5459c38d12f8094873a12c4e2b94cc1baa8c403c4b42c811dd65cba044aa8761363c02e02072816bc376fb23697eb243a5176f3054da3c9a0872c559980737fe3913cf62b23002247f63305b3b8f71cb3f94298d3aba0159cc1be5f00d3a2e2c45d30eaa6a6d4eda4430830a3ee",
} as const;

/** The contracts whose logs our server indexes (everything the app and keepers scan; not USDC). */
export const INDEXED = [
  HYPEREVM.PoolV2H,
  HYPEREVM.TicketDesk,
  HYPEREVM.TicketBook,
  HYPEREVM.PositionDesk,
  HYPEREVM.CoreDesk,
  HYPEREVM.MarketRegistry,
  HYPEREVM.LaneDeskH,
  // the stock desk
  HYPEREVM.StockTicketDesk,
  HYPEREVM.StockTicketBook,
  HYPEREVM.StockPositionDesk,
  HYPEREVM.StockCoreDesk,
  // Private Outcomes (added 7 Dec 2026: the set changed, so the index starts again from the deploy block)
  HYPEREVM.OutcomeDesk,
].filter(Boolean);
const WATCHED = new Set(INDEXED.map((a) => a.toLowerCase()));
/**
 * The index's cursor: named after the contract set, so a changed set is indexed again from the deploy block. That takes
 * hours at the public RPC's pace, and until then the keepers and browsers read the gap from the RPC themselves and get
 * rate-limited (7 Dec 2026: the keeper stalled 25 minutes). When the change only adds a new contract, start the new
 * cursor where nothing is missing instead (the logs are stored once, not per cursor): before the deploy, with the old
 * cursor past the new contract's creation block, `select lum_set_cursor('<new cursor>', <creation block> - 1)`.
 */
export const INDEX_CURSOR = `hevm_logs_${id(INDEXED.join()).slice(2, 10)}`;
