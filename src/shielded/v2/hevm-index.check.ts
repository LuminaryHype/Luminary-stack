// bun src/shielded/v2/hevm-index.check.ts: PacedProvider answers eth_getLogs on the perps contracts from our log index
// and asks the chain only for the blocks past the index (in 1,000-block pieces), filtering topics like the RPC; other
// contracts go to the chain directly, and an unreachable index leaves the whole range to the chain.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

const DESK = "0x3a38BD0b3CB7b63E8097c7b1193805B80F4f4D71"; // HYPEREVM.TicketDesk (indexed)
const OTHER = "0x00000000000000000000000000000000000000aa";
const [T1, T2] = ["0x" + "11".repeat(32), "0x" + "22".repeat(32)];
const H = "0x" + "ab".repeat(32);
const log = (block: number, topic: string, address = DESK) => ({
  block,
  logIndex: 0,
  address: address.toLowerCase(),
  blockHash: H,
  tx: H,
  txIndex: 0,
  topics: [topic],
  data: "0x",
});
const rpcLog = (block: number, address: string) => ({
  ...log(block, T1, address),
  blockNumber: "0x" + block.toString(16),
  transactionHash: H,
  transactionIndex: "0x0",
  logIndex: "0x0",
  removed: false,
});

let indexUp = true;
const chainRanges: [number, number][] = [];
type Call = {
  id: number;
  method: string;
  params: { fromBlock: string; toBlock: string; address: string }[];
};
const answer = (url: URL, body: string): unknown => {
  if (url.pathname === "/index") {
    if (!indexUp) return null;
    const [from, to] = [Number(url.searchParams.get("from")), Number(url.searchParams.get("to"))];
    const upTo = Math.min(to, 100); // the index has reached block 100
    return {
      ok: true,
      data: {
        upTo,
        logs: [log(50, T1), log(60, T2)].filter((l) => l.block >= from && l.block <= upTo),
      },
    };
  }
  const one = (p: Call) => {
    if (p.method === "eth_chainId") return { jsonrpc: "2.0", id: p.id, result: "0x3e7" };
    const [a, b] = [Number(p.params[0]!.fromBlock), Number(p.params[0]!.toBlock)];
    assert.ok(b - a < 1_000, "the chain is never asked for more than 1,000 blocks");
    chainRanges.push([a, b]);
    return {
      jsonrpc: "2.0",
      id: p.id,
      result: 150 >= a && 150 <= b ? [rpcLog(150, p.params[0]!.address)] : [],
    };
  };
  const calls = JSON.parse(body) as Call | Call[];
  return Array.isArray(calls) ? calls.map(one) : one(calls);
};
const server = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const out = answer(new URL(req.url!, "http://x"), body);
    res
      .writeHead(out === null ? 502 : 200, { "content-type": "application/json" })
      .end(JSON.stringify(out));
  });
});
await new Promise<void>((r) => server.listen(0, r));
const port = (server.address() as AddressInfo).port;
process.env["HEVM_INDEX"] = `http://localhost:${port}/index`;
const { PacedProvider } = await import("./hyperevm");
const rpc = new PacedProvider(`http://localhost:${port}/rpc`, 999, {
  staticNetwork: true,
  batchMaxCount: 1,
});

let got = await rpc.getLogs({ address: DESK, topics: [T1], fromBlock: 1, toBlock: 2_500 });
assert.deepEqual(
  got.map((l) => l.blockNumber),
  [50, 150],
  "the index's log (topic-filtered) then the chain's",
);
assert.deepEqual(
  chainRanges,
  [
    [101, 1_100],
    [1_101, 2_100],
    [2_101, 2_500],
  ],
  "the chain serves only the blocks past the index",
);

chainRanges.length = 0;
got = await rpc.getLogs({ address: OTHER, fromBlock: 140, toBlock: 160 });
assert.deepEqual(
  got.map((l) => l.blockNumber),
  [150],
);
assert.deepEqual(
  chainRanges,
  [[140, 160]],
  "a contract the index does not watch goes to the chain",
);

indexUp = false;
chainRanges.length = 0;
got = await rpc.getLogs({ address: DESK, topics: [T1], fromBlock: 1, toBlock: 1_200 });
assert.deepEqual(
  got.map((l) => l.blockNumber),
  [150],
);
assert.deepEqual(
  chainRanges,
  [
    [1, 1_000],
    [1_001, 1_200],
  ],
  "an unreachable index leaves the whole range to the chain",
);

rpc.destroy();
server.close();
console.log(
  "hevm-index.check: ok (index first, chain only past it, topics filtered, falls back to the chain)",
);
