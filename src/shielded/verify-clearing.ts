// "Verify it yourself": re-checks an auction's clearing proof in the browser, trusting neither our server nor the
// chain's verifier. From the public chain alone it reads the settlement transaction (the proof and the clearing it
// carries), rebuilds the proof's public inputs exactly as AuctionPool._clearingInputs does, and runs the UltraHonk
// verifier for auction_clear with bb.js. It also derives the verification key from the published circuit and checks
// every word of it is a constant in the deployed verifier's code, so the key used here is the one the chain uses.
// bb.js and the circuit (a few megabytes) load only when a check runs.
import { Contract, Interface, JsonRpcProvider, getBytes, hexlify, zeroPadValue, toBeHex, id as topicOf } from "ethers";

export const ORDERS = 64; // AuctionPool.ORDERS

export interface Clearing {
  pStar: bigint;
  crossedQty: bigint;
  fills: string[];
  residuals: string[];
  rolls: boolean[];
  feeNote: string;
  roll: boolean;
  excluded: bigint;
}

/** Everything _clearingInputs reads: the auction's pinned storage, the markets' units, the order list, the fee owner and
 * the clearing from the settlement calldata. */
export interface ClearingSource {
  asset: string;
  assetUnit: bigint;
  quote: string;
  quoteUnit: bigint;
  refUsd: bigint;
  capBps: bigint;
  quoteUsd: bigint;
  feeBps: bigint;
  list: string[];
  feeOwner: string;
  clearing: Clearing;
}

const word = (v: bigint | string | boolean) =>
  typeof v === "string" ? zeroPadValue(v, 32).toLowerCase() : toBeHex(typeof v === "boolean" ? (v ? 1n : 0n) : v, 32);

/** auction_clear's public inputs in circuit order: AuctionPool._clearingInputs in TypeScript. */
export function clearingInputs(s: ClearingSource): string[] {
  const c = s.clearing;
  const zero = word(0n);
  const inputs = [word(s.asset), word(s.assetUnit), word(s.quote), word(s.quoteUnit), word(s.refUsd), word(s.capBps), word(s.quoteUsd), word(s.feeBps), word(c.pStar), word(c.crossedQty)];
  const excluded = (i: number) => ((c.excluded >> BigInt(i)) & 1n) === 1n;
  const block = (f: (i: number) => string) => Array.from({ length: ORDERS }, (_, i) => f(i));
  inputs.push(...block((i) => (i < s.list.length && !excluded(i) ? word(s.list[i]!) : zero))); // an excluded slot proves as empty
  inputs.push(...block((i) => word(c.fills[i]!)), ...block((i) => word(c.residuals[i]!)), ...block((i) => word(c.rolls[i]!)));
  inputs.push(word(s.feeOwner), word(c.feeNote), word(c.roll));
  return inputs;
}

/** Fairness watch: the order slots a settlement left out (set in `excluded` and holding an order). */
export const leftOutSlots = (list: string[], excluded: bigint) =>
  list.flatMap((c, i) => (BigInt(c) !== 0n && ((excluded >> BigInt(i)) & 1n) === 1n ? [i] : []));

/** Everything RfqDesk._inputs reads (rfq_cross): the block's pinned storage, the two slots and the settle calldata. */
export interface RfqSource {
  asset: string;
  assetUnit: bigint;
  quote: string;
  quoteUnit: bigint;
  refUsd: bigint;
  quoteUsd: bigint;
  feeBps: bigint;
  crossedQty: bigint;
  list: string[]; // the block's two slots
  fills: string[];
  residuals: string[];
  feeOwner: string;
  feeNote: string;
}

/** rfq_cross's public inputs in circuit order: RfqDesk._inputs in TypeScript. A block crosses whole at the reference or
 * refunds both sides, so there is no price to prove: the reference is the price. */
export function rfqInputs(s: RfqSource): string[] {
  const slot = (i: number) => (i < s.list.length ? word(s.list[i]!) : word(0n));
  return [
    word(s.asset), word(s.assetUnit), word(s.quote), word(s.quoteUnit), word(s.refUsd), word(s.quoteUsd), word(s.feeBps), word(s.crossedQty),
    slot(0), slot(1), word(s.fills[0]!), word(s.fills[1]!), word(s.residuals[0]!), word(s.residuals[1]!), word(s.feeOwner), word(s.feeNote),
  ];
}

const DESK = new Interface([
  "function settle(uint256 id, bytes32[2] fills, bytes32[2] residuals, bytes32 feeNote, uint256 crossedQty, bytes proof, bytes notes)",
  "function rfqVerifier() view returns (address)",
]);

const POOL = new Interface([
  "event AuctionSettled(uint256 indexed id, uint256 pStar, uint256 crossedQty, uint64 excluded, bytes notes)",
  "function settleAuction(uint256 id, (uint256 pStar, uint256 crossedQty, bytes32[64] fills, bytes32[64] residuals, bool[64] rolls, bytes32 feeNote, bool roll, uint64 excluded) c, uint256 rollInto, bytes proof, bytes notes)",
  "function auctions(uint256 id) view returns ((address asset, uint64 callTime, uint8 kind, bool settled, bool voided, address quote, uint64 callBlock, uint16 capBps, uint16 feeBps, uint64 refUsd, uint64 quoteUsd, uint64 pinnedAt, uint16 live))",
  "function markets(address token) view returns (address feed, uint88 unit, bool listed, uint16 capBps, uint32 maxAge)",
  "function orderList(uint256 id) view returns (bytes32[])",
  "function feeOwner() view returns (bytes32)",
  "function clearVerifier() view returns (address)",
]);
const LOG_CHUNK = 5_000_000; // public RPCs cap a log query's block range

export type Settlement = {
  id: number;
  txHash: string;
  block: number;
  proof: string;
  inputs: string[];
  verifier: string;
} & ({ kind: "clear"; circuit: "auction_clear"; source: ClearingSource } | { kind: "rfq"; circuit: "rfq_cross"; source: RfqSource });

/** Reads auction `id`'s settlement from the chain: a call auction settled through settleAuction (auction_clear), or an
 * RFQ block settled through RfqDesk (rfq_cross); null if it has not settled. State is read at the block before the
 * settlement, as the contract saw it. */
export async function readSettlement(rpcUrl: string, pool: string, id: number, fromBlock: number, desk?: string): Promise<Settlement | null> {
  const rpc = new JsonRpcProvider(rpcUrl, undefined, { staticNetwork: true });
  const head = await rpc.getBlockNumber();
  const topics = [topicOf("AuctionSettled(uint256,uint256,uint256,uint64,bytes)"), toBeHex(id, 32)];
  let log: { transactionHash: string; blockNumber: number } | undefined;
  for (let from = fromBlock; from <= head && !log; from += LOG_CHUNK) [log] = await rpc.getLogs({ address: pool, topics, fromBlock: from, toBlock: Math.min(head, from + LOG_CHUNK - 1) });
  if (!log) return null;
  const tx = await rpc.getTransaction(log.transactionHash);
  if (!tx) return null;
  if (desk && tx.to?.toLowerCase() === desk.toLowerCase()) return readRfq(rpc, pool, desk, id, log, tx.data);
  if (tx.to?.toLowerCase() !== pool.toLowerCase()) return null;
  const call = POOL.parseTransaction({ data: tx.data });
  if (call?.name !== "settleAuction") return null;
  const c = call.args[1];
  const at = { blockTag: log.blockNumber - 1 };
  const p = new Contract(pool, POOL, rpc);
  const a = await p.getFunction("auctions")(id, at);
  const [assetMarket, quoteMarket, list, feeOwner, verifier] = await Promise.all([
    p.getFunction("markets")(a.asset, at),
    p.getFunction("markets")(a.quote, at),
    p.getFunction("orderList")(id, at),
    p.getFunction("feeOwner")(at),
    p.getFunction("clearVerifier")(at),
  ]);
  const source: ClearingSource = {
    asset: a.asset,
    assetUnit: assetMarket.unit,
    quote: a.quote,
    quoteUnit: quoteMarket.unit,
    refUsd: a.refUsd,
    capBps: a.capBps,
    quoteUsd: a.quoteUsd,
    feeBps: a.feeBps,
    list: [...list],
    feeOwner,
    clearing: { pStar: c.pStar, crossedQty: c.crossedQty, fills: [...c.fills], residuals: [...c.residuals], rolls: [...c.rolls], feeNote: c.feeNote, roll: c.roll, excluded: c.excluded },
  };
  return { id, kind: "clear", circuit: "auction_clear", txHash: log.transactionHash, block: log.blockNumber, proof: hexlify(call.args[3]), inputs: clearingInputs(source), source, verifier };
}

async function readRfq(rpc: JsonRpcProvider, pool: string, desk: string, id: number, log: { transactionHash: string; blockNumber: number }, data: string): Promise<Settlement | null> {
  const call = DESK.parseTransaction({ data });
  if (call?.name !== "settle" || Number(call.args[0]) !== id) return null;
  const at = { blockTag: log.blockNumber - 1 };
  const p = new Contract(pool, POOL, rpc);
  const a = await p.getFunction("auctions")(id, at);
  const [assetMarket, quoteMarket, list, feeOwner, verifier] = await Promise.all([
    p.getFunction("markets")(a.asset, at),
    p.getFunction("markets")(a.quote, at),
    p.getFunction("orderList")(id, at),
    p.getFunction("feeOwner")(at),
    new Contract(desk, DESK, rpc).getFunction("rfqVerifier")(at),
  ]);
  const source: RfqSource = {
    asset: a.asset,
    assetUnit: assetMarket.unit,
    quote: a.quote,
    quoteUnit: quoteMarket.unit,
    refUsd: a.refUsd,
    quoteUsd: a.quoteUsd,
    feeBps: a.feeBps,
    crossedQty: call.args[4],
    list: [...list],
    fills: [...call.args[1]],
    residuals: [...call.args[2]],
    feeOwner,
    feeNote: call.args[3],
  };
  return { id, kind: "rfq", circuit: "rfq_cross", txHash: log.transactionHash, block: log.blockNumber, proof: hexlify(call.args[5]), inputs: rfqInputs(source), source, verifier };
}

export interface Check {
  ok: boolean; // the proof verifies against the rebuilt inputs
  ms: number;
  vkHash: string; // keccak of the verification key derived from the published circuit
  vkInVerifier: boolean | null; // every key word is a constant in the deployed verifier (null: code not given)
}

const CIRCUITS = {
  deposit: () => import("./circuits/deposit.json"),
  transact: () => import("./circuits/transact.json"),
  order_validity: () => import("./circuits/order_validity.json"),
  reclaim: () => import("./circuits/reclaim.json"),
  tree_update: () => import("./circuits/tree_update.json"),
  auction_clear: () => import("./circuits/auction_clear.json"),
  rfq_cross: () => import("./circuits/rfq_cross.json"),
};
export type Circuit = keyof typeof CIRCUITS;

let api: Promise<import("@aztec/bb.js").Barretenberg> | undefined;
async function backendOf(circuit: Circuit) {
  const { Barretenberg, UltraHonkBackend } = await import("@aztec/bb.js");
  const threads = typeof crossOriginIsolated !== "undefined" && crossOriginIsolated ? Math.max(1, Math.min(navigator.hardwareConcurrency || 1, 8)) : 1;
  api ??= Barretenberg.new({ threads });
  return new UltraHonkBackend(((await CIRCUITS[circuit]()).default as { bytecode: string }).bytecode, await api);
}

// every bb.js call goes through this queue: one instance is shared, so two checks never interleave on it
let queue: Promise<unknown> = Promise.resolve();
const serial = <T,>(f: () => Promise<T>): Promise<T> => {
  const run = queue.then(f, f);
  queue = run.catch(() => {});
  return run;
};

/** The verification key bb.js derives from a published circuit (EVM target, as the on-chain verifiers). */
export const verificationKeyOf = (circuit: Circuit) => serial(async () => (await backendOf(circuit)).getVerificationKey({ verifierTarget: "evm" }));

/** Verifies a settlement proof with bb.js against its published circuit (auction_clear or rfq_cross). `verifierCode` is
 * the deployed verifier's runtime code (eth_getCode); its constants must include every word of the key. */
export function verifyProof(circuit: Circuit, proof: string, inputs: string[], verifierCode?: string): Promise<Check> {
  return serial(() => verifyNow(circuit, proof, inputs, verifierCode));
}
export const verifyClearing = (proof: string, inputs: string[], verifierCode?: string) => verifyProof("auction_clear", proof, inputs, verifierCode);
async function verifyNow(circuit: Circuit, proof: string, inputs: string[], verifierCode?: string): Promise<Check> {
  const { keccak256 } = await import("ethers");
  const backend = await backendOf(circuit);
  const t = performance.now();
  const ok = await backend.verifyProof({ proof: getBytes(proof), publicInputs: inputs }, { verifierTarget: "evm" });
  const ms = Math.round(performance.now() - t);
  const vk = await backend.getVerificationKey({ verifierTarget: "evm" });
  return { ok, ms, vkHash: keccak256(vk), vkInVerifier: verifierCode === undefined ? null : keyInCode(vk, verifierCode) };
}

/** The constants a contract's code pushes, read instruction by instruction (so bytes inside another push's data never
 * count), each without leading zero bytes, as the compiler emits them. */
export function pushConstants(code: string): string[] {
  const b = getBytes(code.startsWith("0x") ? code : "0x" + code);
  const out: string[] = [];
  for (let i = 0; i < b.length; i++) {
    const op = b[i]!;
    if (op === 0x5f) out.push("");
    else if (op >= 0x60 && op <= 0x7f) {
      const n = op - 0x5f;
      out.push(hexlify(b.subarray(i + 1, i + 1 + n)).slice(2).replace(/^(00)+/, ""));
      i += n;
    }
  }
  return out;
}

/** The key is the one the verifier was generated with: every 32-byte word of it is a constant the code pushes, and its
 * curve-point words (longer than 4 bytes) are pushed in the key's order. A light check that runs anywhere;
 * contracts/script/PostDeployCheck.s.sol compares each verifier's whole code with the build, byte for byte. */
export function keyInCode(vk: Uint8Array, code: string) {
  const pushed = pushConstants(code);
  const set = new Set(pushed);
  const words: string[] = [];
  for (let i = 0; i < vk.length; i += 32) words.push(hexlify(vk.subarray(i, i + 32)).slice(2).replace(/^(00)+/, ""));
  if (!words.every((w) => set.has(w))) return false;
  const long = words.filter((w) => w.length > 8);
  let j = 0;
  for (const x of pushed) if (j < long.length && x === long[j]) j++;
  return j === long.length;
}
