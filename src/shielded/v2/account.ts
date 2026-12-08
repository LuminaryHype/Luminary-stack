// The V2 account (M12 stage 1): one shielded account on a deployed PoolV2, read from the chain and acting on it.
// Keys come from one wallet signature (V1's, so the same account spans V1 and V2). The pool's tree and this account's
// notes are rebuilt from the pool's own events: `Committed` gives every leaf in order, `Deposited` this wallet's deposits
// (their blinding derives from the account's blind key and the deposit's nonce), and `Transacted` memos carry each
// output's opening sealed to its owner's viewing key, so a note sent here is found from the chain alone. Spent status is
// the pool's `spent` map. Deposit, private transfer (to a shielded address) and withdraw build their witnesses here, are
// proven by the injected prover and sent by the injected signer. Asset notes for spot; margin notes (the perps balance)
// deposit, move, split and withdraw the same way, and travel between the Elysium and HyperEVM pools over the lane
// (LaneDesk): each lane pays a fresh exit address derived from this account's keys, so its arrival is found from the
// chain like a deposit.
import { AbiCoder, Contract, Interface, JsonRpcProvider, Wallet, ZeroAddress, getAddress, getBytes, hexlify, keccak256, randomBytes, toUtf8Bytes } from "ethers";
import { type ShieldedKeys, seal } from "../crypto";
import { DEPOSIT_DOMAIN } from "../ledger";
import { DEPTH, FIELD, aspLeaf, blind, hex, nullifier, orderNullifier, pathOf, rootOf } from "../protocol";
import { transactContext } from "./claim";
import type { SealedOrder } from "./keeper";
import { NOTE_KIND, noteV2, orderV2, outcomeAsset, outcomeNote } from "./notes";
import { laneHash } from "./lane";
import { closeOrder, commitTicketOrder, ticketNote, type TicketOrder } from "./ticketNotes";
import { checkPqKey, openAny, parseAnyAddress, pqAddress, pqKeys, resultKey, sealPQ } from "./pq";
import { V2Account } from "./sdk";
import { getLogsPaced, rpcFor } from "./hyperevm";
import { takeBack } from "./perpsCalls";
import { type FundingEvent, liqBucket, liqLevel, ticketValue, withinLeverage } from "./tickets";

const ASSET = NOTE_KIND.Asset;
/** A lane's arrival note: blind(blindKey, LANE_DOMAIN + j) for this account's j-th exit address. */
const LANE_DOMAIN = 1n << 128n;
/** How many exit addresses a sync looks at (one per lane this account has sent). */
export const LANE_SCAN = 64;
const LANE = new Interface([
  "event LaneOut(uint256 indexed id, uint256 destChain, address destDesk, address destAsset, uint8 kind, uint256 amount, address exit, bytes32 lane)",
  "function laneCount() view returns (uint256)",
  "function laneContext(uint256,uint256,address,address,uint8,address) view returns (bytes32)",
  "function pool() view returns (address)",
  "function status(bytes32) view returns (uint8)",
  "function laneOut(tuple(bytes32 root, bytes32 aspRoot, bytes32[2] nullifiers, bytes32[2] outputs, uint8 kind, address asset, uint256 amount, uint256 destChain, address destDesk, address destAsset, address exit) o, bytes proof)",
  "function complete(tuple(uint256 srcChain, address srcDesk, address srcAsset, uint256 id, uint256 destChain, address destDesk, address destAsset, uint8 kind, uint256 amount, address exit) l, bytes32 commitment, bytes depositProof, bytes exitSig)",
  "function exitDigest(bytes32 lane, bytes32 commitment) view returns (bytes32)",
]);
const POOL = new Interface([
  "event Committed(uint256 indexed index, bytes32 commitment)",
  "event Deposited(address indexed from, uint8 kind, address indexed asset, uint256 amount, bytes32 commitment, uint256 label)",
  "event Transacted(bytes32 indexed nullifier0, bytes32 indexed nullifier1, uint8 kind, address indexed asset, address to, uint256 released, address relayer, uint256 fee, bytes memo)",
  "function treeSize() view returns (uint256)",
  "function root() view returns (bytes32)",
  "function spent(bytes32) view returns (bool)",
  "function depositNonce(address) view returns (uint256)",
  "function depositLabel(address) view returns (uint256)",
  "function deposit(uint8,address,uint256,bytes32,bytes) payable",
  "function transact(tuple(bytes32 root, bytes32 aspRoot, bytes32[2] nullifiers, bytes32[2] outputs, uint8 kind, address asset, uint256 released, uint256 fee, address to, address relayer),bytes,bytes)",
  "function ragequit(tuple(bytes32 root, bytes32 aspRoot, bytes32[2] nullifiers, bytes32[2] outputs, uint8 kind, address asset, uint256 released, uint256 fee, address to, address relayer),uint256,bytes,bytes)",
  "event OrderResting(uint256 indexed id, uint256 slot, bytes32 commitment, bytes sealedOrder)",
  "event OrderReclaimed(uint256 indexed id, uint256 slot, bytes32 commitment, bool cancelled)",
  "event CallSettled(uint256 indexed id, uint256 pStar, uint256 crossedQty, uint256 excluded, bytes notes)",
  "function calls(uint256) view returns (tuple(uint32 market, uint64 callTime, uint64 pinnedAt, uint64 refUsd, uint64 quoteUsd, uint16 bandBps, uint16 feeBps, uint16 live, uint16 maxOrders, bool settled, bool voided, address asset, address quote))",
  "function quotes(address) view returns (address feed, uint88 unit, uint32 maxAge)",
  "function registry() view returns (address)",
  "function minLock(address) view returns (uint256)",
  "function placementContext(uint256,address,uint256,bytes32) view returns (bytes32)",
  "function placeOrder(uint256,tuple(bytes32 root, bytes32 nullifier, bytes32 feeNullifier, bytes32 change, bytes32 feeChange, bytes32 commitment, address relayer, uint256 fee, bytes32 aspRoot),bytes,bytes)",
  "function reclaim(uint256,uint256,bytes32,bytes32,bytes)",
]);
const REGISTRY = new Interface(["function market(uint32) view returns (tuple(uint8 kind, uint8 refSource, address asset, address quote, address feed, uint32 coreIndex, uint88 unit, uint16 bandBps, uint32 maxAge, uint32 callInterval, uint16 maxLeverageX10, uint128 orderCap, uint128 callCap, uint128 netCap, uint8 minParticipants, bool listed))"]);
const ERC20 = new Interface(["function allowance(address,address) view returns (uint256)", "function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const TICKETS = new Interface([
  "event OrderResting(uint256 indexed id, uint256 slot, bytes32 commitment, bool close, bytes sealedOrder)",
  "event CallSettled(uint256 indexed id, uint256 refPx, uint256 netAbs, uint256 filledAbs, uint256 avgPx, uint256 payouts, uint256 released, bytes notes)",
  "event OrderReclaimed(uint256 indexed id, uint256 slot, bytes32 commitment, bool cancelled)",
  "event FundingAccrued(uint32 indexed market, int256 ratePpm, uint256 px, uint128 paidLong, uint128 paidShort)",
  "function calls(uint256) view returns (tuple(uint32 market, uint64 callTime, uint64 pinnedAt, uint64 refPx, uint16 live, bool settled, bool voided, bool hedged, bool netBuy, uint128 netAbs, uint256 intent))",
  "function reclaim(uint256 id, uint256 slot, bytes32 orderNullifier, bytes32 refund, bytes proof)",
  "function abandon(uint256 id)",
  "function book() view returns (address)",
  "function positions() view returns (address)",
  "function paid(uint32) view returns (uint128[2])",
  "function minMargin() view returns (uint128)",
  "function registry() view returns (address)",
  "function placeOrder(uint256 id, tuple(bytes32 root, bytes32 nullifier, bytes32 change, bytes32 commitment, bool close, bool side, uint128 bucket, uint32 gen, bytes32 aspRoot) p, bytes proof, bytes sealedOrder)",
  "function placementContext(uint256 id, bytes32 sealedHash) view returns (bytes32)",
]);
const BOOK = new Interface([
  "function generation(uint32 market, bool long, uint128 bucket) view returns (uint32)",
  "function liquidation(uint32 market, bool long, uint128 bucket, uint32 gen) view returns (tuple(uint64 px, uint128 paidLong, uint128 paidShort))",
  "function stepOf(uint32) view returns (uint128)",
  "function mmOf(uint32) view returns (uint16)",
]);
const POSITION = new Interface([
  "function claim(uint32 market, tuple(bytes32 root, bytes32 nullifier, bytes32 payoutNote, bool side, uint128 bucket, uint32 gen, uint256 payout, uint256 released) k, bytes proof)",
  "function adjustMargin(uint32 market, tuple(bytes32 root, bytes32 nullifier, bytes32 marginNullifier, bytes32 newPosition, bytes32 marginOut, bool add, bool side, uint128 oldBucket, uint32 oldGen, uint128 newBucket, uint32 newGen, uint64 refPx, bytes32 aspRoot) g, bytes proof)",
  "function ref() view returns (address)",
  "event MarginAdjusted(uint32 indexed market, bool side, uint128 oldBucket, uint128 newBucket, bool add)",
]);
const REF = new Interface(["function price(uint32) view returns (uint256 px, bool ok)"]);
const MARGIN = NOTE_KIND.Margin;
/** The claim's payout note is blinded from the position's own blinding, so the account finds it again after a claim. */
const CLAIM_BLIND = 7n;
/** OutcomeDesk (V2 Private Outcomes): what the account reads and sends. */
const OUTCOMES = new Interface([
  "event OrderResting(uint256 indexed id, uint256 slot, bytes32 commitment, bytes sealedOrder)",
  "event CallSettled(uint256 indexed id, uint256 pStar, uint256 crossedQty, int256 sets, uint256[6] totals, bytes notes)",
  "event OrderReclaimed(uint256 indexed id, uint256 slot, bytes32 commitment, bool cancelled)",
  "function calls(uint256) view returns (tuple(uint32 market, uint64 callTime, uint64 pinnedAt, uint16 feeBps, uint16 live, bool settled, bool voided))",
  "function resolutions(uint32) view returns (tuple(uint64 proposedAt, uint32 fraction, bool resolved, uint128[2] pay))",
  "function minAmount(uint256) view returns (uint128)",
  "function registry() view returns (address)",
  "function placeOrder(uint256 id, tuple(bytes32 root, bytes32 nullifier, bytes32 change, bytes32 commitment, bytes32 aspRoot) p, bytes proof, bytes sealedOrder)",
  "function reclaim(uint256 id, uint256 slot, bytes32 orderNullifier, bytes32 refund, bytes proof)",
  "function abandon(uint256 id)",
  "function claim(uint32 market, bytes32 root, bytes32 nullifier, bytes32 payout, bytes proof)",
]);
const OUTCOME = NOTE_KIND.Outcome;
const ONE_USD = 1_000_000n;

/** One of this account's outcome orders, found from its own sealed copy. */
export interface OutcomeOrderLive {
  id: number;
  slot: number;
  market: number;
  side: 0 | 1; // YES, NO
  buy: boolean;
  qty: bigint; // shares
  limitUsd: bigint; // micro-USD a share of its side
  lock: bigint; // quote micro-units (buy) or shares (sell)
  salt: bigint;
  label: bigint;
  commitment: bigint;
  status: "resting" | "settled" | "voided" | "cancelled" | "reclaimed";
  filled: bigint | null; // shares, once the keeper's sealed result is confirmed by its note in the pool
  price: bigint | null; // the call's price for this side
  call: { settled: boolean; voided: boolean; pinnedAt: number; callTime: number } | null;
}
/** Outcome shares this account holds (an unspent Outcome note). */
export interface OutcomeHolding {
  market: number;
  side: 0 | 1;
  shares: bigint;
  blinding: bigint;
  label: bigint;
  commitment: bigint;
  index: number;
  inTree: boolean;
}
type OutcomeJson = { owner: string; salt: string; label: string; side: 0 | 1; buy: boolean; qty: string; hasLimit: boolean; limitUsd: string; lock: string; viewPub: string };

/** A margin change's new position and margin note are blinded from the old position's blinding, and its amount is in
 *  whole cents, so a sync finds them again from the public MarginAdjusted event (side, old and new bucket). */
const ADJ_BLIND = 8n;
const ADJ_OUT = 9n;
const CENT = 10_000n;
/** At most this many cent amounts are tried per adjustment (about $0.10 per grid step at the launch caps). */
const ADJ_TRIES = 20_000n;

/** A perps order as sealed to the operator (and, with `id` and `change`, to this account): TicketOrder's fields. */
interface PerpOrderJson {
  owner: string;
  salt: string;
  label: string;
  close: boolean;
  long: boolean;
  qty: string;
  limitUsd: string;
  margin: string;
  entryPx: string;
  paid0: [string, string];
  bucket: string;
  gen: string;
  viewPub: string;
}
/** What the perps keeper seals back to an order's owner at settlement, per slot. */
interface PerpResult {
  slot: string;
  q: string;
  p: string;
  bucket: string;
  gen: string;
  payout: string;
  paid: [string, string];
}

/** An open perps position (a Ticket note of the HyperEVM pool): market, side, size, entry, margin, bucket. */
export interface Position {
  market: number;
  long: boolean;
  qty: bigint;
  entryPx: bigint;
  margin: bigint;
  paid0: [bigint, bigint];
  bucket: bigint;
  gen: bigint;
  blinding: bigint;
  label: bigint;
  commitment: bigint;
  index: number;
  inTree: boolean;
  /** Set once its bucket generation was liquidated: the price, and what is left to claim (quote micro-units). */
  liquidated?: { px: bigint; payout: bigint } | null;
  /** The call it opened in and that call's time, when this account's own order for it was found (null otherwise). */
  opened?: { call: number; at: number } | null;
}

const abi = AbiCoder.defaultAbiCoder();
const LOG_CHUNK = 10_000;
const randomField = () => BigInt(hexlify(randomBytes(31)));

/** A public MarginAdjusted event of PositionDesk. */
interface Adjusted {
  market: number;
  side: boolean;
  oldBucket: bigint;
  newBucket: bigint;
  add: boolean;
}

/** PoolV2.labelOf: the label of `depositor`'s deposit number `nonce` in `pool` on `chainId`. */
export function labelOf(chainId: number, pool: string, depositor: string, nonce: bigint): bigint {
  const l = BigInt(keccak256(abi.encode(["uint256", "address", "address", "uint256"], [chainId, pool, depositor, nonce]))) % FIELD;
  return l < 2n ? l + 2n : l;
}

/** What the emergency exit (ragequit) can return: unspent notes of one deposit, one kind and one asset. */
export interface Exit {
  label: bigint;
  depositor: string; // where a ragequit pays: the address that made the deposit
  kind: bigint;
  asset: bigint;
  amount: bigint; // all of it
  now: bigint; // what one ragequit returns (its two largest notes)
  notes: number;
}

export interface LiveNote {
  kind: bigint;
  asset: bigint;
  amount: bigint;
  blinding: bigint;
  label: bigint;
  commitment: bigint;
  index: number;
  inTree: boolean; // appended: spendable once unspent
  spent: boolean;
}

export interface Deps {
  rpcUrl: string;
  chainId: number;
  pool: string;
  fromBlock?: number;
  /** Sends a transaction from the wallet and resolves once it is mined; returns its hash. */
  send: (to: string, data: string, value?: bigint) => Promise<string>;
  /** The operator's viewing key (its public half): orders are sealed to it so it can clear them. */
  operatorViewPub: string;
  /** The operator's ML-KEM-768 key: with it, orders are sealed post-quantum (pq.ts); without it, classically. */
  operatorPqPub?: string;
  /** Proves `circuit`'s witness (circuits_v2 package name, or "tree_update"): the proof bytes. */
  prove: (circuit: string, inputs: Record<string, unknown>) => Promise<Uint8Array | string>; // proof bytes (or hex)
  /** The pool's logs after an index id, in chain order (the server's `/api/v2/logs`); without it, read from the RPC. */
  feed?: (after: number) => Promise<{ id: number; topics: string[]; data: string }[]>;
  /** The pool's current association set (`/api/v2/association`): withdrawals and orders prove their label is in it. */
  association?: () => Promise<{ root: string; labels: string[] } | null>;
  /** The ML-KEM key with this fingerprint (`/api/v2/pqkey`), to pay a post-quantum address; checked here, never trusted. */
  pqKey?: (pqHash: string) => Promise<string | null>;
}

/** What a memo carries for one output: enough for its owner to rebuild the note. */
interface Opening {
  k: string;
  a: string;
  m: string;
  b: string;
  l: string;
}

/** This account's own copy of an order it placed (sealed to itself next to the operator's copy). */
interface OwnCopy extends SealedOrder {
  id: string;
  asset: string; // the call's asset and quote, and their units: enough to rebuild the change and the refund
  quote: string;
  unit: string;
  quoteUnit: string;
  change: string; // what the spent note kept
}

export interface LiveOrder {
  id: number;
  slot: number;
  commitment: bigint;
  buy: boolean;
  qty: bigint;
  limitUsd: bigint | null;
  lock: bigint;
  status: "resting" | "cancelled" | "settled" | "left out" | "voided" | "reclaimed";
  copy: OwnCopy;
}

/** One of this account's perps orders, found from its own sealed copy; `call` is its call's state while unsettled. */
/** A position (or the part of one) that is over: closed in a call, or liquidated and its remainder claimed. */
export interface PerpHistory {
  market: number;
  long: boolean;
  qty: bigint; // asset micro-units closed
  entryPx: bigint;
  exitPx: bigint; // the call's fill price, or the liquidation's price
  margin: bigint; // the margin it held (quote micro-units)
  payout: bigint; // what came back as margin, funding counted
  how: "closed" | "liquidated";
  call: number | null; // the call it closed in
  at: number | null; // that call's time (unix seconds)
}

export interface PerpOrder {
  id: number;
  slot: number;
  close: boolean;
  order: TicketOrder;
  commitment: bigint;
  market: number;
  settled: boolean;
  status: "resting" | "settled" | "voided" | "cancelled" | "reclaimed";
  /** A settled order: how much of its size filled (asset micro-units), once the keeper's sealed result opens. */
  filled: bigint | null;
  call: { settled: boolean; voided: boolean; pinnedAt: number; callTime: number } | null;
}

export class V2LiveAccount {
  leaves: bigint[] = []; // the appended tree
  queued: bigint[] = []; // every leaf, appended or not, by index
  notes: LiveNote[] = [];
  /** label → the address that made that deposit (this wallet or one of its lane exit addresses), from sync */
  depositors = new Map<bigint, string>();
  orders: LiveOrder[] = [];
  private readonly rpc: JsonRpcProvider;

  constructor(
    readonly keys: ShieldedKeys,
    readonly wallet: string,
    readonly d: Deps,
  ) {
    this.rpc = rpcFor(d.rpcUrl);
  }

  private pool = () => new Contract(this.d.pool, POOL, this.rpc);
  private pqCache?: ReturnType<typeof pqKeys>;
  /** This account's ML-KEM keys (from its viewing key): its own copies and change are sealed post-quantum to them. */
  get pq() {
    return (this.pqCache ??= pqKeys(this.keys.viewPriv));
  }
  /** The address others pay this account at: payments to it are sealed post-quantum (once its ML-KEM key is published). */
  get address() {
    return pqAddress(this.keys, this.pq.publicKey);
  }
  private fed: { id: number; topics: string[]; data: string }[] = []; // every pool log from the feed so far

  /** Pulls the feed's new logs (a sync reads them once, then filters locally). */
  private async refresh() {
    if (!this.d.feed) return;
    for (let page = await this.d.feed(this.fed.at(-1)?.id ?? 0); page.length; page = await this.d.feed(page.at(-1)!.id)) this.fed.push(...page);
  }

  /** The pool's logs of `topic`, filtered by the next topics (a list matches any of its entries; null matches all). */
  private async logs(topic: string, topics: (string | string[] | null)[] = []) {
    if (this.d.feed) {
      const want = [topic, ...topics].map((t) => (t === null ? null : (Array.isArray(t) ? t : [t]).map((x) => x.toLowerCase())));
      return this.fed.filter((l) => want.every((t, i) => t === null || t.includes(l.topics[i]?.toLowerCase() ?? "")));
    }
    const head = await this.rpc.getBlockNumber();
    const out: Awaited<ReturnType<JsonRpcProvider["getLogs"]>> = [];
    const chunk = LOG_CHUNK;
    for (let from = this.d.fromBlock ?? 0; from <= head; from += chunk) {
      out.push(...(await getLogsPaced(this.rpc, { address: this.d.pool, topics: [topic, ...topics], fromBlock: from, toBlock: Math.min(head, from + chunk - 1) })));
    }
    return out;
  }

  /** The association-set entry for `label` (its index, path and the set's root), or null when the set lacks it. */
  private async asp(label: bigint) {
    const a = await this.d.association?.();
    const i = a ? a.labels.indexOf(label.toString()) : -1;
    if (!a || i < 0) {
      if (this.d.association) throw new Error("this deposit is not in the pool's approved set yet: screening runs every minute, try again shortly");
      return undefined;
    }
    return { index: BigInt(i), path: pathOf(a.labels.map((l) => aspLeaf(BigInt(l))), i), root: BigInt(a.root) };
  }

  /** Rebuilds the tree and this account's notes from the chain. */
  async sync() {
    await this.refresh();
    const p = this.pool();
    const committed = (await this.logs(POOL.getEvent("Committed")!.topicHash)).map((l) => POOL.parseLog(l)!);
    this.queued = [];
    for (const e of committed) this.queued[Number(e.args.index)] = BigInt(e.args.commitment);
    const size = Number(await p.getFunction("treeSize")());
    this.leaves = this.queued.slice(0, size);
    if (hex(rootOf(this.leaves)) !== String(await p.getFunction("root")()).toLowerCase()) throw new Error("the tree read from the chain does not give the pool's root");
    const at = new Map(this.queued.map((c, i) => [c, i]));
    const found = new Map<bigint, Omit<LiveNote, "spent" | "inTree" | "index">>();

    // this wallet's deposits: the k-th carries blind(blindKey, DEPOSIT_DOMAIN + k)
    const deposits = await this.logs(POOL.getEvent("Deposited")!.topicHash, [abi.encode(["address"], [this.wallet])]);
    this.depositors = new Map();
    deposits.forEach((l, k) => {
      const e = POOL.parseLog(l)!;
      this.depositors.set(BigInt(e.args.label), getAddress(e.args.from));
      const n = { kind: BigInt(e.args.kind), asset: BigInt(e.args.asset), amount: BigInt(e.args.amount), blinding: blind(this.keys.blindKey, DEPOSIT_DOMAIN + BigInt(k)), label: BigInt(e.args.label) };
      const commitment = noteV2(n.kind, n.asset, n.amount, 0n, this.keys.owner, n.blinding, n.label);
      if (commitment === BigInt(e.args.commitment)) found.set(commitment, { ...n, commitment });
    });
    // lane arrivals: a deposit for this account's j-th exit address carries blind(blindKey, LANE_DOMAIN + j)
    const exits = Array.from({ length: LANE_SCAN }, (_, j) => this.exitAddress(j));
    const byExit = new Map(exits.map((a, j) => [a, j]));
    const arrivals = await this.logs(POOL.getEvent("Deposited")!.topicHash, [exits.map((a) => abi.encode(["address"], [a]))]);
    for (const l of arrivals) {
      const e = POOL.parseLog(l)!;
      const j = byExit.get(getAddress(e.args.from));
      if (j === undefined) continue;
      this.depositors.set(BigInt(e.args.label), getAddress(e.args.from));
      const n = { kind: BigInt(e.args.kind), asset: BigInt(e.args.asset), amount: BigInt(e.args.amount), blinding: blind(this.keys.blindKey, LANE_DOMAIN + BigInt(j)), label: BigInt(e.args.label) };
      const commitment = noteV2(n.kind, n.asset, n.amount, 0n, this.keys.owner, n.blinding, n.label);
      if (commitment === BigInt(e.args.commitment)) found.set(commitment, { ...n, commitment });
    }
    // this account's orders: its own sealed copy next to the operator's; the change and any reclaimed lock are notes
    const reclaimed = new Map<bigint, boolean>(); // commitment → cancelled (else reclaimed after a void or a leave-out)
    for (const l of await this.logs(POOL.getEvent("OrderReclaimed")!.topicHash)) {
      const e = POOL.parseLog(l)!;
      reclaimed.set(BigInt(e.args.commitment), Boolean(e.args.cancelled));
    }
    const orders: LiveOrder[] = [];
    for (const l of await this.logs(POOL.getEvent("OrderResting")!.topicHash)) {
      const e = POOL.parseLog(l)!;
      const commitment = BigInt(e.args.commitment);
      let copies: string[] = [];
      try {
        [copies] = abi.decode(["bytes[]"], e.args.sealedOrder) as unknown as [string[]];
      } catch {
        continue;
      }
      for (const s of copies) {
        const plain = await openAny(s, { viewPriv: this.keys.viewPriv, pqSecret: this.pq.secretKey });
        if (!plain) continue;
        let c: OwnCopy;
        try {
          c = JSON.parse(plain) as OwnCopy;
          if (c.id !== String(e.args.id) || BigInt(c.owner) !== this.keys.owner) continue;
          if (orderV2(ASSET, this.keys.owner, BigInt(c.asset), c.buy, BigInt(c.qty), c.hasLimit, BigInt(c.limitUsd), c.roll, BigInt(c.rollsLeft), BigInt(c.lock), BigInt(c.salt), BigInt(c.label)) !== commitment) continue;
        } catch {
          continue;
        }
        const label = BigInt(c.label);
        const lockAsset = BigInt(c.buy ? c.quote : c.asset);
        const lockAmount = BigInt(c.lock) * BigInt(c.buy ? c.quoteUnit : c.unit);
        const mine = [{ amount: BigInt(c.change), blinding: blind(BigInt(c.salt), 4n) }]; // the placement's change
        if (reclaimed.has(commitment)) mine.push({ amount: lockAmount, blinding: blind(BigInt(c.salt), 3n) }); // the lock taken back
        for (const n of mine) {
          const nc = noteV2(ASSET, lockAsset, n.amount, 0n, this.keys.owner, n.blinding, label);
          if (at.has(nc)) found.set(nc, { kind: ASSET, asset: lockAsset, amount: n.amount, blinding: n.blinding, label, commitment: nc });
        }
        const call = await p.getFunction("calls")(Number(e.args.id));
        const status: LiveOrder["status"] = reclaimed.get(commitment) ? "cancelled" : reclaimed.has(commitment) ? "reclaimed" : call.voided ? "voided" : call.settled ? "settled" : "resting";
        orders.push({ id: Number(e.args.id), slot: Number(e.args.slot), commitment, buy: c.buy, qty: BigInt(c.qty), limitUsd: c.hasLimit ? BigInt(c.limitUsd) : null, lock: BigInt(c.lock), status, copy: c });
      }
    }
    this.orders = orders;
    // outputs sealed to this account: transfer memos, and the fills and refunds a settlement seals back to each owner
    // (post-quantum results open with the key of one of this account's orders in that call)
    const keysByCall = new Map<string, string[]>();
    for (const o of orders) if (o.copy.k) keysByCall.set(String(o.id), [...(keysByCall.get(String(o.id)) ?? []), o.copy.k]);
    const sealedLists: { memo: string; call?: string }[] = [
      ...(await this.logs(POOL.getEvent("Transacted")!.topicHash)).map((l) => ({ memo: POOL.parseLog(l)!.args.memo as string })),
      ...(await this.logs(POOL.getEvent("CallSettled")!.topicHash)).map((l) => {
        const e = POOL.parseLog(l)!;
        return { memo: e.args.notes as string, call: String(e.args.id) };
      }),
    ];
    for (const { memo, call } of sealedLists) {
      if (!memo || memo === "0x") continue;
      let sealed: string[] = [];
      try {
        [sealed] = abi.decode(["bytes[]"], memo) as unknown as [string[]];
      } catch {
        continue;
      }
      for (const s of sealed) {
        let plain = await openAny(s, { viewPriv: this.keys.viewPriv, pqSecret: this.pq.secretKey });
        for (const key32 of call ? (keysByCall.get(call) ?? []) : []) plain ??= await openAny(s, { viewPriv: this.keys.viewPriv, key32 });
        if (!plain) continue;
        try {
          const o = JSON.parse(plain) as Opening;
          const n = { kind: BigInt(o.k), asset: BigInt(o.a), amount: BigInt(o.m), blinding: BigInt(o.b), label: BigInt(o.l) };
          const commitment = noteV2(n.kind, n.asset, n.amount, 0n, this.keys.owner, n.blinding, n.label);
          if (at.has(commitment)) found.set(commitment, { ...n, commitment });
        } catch {}
      }
    }
    const notes: LiveNote[] = [];
    for (const n of found.values()) {
      const index = at.get(n.commitment);
      if (index === undefined) continue;
      const spent = n.amount > 0n && index < size ? Boolean(await p.getFunction("spent")(hex(nullifier(this.keys.secret, n.commitment, BigInt(index))))) : false;
      notes.push({ ...n, index, inTree: index < size, spent });
    }
    this.notes = notes.filter((n) => n.amount > 0n).sort((a, b) => a.index - b.index);
    return this;
  }

  /** Spendable and waiting amounts of one asset (waiting: in the queue for the next tree append). */
  balance(asset: bigint, kind: bigint = ASSET) {
    const mine = this.notes.filter((n) => n.kind === kind && n.asset === asset && !n.spent);
    return { spendable: mine.filter((n) => n.inTree).reduce((t, n) => t + n.amount, 0n), waiting: mine.filter((n) => !n.inTree).reduce((t, n) => t + n.amount, 0n), notes: mine.length };
  }

  /** Shields `amount` of `asset` from the wallet (approves first when needed), as an asset note or, for perps, margin. */
  async deposit(asset: bigint, amount: bigint, kind: bigint = ASSET) {
    const p = this.pool();
    const token = getAddress("0x" + asset.toString(16).padStart(40, "0"));
    const allowance = BigInt(await this.rpc.call({ to: token, data: ERC20.encodeFunctionData("allowance", [this.wallet, this.d.pool]) }));
    if (allowance < amount) await this.d.send(token, ERC20.encodeFunctionData("approve", [this.d.pool, amount]));
    const nonce = BigInt(await p.getFunction("depositNonce")(this.wallet));
    const label = BigInt(await p.getFunction("depositLabel")(this.wallet));
    const blinding = blind(this.keys.blindKey, DEPOSIT_DOMAIN + nonce);
    const commitment = noteV2(kind, asset, amount, 0n, this.keys.owner, blinding, label);
    const proof = await this.d.prove("deposit_v2", { owner: this.keys.owner, blinding, commitment, kind, asset, amount, label });
    return this.d.send(this.d.pool, POOL.encodeFunctionData("deposit", [kind, token, amount, hex(commitment), proof]));
  }

  /** One or two unspent, appended notes of `asset` with one label covering `amount`: the smallest single, else a pair. */
  private cover(asset: bigint, amount: bigint, kind: bigint = ASSET) {
    const ok = this.notes.filter((n) => n.kind === kind && n.asset === asset && n.inTree && !n.spent).sort((a, b) => (a.amount < b.amount ? -1 : 1));
    const one = ok.find((n) => n.amount >= amount);
    if (one) return [one];
    let best: [LiveNote, LiveNote] | null = null;
    for (const a of ok) for (const b of ok) if (a !== b && a.label === b.label && a.amount + b.amount >= amount && (!best || a.amount + b.amount < best[0].amount + best[1].amount)) best = [a, b];
    if (best) return best;
    throw new Error(ok.reduce((t, n) => t + n.amount, 0n) >= amount ? "spread over notes of different deposits, or waiting for the next tree append" : "not enough shielded");
  }

  /** transact_v2 over `ins`: `outs` (owner, amount, the viewing key its opening is sealed to), `released` to `to`. */
  private async transact(asset: bigint, ins: LiveNote[], outs: { owner: bigint; amount: bigint; viewPub: string; pqPub?: string }[], released: bigint, to: string, kind: bigint = ASSET, exitNonce?: bigint) {
    const label = ins[0]!.label;
    const dummyBlinding = randomField();
    const inputs = [...ins.map((n) => ({ amount: n.amount, blinding: n.blinding, index: n.index, commitment: n.commitment }))];
    if (inputs.length === 1) inputs.push({ amount: 0n, blinding: dummyBlinding, index: 0, commitment: noteV2(kind, asset, 0n, 0n, this.keys.owner, dummyBlinding, label) });
    const blindings = outs.map(() => randomField());
    const outputs = outs.map((o, i) => noteV2(kind, asset, o.amount, 0n, o.owner, blindings[i]!, label));
    const spent = inputs.map((x) => nullifier(this.keys.secret, x.commitment, BigInt(x.index)));
    const root = rootOf(this.leaves);
    // value leaving the pool proves its deposit was approved; a ragequit (exitNonce) names its deposit instead
    const asp = released > 0n && exitNonce === undefined ? await this.asp(label) : undefined;
    const proof = await this.d.prove("transact_v2", {
      secret: this.keys.secret, label, in_amounts: inputs.map((x) => x.amount), in_blindings: inputs.map((x) => x.blinding), in_indexes: inputs.map((x) => BigInt(x.index)),
      in_paths: inputs.map((x) => (x.amount ? pathOf(this.leaves, x.index) : Array<bigint>(DEPTH).fill(0n))), out_owners: outs.map((o) => o.owner),
      out_amounts: outs.map((o) => o.amount), out_blindings: blindings, asp_index: asp?.index ?? 0n, asp_path: asp?.path ?? Array<bigint>(DEPTH).fill(0n), root, asp_root: asp?.root ?? 0n, spent,
      outputs, kind, asset, released, fee: 0n, context: transactContext(this.d.chainId, this.d.pool, to), public_label: exitNonce === undefined ? 0n : label,
    });
    // every output's opening sealed to its owner, so each finds its note from the chain
    // post-quantum where the owner's ML-KEM key is known (this account's change, a post-quantum address), else classically
    const memo = abi.encode(["bytes[]"], [
      await Promise.all(
        outs.map((o, i) => {
          const plain = JSON.stringify({ k: String(kind), a: asset.toString(), m: o.amount.toString(), b: blindings[i]!.toString(), l: label.toString() } satisfies Opening);
          return o.pqPub ? sealPQ(o.viewPub, o.pqPub, plain) : seal(o.viewPub, plain);
        }),
      ),
    ]);
    const t = { root: hex(root), aspRoot: hex(asp?.root ?? 0n), nullifiers: spent.map(hex), outputs: outputs.map(hex), kind, asset: getAddress("0x" + asset.toString(16).padStart(40, "0")), released, fee: 0n, to, relayer: ZeroAddress };
    const data = exitNonce === undefined ? POOL.encodeFunctionData("transact", [t, proof, memo]) : POOL.encodeFunctionData("ragequit", [t, exitNonce, proof, memo]);
    return this.d.send(this.d.pool, data);
  }

  /** The emergency exits open to this account (call after sync): its spendable notes, by the deposit they descend from.
   *  Only deposits this wallet or one of its lane exit addresses made: a ragequit pays the depositor, so a note received
   *  from someone else would go back to them. */
  exits(): Exit[] {
    const by = new Map<string, Exit>();
    for (const n of this.notes.filter((x) => x.inTree && !x.spent && x.amount > 0n && this.depositors.has(x.label))) {
      const k = `${n.label}:${n.kind}:${n.asset}`;
      const e = by.get(k) ?? { label: n.label, depositor: this.depositors.get(n.label)!, kind: n.kind, asset: n.asset, amount: 0n, now: 0n, notes: 0 };
      e.amount += n.amount;
      e.notes++;
      by.set(k, e);
    }
    for (const e of by.values()) e.now = this.exitNotes(e).reduce((t, n) => t + n.amount, 0n);
    return [...by.values()];
  }

  private exitNotes(e: Pick<Exit, "label" | "kind" | "asset">) {
    return this.notes
      .filter((n) => n.inTree && !n.spent && n.amount > 0n && n.label === e.label && n.kind === e.kind && n.asset === e.asset)
      .sort((a, b) => (a.amount > b.amount ? -1 : 1))
      .slice(0, 2);
  }

  /** Emergency exit (PoolV2.ragequit): the two largest notes of `e` straight back to the address that made the deposit,
   *  with no association proof, operator or relayer. Public: it names the deposit the value came from. */
  async ragequit(e: Pick<Exit, "label" | "kind" | "asset" | "depositor">) {
    const ins = this.exitNotes(e);
    if (!ins.length) throw new Error("nothing left to exit from this deposit");
    const count = BigInt(await this.pool().getFunction("depositNonce")(e.depositor));
    let nonce = 0n;
    while (nonce < count && labelOf(this.d.chainId, this.d.pool, e.depositor, nonce) !== e.label) nonce++;
    if (nonce === count) throw new Error("this deposit was not found in the pool");
    const released = ins.reduce((t, n) => t + n.amount, 0n);
    return this.transact(e.asset, ins, [this.self(0n), this.self(0n)], released, e.depositor, e.kind, nonce);
  }

  /** Sends `amount` privately to a shielded address (lm…): only the receiver can open its note. A post-quantum address is
   *  paid post-quantum or not at all: a key the directory withholds or swaps stops the payment, never downgrades it. */
  async transfer(asset: bigint, amount: bigint, toAddress: string) {
    const to = parseAnyAddress(toAddress);
    if (!to) throw new Error("not a shielded address");
    let pqPub: string | undefined;
    if (to.pqHash) {
      pqPub = checkPqKey(await this.d.pqKey?.(to.pqHash).catch(() => null), to.pqHash) ?? undefined;
      if (!pqPub) throw new Error("could not fetch this address's post-quantum key: nothing was sent, try again in a minute");
    }
    const ins = this.cover(asset, amount);
    const change = ins.reduce((t, n) => t + n.amount, 0n) - amount;
    return this.transact(asset, ins, [{ owner: to.owner, amount, viewPub: to.viewPub, pqPub }, this.self(change)], 0n, ZeroAddress);
  }

  /** An output to this account: sealed post-quantum to its own keys. */
  private self(amount: bigint) {
    return { owner: this.keys.owner, amount, viewPub: this.keys.viewPub, pqPub: this.pq.publicKey };
  }

  /**
   * A sealed spot order in collecting call `id`: a buy locks `lock` whole quote units (the most it pays), a sell locks
   * `qty` of the asset. The order travels sealed to the operator (who clears it) and to this account (which finds it
   * again from the chain); the proof binds both copies through the placement context.
   */
  async placeSpot(id: number, o: { buy: boolean; qty: bigint; limitUsd?: bigint; lock: bigint }) {
    const p = this.pool();
    const c = await p.getFunction("calls")(id);
    const m = await new Contract(await p.getFunction("registry")(), REGISTRY, this.rpc).getFunction("market")(c.market);
    const [asset, quote, unit, quoteUnit] = [BigInt(c.asset), BigInt(c.quote), BigInt(m.unit), BigInt((await p.getFunction("quotes")(c.quote)).unit)];
    const minLock: [bigint, bigint] = [BigInt(await p.getFunction("minLock")(c.asset)), BigInt(await p.getFunction("minLock")(c.quote))];
    const owned = this.notes
      .filter((n) => n.kind === ASSET && n.inTree && !n.spent)
      .map((n) => ({ kind: "Asset" as const, asset: n.asset, amount: n.amount, aux: 0n, blinding: n.blinding, label: n.label, leaf: n.index }));
    const acct = new V2Account(this.keys.secret, this.leaves, owned);
    const locked = o.lock * (o.buy ? quoteUnit : unit);
    const note = acct.pick("Asset", o.buy ? quote : asset, locked); // the note spotOrder spends
    const salt = randomField();
    const order: SealedOrder = {
      owner: this.keys.owner.toString(), salt: salt.toString(), buy: o.buy, qty: o.qty.toString(), hasLimit: o.limitUsd !== undefined, limitUsd: (o.limitUsd ?? 0n).toString(),
      roll: false, rollsLeft: "0", lock: o.lock.toString(), label: note.label.toString(), viewPub: this.keys.viewPub,
      ...(this.d.operatorPqPub ? { k: resultKey() } : {}), // the key the operator seals this order's fill and refund with
    };
    const own: OwnCopy = { ...order, id: String(id), asset: asset.toString(), quote: quote.toString(), unit: unit.toString(), quoteUnit: quoteUnit.toString(), change: (note.amount - locked).toString() };
    const sealed = abi.encode(["bytes[]"], [
      this.d.operatorPqPub
        ? [await sealPQ(this.d.operatorViewPub, this.d.operatorPqPub, JSON.stringify(order)), await sealPQ(this.keys.viewPub, this.pq.publicKey, JSON.stringify(own))]
        : [await seal(this.d.operatorViewPub, JSON.stringify(order)), await seal(this.keys.viewPub, JSON.stringify(own))],
    ]);
    const context = BigInt(await p.getFunction("placementContext")(id, ZeroAddress, 0n, keccak256(sealed)));
    const asp = await this.asp(note.label); // every order proves its deposit was approved, where the pool requires it
    const w = acct.spotOrder({ asset, unit, quoteToken: quote, quoteUnit, buy: o.buy, qty: o.qty, limitUsd: o.limitUsd, lock: o.lock, salt, minLock, context, asp });
    const proof = await this.d.prove(w.circuit, w.inputs as Record<string, unknown>);
    const placement = { root: hex(rootOf(this.leaves)), nullifier: hex(w.spent), feeNullifier: hex(0n), change: hex(w.change), feeChange: hex(0n), commitment: hex(w.commitment), relayer: ZeroAddress, fee: 0n, aspRoot: hex(asp?.root ?? 0n) };
    return this.d.send(this.d.pool, POOL.encodeFunctionData("placeOrder", [id, placement, proof, sealed]));
  }

  /** Takes an order's lock back (reclaim_v2): a cancel while its call collects, or once it was voided or left out. */
  async cancel(order: LiveOrder) {
    const c = order.copy;
    const label = BigInt(c.label);
    const salt = BigInt(c.salt);
    const refund = noteV2(ASSET, BigInt(c.buy ? c.quote : c.asset), BigInt(c.lock) * BigInt(c.buy ? c.quoteUnit : c.unit), 0n, this.keys.owner, blind(salt, 3n), label);
    const spent = orderNullifier(this.keys.secret, order.commitment);
    const proof = await this.d.prove("reclaim_v2", {
      secret: this.keys.secret, label, buy: c.buy, qty: BigInt(c.qty), has_limit: c.hasLimit, limit_usd: BigInt(c.limitUsd), roll: c.roll, rolls_left: BigInt(c.rollsLeft),
      lock: BigInt(c.lock), salt, asset: BigInt(c.asset), unit: BigInt(c.unit), quote_token: BigInt(c.quote), quote_unit: BigInt(c.quoteUnit), commitment: order.commitment, spent, refund,
    });
    return this.d.send(this.d.pool, POOL.encodeFunctionData("reclaim", [order.id, order.slot, hex(spent), hex(refund), proof]));
  }

  /** Withdraws `amount` to a wallet address (asset notes, or margin notes for `kind` margin). */
  async withdraw(asset: bigint, amount: bigint, to: string, kind: bigint = ASSET) {
    const ins = this.cover(asset, amount, kind);
    const change = ins.reduce((t, n) => t + n.amount, 0n) - amount;
    return this.transact(asset, ins, [this.self(change), this.self(0n)], amount, getAddress(to), kind);
  }

  positions: Position[] = [];
  perpOrders: PerpOrder[] = [];
  /** Closed and liquidated positions, newest first (syncPerps). */
  perpHistory: PerpHistory[] = [];
  /** Every accrual of funding on the desk, oldest first (syncPerps; public): see fundingHistory. */
  funding: FundingEvent[] = [];
  outcomeOrders: OutcomeOrderLive[] = [];
  holdings: OutcomeHolding[] = [];

  /**
   * Reads this account's perps from TicketDesk `desk` (call after sync): its resting orders (from its own sealed copy),
   * and, for every settled call, what the keeper sealed back to it, each output rebuilt here and kept only if that exact
   * commitment is in the pool (so a wrong result from the keeper is ignored, never trusted): new positions, margin
   * refunds and close payouts (margin notes). Spent positions and notes are dropped.
   */
  async syncPerps(desk: string, fromBlock = this.d.fromBlock ?? 0) {
    const head = await this.rpc.getBlockNumber();
    const logs: Awaited<ReturnType<JsonRpcProvider["getLogs"]>> = [];
    const chunk = LOG_CHUNK;
    for (let from = fromBlock; from <= head; from += chunk)
      logs.push(...(await getLogsPaced(this.rpc, { address: desk, fromBlock: from, toBlock: Math.min(head, from + chunk - 1) })));
    const at = new Map(this.queued.map((c, i) => [c, i]));
    const p = this.pool();
    // keyed by commitment: a cancelled order's slot is freed and can be taken by a later order
    const mine = new Map<bigint, { id: number; slot: number; close: boolean; order: TicketOrder; change: bigint; market: number; commitment: bigint }>();
    const results = new Map<number, string[]>();
    const reclaimed = new Map<bigint, boolean>(); // commitment → cancelled (else taken back from a voided call)
    const funding: FundingEvent[] = [];
    for (const l of logs) {
      const e = (() => { try { return TICKETS.parseLog(l); } catch { return null; } })();
      if (!e) continue;
      // anyone can place an order with any bytes, and a settlement's notes come from the keeper: anything that does not
      // decode, open and check out is skipped, never allowed to stop the sync
      try {
        if (e.name === "OrderResting") {
          const [, own] = abi.decode(["bytes[]"], e.args.sealedOrder)[0] as string[];
          const plain = own ? await openAny(own, { viewPriv: this.keys.viewPriv, pqSecret: this.pq.secretKey }).catch(() => null) : null;
          if (!plain) continue;
          const j = JSON.parse(plain) as PerpOrderJson & { id: string; change: string; market: string };
          if (!Array.isArray(j.paid0) || j.paid0.length !== 2) continue;
          const order: TicketOrder = { owner: BigInt(j.owner), salt: BigInt(j.salt), label: BigInt(j.label), close: Boolean(j.close), long: Boolean(j.long), qty: BigInt(j.qty), limitUsd: BigInt(j.limitUsd), margin: BigInt(j.margin), entryPx: BigInt(j.entryPx), paid0: [BigInt(j.paid0[0]), BigInt(j.paid0[1])], bucket: BigInt(j.bucket), gen: BigInt(j.gen) };
          if (order.owner !== this.keys.owner || commitTicketOrder(order, BigInt(j.market)) !== BigInt(e.args.commitment)) continue;
          const commitment = BigInt(e.args.commitment);
          mine.set(commitment, { id: Number(e.args.id), slot: Number(e.args.slot), close: order.close, order, change: BigInt(j.change), market: Number(j.market), commitment });
        } else if (e.name === "CallSettled") {
          results.set(Number(e.args.id), (abi.decode(["bytes[]"], e.args.notes)[0] as string[]) ?? []);
        } else if (e.name === "OrderReclaimed") {
          reclaimed.set(BigInt(e.args.commitment), Boolean(e.args.cancelled));
        } else if (e.name === "FundingAccrued") {
          funding.push({ market: Number(e.args.market), ratePpm: BigInt(e.args.ratePpm), px: BigInt(e.args.px), paid: [BigInt(e.args.paidLong), BigInt(e.args.paidShort)], block: l.blockNumber });
        }
      } catch {
        continue;
      }
    }
    const quotes = new Map<number, { quote: string; unit: bigint }>();
    const extra: Omit<LiveNote, "spent">[] = [];
    const tickets: Omit<Position, "inTree" | "index">[] = [];
    const add = (c: bigint, n: Omit<LiveNote, "spent" | "inTree" | "index">) => {
      const i = at.get(c);
      if (i !== undefined) extra.push({ ...n, index: i, inTree: i < this.leaves.length });
    };
    this.perpOrders = [];
    this.perpHistory = [];
    this.funding = funding;
    const desk_ = new Contract(desk, TICKETS, this.rpc);
    const callOf = new Map<number, PerpOrder["call"]>();
    // a position keeps its market, side, entry and funding start through a take-back, a margin change or a partial close
    const keyOf = (t: { market: number; long: boolean; entryPx: bigint; paid0: [bigint, bigint] }) =>
      `${t.market}:${t.long}:${t.entryPx}:${t.paid0[0]}:${t.paid0[1]}`;
    const openedIn = new Map<string, { call: number; at: number }>();
    for (const m of mine.values()) {
      const o = m.order;
      if (!quotes.has(m.market)) quotes.set(m.market, await this.perpQuote(desk, m.market));
      const quote = BigInt(quotes.get(m.market)!.quote);
      const unit = quotes.get(m.market)!.unit;
      if (!o.close && m.change > 0n) {
        const c = noteV2(MARGIN, quote, m.change, 0n, o.owner, blind(o.salt, 4n), o.label);
        add(c, { kind: MARGIN, asset: quote, amount: m.change, blinding: blind(o.salt, 4n), label: o.label, commitment: c });
      }
      const base = { id: m.id, slot: m.slot, close: o.close, order: o, commitment: m.commitment, market: m.market };
      if (reclaimed.has(m.commitment)) {
        // taken back (TicketReclaimProof): an open's margin came back as a margin note, a close's ticket unchanged
        const back = blind(o.salt, 3n);
        if (o.close) {
          const market = BigInt(m.market);
          tickets.push({ market: m.market, long: o.long, qty: o.qty, entryPx: o.entryPx, margin: o.margin, paid0: o.paid0, bucket: o.bucket, gen: o.gen, blinding: back, label: o.label, commitment: ticketNote(market, o.long, o.qty, o.entryPx, o.margin, o.paid0, o.bucket, o.gen, o.owner, back, o.label) });
        } else {
          const c = noteV2(MARGIN, quote, o.margin * unit, 0n, o.owner, back, o.label);
          add(c, { kind: MARGIN, asset: quote, amount: o.margin * unit, blinding: back, label: o.label, commitment: c });
        }
        this.perpOrders.push({ ...base, settled: false, status: reclaimed.get(m.commitment) ? "cancelled" : "reclaimed", filled: null, call: null });
        continue;
      }
      if (!results.has(m.id) && !callOf.has(m.id)) {
        const c = await desk_.getFunction("calls")(m.id);
        callOf.set(m.id, { settled: Boolean(c.settled), voided: Boolean(c.voided), pinnedAt: Number(c.pinnedAt), callTime: Number(c.callTime) });
      }
      const call = results.has(m.id) ? null : callOf.get(m.id)!;
      const entry: PerpOrder = { ...base, settled: results.has(m.id), status: results.has(m.id) ? "settled" : call?.voided ? "voided" : "resting", filled: null, call };
      this.perpOrders.push(entry);
      const sealed = results.get(m.id)?.[m.slot];
      if (!sealed || sealed === "0x") continue;
      const plain = await openAny(sealed, { viewPriv: this.keys.viewPriv, pqSecret: this.pq.secretKey }).catch(() => null);
      if (!plain) continue;
      let q: bigint, px: bigint, bucket: bigint, gen: bigint, payout: bigint, paid: [bigint, bigint];
      try {
        const r = JSON.parse(plain) as PerpResult;
        if (!Array.isArray(r.paid) || r.paid.length !== 2) continue;
        [q, px, bucket, gen, payout] = [BigInt(r.q), BigInt(r.p), BigInt(r.bucket), BigInt(r.gen), BigInt(r.payout)];
        paid = [BigInt(r.paid[0]), BigInt(r.paid[1])];
      } catch {
        continue; // a result that does not parse is ignored (the outputs it would describe are never trusted anyway)
      }
      if (q > o.qty) continue; // more than the order: a wrong result, ignored
      const mq = o.qty === 0n ? 0n : (o.margin * q) / o.qty;
      const market = BigInt(m.market);
      // what filled is believed only once the output it implies is in the pool (an open's margin refund, a close's payout)
      const implied = o.close ? noteV2(MARGIN, quote, payout * unit, 0n, o.owner, blind(o.salt, 0n), o.label) : noteV2(MARGIN, quote, (o.margin - mq) * unit, 0n, o.owner, blind(o.salt, 1n), o.label);
      if (at.has(implied)) entry.filled = q;
      if (o.close) {
        if (q > 0n)
          this.perpHistory.push({
            market: m.market, long: o.long, qty: q, entryPx: o.entryPx, exitPx: px, margin: mq, payout, how: "closed", call: m.id,
            at: Number((await desk_.getFunction("calls")(m.id)).callTime),
          });
        const fill = noteV2(MARGIN, quote, payout * unit, 0n, o.owner, blind(o.salt, 0n), o.label);
        add(fill, { kind: MARGIN, asset: quote, amount: payout * unit, blinding: blind(o.salt, 0n), label: o.label, commitment: fill });
        const left = q < o.qty ? (q === 0n ? { qty: o.qty, margin: o.margin } : { qty: o.qty - q, margin: o.margin - mq }) : null;
        if (left) tickets.push({ market: m.market, long: o.long, qty: left.qty, entryPx: o.entryPx, margin: left.margin, paid0: o.paid0, bucket: o.bucket, gen: o.gen, blinding: blind(o.salt, 1n), label: o.label, commitment: ticketNote(market, o.long, left.qty, o.entryPx, left.margin, o.paid0, o.bucket, o.gen, o.owner, blind(o.salt, 1n), o.label) });
        continue;
      }
      const refund = noteV2(MARGIN, quote, (o.margin - mq) * unit, 0n, o.owner, blind(o.salt, 1n), o.label);
      add(refund, { kind: MARGIN, asset: quote, amount: (o.margin - mq) * unit, blinding: blind(o.salt, 1n), label: o.label, commitment: refund });
      if (q > 0n) {
        const commitment = ticketNote(market, o.long, q, px, mq, paid, bucket, gen, o.owner, blind(o.salt, 0n), o.label);
        tickets.push({ market: m.market, long: o.long, qty: q, entryPx: px, margin: mq, paid0: paid, bucket, gen, blinding: blind(o.salt, 0n), label: o.label, commitment });
        // the call it opened in, believed only once its position note is in the pool, and the first such call kept
        const key = keyOf({ market: m.market, long: o.long, entryPx: px, paid0: paid });
        if (at.has(commitment) && !openedIn.has(key))
          openedIn.set(key, { call: m.id, at: call?.callTime ?? Number((await desk_.getFunction("calls")(m.id)).callTime) });
      }
    }
    const book = new Contract(String(await desk_.getFunction("book")()), BOOK, this.rpc);
    const pd = String(await desk_.getFunction("positions")());
    const adjusted: Adjusted[] = [];
    for (let from = fromBlock; from <= head; from += chunk)
      for (const l of await getLogsPaced(this.rpc, { address: pd, fromBlock: from, toBlock: Math.min(head, from + chunk - 1) })) {
        const e = (() => { try { return POSITION.parseLog(l); } catch { return null; } })();
        if (e?.name === "MarginAdjusted")
          adjusted.push({ market: Number(e.args.market), side: Boolean(e.args.side), oldBucket: BigInt(e.args.oldBucket), newBucket: BigInt(e.args.newBucket), add: Boolean(e.args.add) });
      }
    const spent = async (c: bigint, i: number) => Boolean(await p.getFunction("spent")(hex(nullifier(this.keys.secret, c, BigInt(i)))));
    this.positions = [];
    // one pass, growing as margin changes are followed: each ticket in the pool is checked for a liquidation (a dead
    // bucket generation: what was left is claimable, ticket_claim, and comes back as a margin note), and a spent one for a
    // margin change that replaced it
    for (let n = 0; n < tickets.length; n++) {
      const t = tickets[n]!;
      const i = at.get(t.commitment);
      if (i === undefined) continue;
      const q = quotes.get(t.market) ?? (await this.perpQuote(desk, t.market));
      quotes.set(t.market, q);
      let dead: { px: bigint; payout: bigint } | null = null;
      if (BigInt(await book.getFunction("generation")(t.market, t.long, t.bucket)) !== t.gen) {
        const l = await book.getFunction("liquidation")(t.market, t.long, t.bucket, t.gen);
        dead = { px: BigInt(l.px), payout: ticketValue(t.long, t.qty, t.entryPx, t.margin, t.paid0, BigInt(l.px), [BigInt(l.paidLong), BigInt(l.paidShort)]) };
        const b = blind(t.blinding, CLAIM_BLIND);
        const c = noteV2(MARGIN, BigInt(q.quote), dead.payout * q.unit, 0n, this.keys.owner, b, t.label);
        add(c, { kind: MARGIN, asset: BigInt(q.quote), amount: dead.payout * q.unit, blinding: b, label: t.label, commitment: c });
        // its payout note in the pool: claimed, so the position is over
        if (at.has(c))
          this.perpHistory.push({ market: t.market, long: t.long, qty: t.qty, entryPx: t.entryPx, exitPx: dead.px, margin: t.margin, payout: dead.payout, how: "liquidated", call: null, at: null });
      }
      if (await spent(t.commitment, i)) {
        const next = await this.adjustedFrom(t, adjusted, at, book, BigInt(q.quote), q.unit, [...this.notes, ...extra], add);
        if (next) tickets.push(next);
        continue;
      }
      this.positions.push({ ...t, index: i, inTree: i < this.leaves.length, liquidated: dead, opened: openedIn.get(keyOf(t)) ?? null });
    }
    for (const n of extra) if (n.amount > 0n && !this.notes.some((x) => x.commitment === n.commitment) && !(await spent(n.commitment, n.index))) this.notes.push({ ...n, spent: false });
    // newest call first; a liquidation has no call, so it goes first
    this.perpHistory.sort((a, b) => (b.at ?? Number.MAX_SAFE_INTEGER) - (a.at ?? Number.MAX_SAFE_INTEGER));
    return this;
  }

  /**
   * The position a margin change of `t` made (adjustPerp), if one is in the pool: for each public MarginAdjusted of its
   * market, side and bucket, the new margins (t's margin plus or minus whole cents) whose liquidation bucket is the event's
   * new one are tried against the pool's commitments, at each generation that bucket has had. Its margin note (the
   * amount taken out, or an added note's change) is added too.
   */
  private async adjustedFrom(
    t: Omit<Position, "inTree" | "index">,
    events: Adjusted[],
    at: Map<bigint, number>,
    book: Contract,
    quote: bigint,
    unit: bigint,
    known: Omit<LiveNote, "spent">[],
    add: (c: bigint, n: Omit<LiveNote, "spent" | "inTree" | "index">) => void,
  ) {
    const [step, mm] = [BigInt(await book.getFunction("stepOf")(t.market)), BigInt(await book.getFunction("mmOf")(t.market))];
    const market = BigInt(t.market);
    const nb = blind(t.blinding, ADJ_BLIND);
    const ob = blind(t.blinding, ADJ_OUT);
    for (const e of events) {
      if (e.market !== t.market || e.side !== t.long || e.oldBucket !== t.bucket) continue;
      const margin = (k: bigint) => (e.add ? t.margin + k * CENT : t.margin - k * CENT);
      // the bucket moves one way as k grows (a long's falls as margin is added, a short's rises): s makes it rise
      const s = (t.long ? !e.add : e.add) ? 1n : -1n;
      const key = (k: bigint) => s * liqBucket(t.long, t.qty, t.entryPx, margin(k), step, mm);
      const max = e.add ? 1n << 40n : (t.margin - 1n) / CENT;
      const first = (target: bigint, strict: boolean) => {
        let [lo, hi] = [1n, max + 1n];
        while (lo < hi) {
          const mid = (lo + hi) / 2n;
          if (strict ? key(mid) > target : key(mid) >= target) hi = mid;
          else lo = mid + 1n;
        }
        return lo;
      };
      const [lo, hi] = [first(s * e.newBucket, false), first(s * e.newBucket, true)];
      if (hi - lo > ADJ_TRIES) continue; // ponytail: a huge position spans more cents per step; record amounts if that day comes
      const gens = BigInt(await book.getFunction("generation")(t.market, t.long, e.newBucket));
      for (let k = lo; k < hi; k++)
        for (let g = 0n; g <= gens; g++) {
          const m = margin(k);
          const c = ticketNote(market, t.long, t.qty, t.entryPx, m, t.paid0, e.newBucket, g, this.keys.owner, nb, t.label);
          if (!at.has(c)) continue;
          const amount = k * CENT * unit;
          const outs = e.add
            ? known.filter((x) => x.kind === MARGIN && x.asset === quote && x.label === t.label && x.amount >= amount).map((x) => x.amount - amount)
            : [amount];
          for (const v of outs) {
            const o = noteV2(MARGIN, quote, v, 0n, this.keys.owner, ob, t.label);
            if (at.has(o)) {
              add(o, { kind: MARGIN, asset: quote, amount: v, blinding: ob, label: t.label, commitment: o });
              break;
            }
          }
          return { ...t, margin: m, bucket: e.newBucket, gen: g, blinding: nb, commitment: c };
        }
    }
    return null;
  }

  /**
   * Adds `amount` (quote micro-units, whole cents) of margin to position `pos` from one margin note of the same deposit,
   * or takes it out as a margin note (TicketMarginProof, relayed to PositionDesk). Adding moves its liquidation level
   * away; taking out must leave it within the market's leverage at the reference and its level two grid steps away.
   */
  async adjustPerp(desk: string, pos: Position, add: boolean, amount: bigint) {
    if (pos.liquidated) throw new Error("this position was liquidated: claim what is left instead");
    if (!pos.inTree) throw new Error("this position is not in the tree yet: try again in a minute");
    if (amount <= 0n || amount % CENT !== 0n) throw new Error("enter an amount in dollars and cents");
    const d = new Contract(desk, TICKETS, this.rpc);
    const pdAddr = String(await d.getFunction("positions")());
    const pd = new Contract(pdAddr, POSITION, this.rpc);
    const book = new Contract(String(await d.getFunction("book")()), BOOK, this.rpc);
    const reg = new Contract(String(await d.getFunction("registry")()), REGISTRY, this.rpc);
    const [step, mm, maxLev] = [
      BigInt(await book.getFunction("stepOf")(pos.market)),
      BigInt(await book.getFunction("mmOf")(pos.market)),
      BigInt((await reg.getFunction("market")(pos.market)).maxLeverageX10),
    ];
    const paid = ((await d.getFunction("paid")(pos.market)) as bigint[]).map(BigInt) as [bigint, bigint];
    const r = await new Contract(String(await pd.getFunction("ref")()), REF, this.rpc).getFunction("price")(pos.market);
    if (!r.ok) throw new Error("no reference price right now: try again shortly");
    const refPx = BigInt(r.px);
    const { quote, unit } = await this.perpQuote(desk, pos.market);
    const newMargin = add ? pos.margin + amount : pos.margin - amount;
    if (!add) {
      if (amount >= pos.margin) throw new Error("that is all of its margin: close the position instead");
      const equity = ticketValue(pos.long, pos.qty, pos.entryPx, newMargin, pos.paid0, refPx, paid);
      if (!withinLeverage(pos.qty, refPx, equity, maxLev)) throw new Error(`that leaves it past ${Number(maxLev) / 10}x leverage at the current price`);
      const level = liqLevel(pos.long, pos.qty, pos.entryPx, newMargin, mm);
      if (pos.long ? level + 2n * step > refPx : level < refPx + 2n * step) throw new Error("that brings its liquidation level within two grid steps of the price");
    }
    const newBucket = liqBucket(pos.long, pos.qty, pos.entryPx, newMargin, step, mm);
    if (pos.long && newBucket === 0n) throw new Error("that much margin covers the whole position: add less");
    const newGen = BigInt(await book.getFunction("generation")(pos.market, pos.long, newBucket));
    const note = add
      ? this.notes.filter((n) => n.kind === MARGIN && n.asset === BigInt(quote) && n.label === pos.label && n.inTree && !n.spent && n.amount >= amount * unit).sort((a, b) => (a.amount < b.amount ? -1 : 1))[0]
      : undefined;
    if (add && !note) throw new Error("adding margin takes one margin note from the same deposit as this position, and none holds that much");
    const asp = note ? await this.asp(note.label) : undefined;
    const out = blind(pos.blinding, ADJ_OUT);
    const nb = blind(pos.blinding, ADJ_BLIND);
    const market = BigInt(pos.market);
    const newPosition = ticketNote(market, pos.long, pos.qty, pos.entryPx, newMargin, pos.paid0, newBucket, newGen, this.keys.owner, nb, pos.label);
    const marginOut = noteV2(MARGIN, BigInt(quote), note ? note.amount - amount * unit : amount * unit, 0n, this.keys.owner, out, pos.label);
    const spent = nullifier(this.keys.secret, pos.commitment, BigInt(pos.index));
    const spentMargin = note ? nullifier(this.keys.secret, note.commitment, BigInt(note.index)) : 0n;
    const root = rootOf(this.leaves);
    const zeros = Array<bigint>(DEPTH).fill(0n);
    const proof = await this.d.prove("ticket_margin", {
      secret: this.keys.secret, label: pos.label, blinding: pos.blinding, leaf_index: BigInt(pos.index), path: pathOf(this.leaves, pos.index),
      long: pos.long, qty: pos.qty, entry_px: pos.entryPx, margin: pos.margin, paid0: pos.paid0, amount,
      note_amount: note?.amount ?? 0n, note_blinding: note?.blinding ?? 0n, note_index: BigInt(note?.index ?? 0), note_path: note ? pathOf(this.leaves, note.index) : zeros,
      out_blinding: out, new_blinding: nb, asp_index: asp?.index ?? 0n, asp_path: asp?.path ?? zeros,
      root, spent, spent_margin: spentMargin, new_position: newPosition, margin_out: marginOut, market, quote_token: BigInt(quote), quote_unit: unit,
      add, side: pos.long, old_bucket: pos.bucket, old_gen: pos.gen, new_bucket: newBucket, new_gen: newGen, ref_px: refPx, step, mm_bps: mm,
      max_lev_x10: maxLev, paid, asp_root: asp?.root ?? 0n,
    });
    const g = {
      root: hex(root), nullifier: hex(spent), marginNullifier: hex(spentMargin), newPosition: hex(newPosition), marginOut: hex(marginOut), add, side: pos.long,
      oldBucket: pos.bucket, oldGen: pos.gen, newBucket, newGen, refPx, aspRoot: hex(asp?.root ?? 0n),
    };
    return this.d.send(pdAddr, POSITION.encodeFunctionData("adjustMargin", [pos.market, g, proof]));
  }

  /**
   * Claims what was left of liquidated position `pos` (TicketClaimProof, relayed to PositionDesk): its value at the
   * liquidation's recorded price and funding, never below zero, as a margin note. Only this account can: the proof
   * spends the position with its key.
   */
  async claimPerp(desk: string, pos: Position) {
    if (!pos.liquidated) throw new Error("this position was not liquidated");
    if (!pos.inTree) throw new Error("this position is not in the tree yet: try again in a minute");
    const d = new Contract(desk, TICKETS, this.rpc);
    const book = new Contract(String(await d.getFunction("book")()), BOOK, this.rpc);
    const l = await book.getFunction("liquidation")(pos.market, pos.long, pos.bucket, pos.gen);
    const liqPx = BigInt(l.px);
    const liqPaid: [bigint, bigint] = [BigInt(l.paidLong), BigInt(l.paidShort)];
    const { quote, unit } = await this.perpQuote(desk, pos.market);
    const payout = ticketValue(pos.long, pos.qty, pos.entryPx, pos.margin, pos.paid0, liqPx, liqPaid);
    const out = blind(pos.blinding, CLAIM_BLIND);
    const payoutNote = noteV2(MARGIN, BigInt(quote), payout * unit, 0n, this.keys.owner, out, pos.label);
    const spent = nullifier(this.keys.secret, pos.commitment, BigInt(pos.index));
    const root = rootOf(this.leaves);
    const proof = await this.d.prove("ticket_claim", {
      secret: this.keys.secret, label: pos.label, blinding: pos.blinding, leaf_index: BigInt(pos.index), path: pathOf(this.leaves, pos.index),
      long: pos.long, qty: pos.qty, entry_px: pos.entryPx, margin: pos.margin, paid0: pos.paid0, out_blinding: out, root, spent, payout_note: payoutNote,
      market: BigInt(pos.market), quote_token: BigInt(quote), quote_unit: unit, side: pos.long, bucket: pos.bucket, gen: pos.gen, liq_px: liqPx, liq_paid: liqPaid,
      payout, released: pos.margin,
    });
    const k = { root: hex(root), nullifier: hex(spent), payoutNote: hex(payoutNote), side: pos.long, bucket: pos.bucket, gen: pos.gen, payout, released: pos.margin };
    return this.d.send(String(await d.getFunction("positions")()), POSITION.encodeFunctionData("claim", [pos.market, k, proof]));
  }

  /** A perps market's quote token (its registry entry) and the pool's unit for it. */
  private async perpQuote(desk: string, market: number) {
    const reg = new Contract(await new Contract(desk, TICKETS, this.rpc).getFunction("registry")(), REGISTRY, this.rpc);
    const quote = String((await reg.getFunction("market")(market)).quote);
    return { quote, unit: BigInt((await this.pool().getFunction("quotes")(quote)).unit) };
  }

  /** Seals a perps order to the operator (who clears it) and to this account (which finds it again from the chain). */
  private async sealPerp(o: TicketOrder, extra: { id: number; change: bigint; market: number }) {
    const j: PerpOrderJson = {
      owner: o.owner.toString(), salt: o.salt.toString(), label: o.label.toString(), close: o.close, long: o.long, qty: o.qty.toString(), limitUsd: o.limitUsd.toString(),
      margin: o.margin.toString(), entryPx: o.entryPx.toString(), paid0: [o.paid0[0].toString(), o.paid0[1].toString()], bucket: o.bucket.toString(), gen: o.gen.toString(), viewPub: this.keys.viewPub,
    };
    const own = JSON.stringify({ ...j, id: String(extra.id), change: extra.change.toString(), market: String(extra.market) });
    return abi.encode(["bytes[]"], [
      this.d.operatorPqPub
        ? [await sealPQ(this.d.operatorViewPub, this.d.operatorPqPub, JSON.stringify(j)), await sealPQ(this.keys.viewPub, this.pq.publicKey, own)]
        : [await seal(this.d.operatorViewPub, JSON.stringify(j)), await seal(this.keys.viewPub, own)],
    ]);
  }

  /**
   * Opens a perps position in collecting call `id` of TicketDesk `desk`: long or short `qty` (asset micro-units) at no
   * worse than `limitUsd` (micro-USD), locking `margin` (quote micro-units) from one margin note; the rest is change. The
   * side stays private (ticket_order). Leverage and the liquidation distance are checked at clearing. Returns the order's
   * commitment (its key in perpOrders).
   */
  async openPerp(desk: string, id: number, o: { long: boolean; qty: bigint; limitUsd: bigint; margin: bigint }) {
    const d = new Contract(desk, TICKETS, this.rpc);
    const market = Number((await d.getFunction("calls")(id)).market);
    const { quote, unit } = await this.perpQuote(desk, market);
    const locked = o.margin * unit;
    const note = this.notes.filter((n) => n.kind === MARGIN && n.asset === BigInt(quote) && n.inTree && !n.spent && n.amount >= locked).sort((a, b) => (a.amount < b.amount ? -1 : 1))[0];
    if (!note) throw new Error("not enough margin in one note: move margin in first, or wait for the next tree append");
    const salt = randomField();
    const order: TicketOrder = { owner: this.keys.owner, salt, label: note.label, close: false, long: o.long, qty: o.qty, limitUsd: o.limitUsd, margin: o.margin, entryPx: 0n, paid0: [0n, 0n], bucket: 0n, gen: 0n };
    const commitment = commitTicketOrder(order, BigInt(market));
    const changeAmount = note.amount - locked;
    const change = noteV2(MARGIN, BigInt(quote), changeAmount, 0n, this.keys.owner, blind(salt, 4n), note.label);
    const spent = nullifier(this.keys.secret, note.commitment, BigInt(note.index));
    const asp = await this.asp(note.label);
    // the proof binds the sealed copies and the call (TicketDesk.placementContext): replayed with other bytes, it fails
    const sealed = await this.sealPerp(order, { id, change: changeAmount, market });
    const context = BigInt(await d.getFunction("placementContext")(id, keccak256(sealed)));
    const proof = await this.d.prove("ticket_order", {
      secret: this.keys.secret, label: note.label, blinding: note.blinding, leaf_index: BigInt(note.index), path: pathOf(this.leaves, note.index), note_amount: note.amount,
      change_blinding: blind(salt, 4n), long: o.long, qty: o.qty, limit_usd: o.limitUsd, margin: o.margin, entry_px: 0n, paid0: [0n, 0n], salt,
      asp_index: asp?.index ?? 0n, asp_path: asp?.path ?? Array<bigint>(DEPTH).fill(0n), root: rootOf(this.leaves), spent, change, commitment, market: BigInt(market),
      quote_token: BigInt(quote), quote_unit: unit, close: false, side: false, bucket: 0n, gen: 0n, asp_root: asp?.root ?? 0n, min_margin: BigInt(await d.getFunction("minMargin")()), context,
    });
    const placement = { root: hex(rootOf(this.leaves)), nullifier: hex(spent), change: hex(change), commitment: hex(commitment), close: false, side: false, bucket: 0n, gen: 0n, aspRoot: hex(asp?.root ?? 0n) };
    await this.d.send(desk, TICKETS.encodeFunctionData("placeOrder", [id, placement, proof, sealed]));
    return commitment;
  }

  /** Closes position `pos` whole in collecting call `id`: a close order carrying the ticket (its side, bucket and
   *  generation are public, so a liquidated one is refused). The payout comes back as margin at settlement. Returns the
   *  order's commitment. */
  async closePerp(desk: string, id: number, pos: Position) {
    const d = new Contract(desk, TICKETS, this.rpc);
    const { quote, unit } = await this.perpQuote(desk, pos.market);
    const salt = randomField();
    const order: TicketOrder = { owner: this.keys.owner, salt, label: pos.label, close: true, long: pos.long, qty: pos.qty, limitUsd: 0n, margin: pos.margin, entryPx: pos.entryPx, paid0: pos.paid0, bucket: pos.bucket, gen: pos.gen };
    const commitment = closeOrder(order, BigInt(pos.market));
    const spent = nullifier(this.keys.secret, pos.commitment, BigInt(pos.index));
    const sealed = await this.sealPerp(order, { id, change: 0n, market: pos.market });
    const context = BigInt(await d.getFunction("placementContext")(id, keccak256(sealed)));
    const proof = await this.d.prove("ticket_order", {
      secret: this.keys.secret, label: pos.label, blinding: pos.blinding, leaf_index: BigInt(pos.index), path: pathOf(this.leaves, pos.index), note_amount: 0n,
      change_blinding: 0n, long: pos.long, qty: pos.qty, limit_usd: 0n, margin: pos.margin, entry_px: pos.entryPx, paid0: pos.paid0, salt,
      asp_index: 0n, asp_path: Array<bigint>(DEPTH).fill(0n), root: rootOf(this.leaves), spent, change: 0n, commitment, market: BigInt(pos.market),
      quote_token: BigInt(quote), quote_unit: unit, close: true, side: pos.long, bucket: pos.bucket, gen: pos.gen, asp_root: 0n, min_margin: BigInt(await d.getFunction("minMargin")()), context,
    });
    const placement = { root: hex(rootOf(this.leaves)), nullifier: hex(spent), change: hex(0n), commitment: hex(commitment), close: true, side: pos.long, bucket: pos.bucket, gen: pos.gen, aspRoot: hex(0n) };
    await this.d.send(desk, TICKETS.encodeFunctionData("placeOrder", [id, placement, proof, sealed]));
    return commitment;
  }

  /**
   * Takes perps order `o` back (TicketReclaimProof, relayed): a cancel while its call collects, or once the call was
   * voided; a call pinned and not settled within the deadline is abandoned first. An open order's margin comes back as a
   * margin note, a close order's ticket comes back unchanged. Only this account can: the proof needs its spending key.
   */
  async takeBackPerp(desk: string, o: PerpOrder) {
    const d = new Contract(desk, TICKETS, this.rpc);
    const c = await d.getFunction("calls")(o.id);
    const now = (await this.rpc.getBlock("latest"))!.timestamp;
    const how = takeBack({ settled: Boolean(c.settled), voided: Boolean(c.voided), pinnedAt: Number(c.pinnedAt), callTime: Number(c.callTime) }, now);
    if (!how) throw new Error(c.settled ? "this call is settled: nothing to take back" : "this call is being settled: wait for its result");
    if (how === "abandon") await this.d.send(desk, TICKETS.encodeFunctionData("abandon", [o.id]));
    const { quote, unit } = await this.perpQuote(desk, o.market);
    const x = o.order;
    const market = BigInt(o.market);
    const back = blind(x.salt, 3n);
    const refund = x.close
      ? ticketNote(market, x.long, x.qty, x.entryPx, x.margin, x.paid0, x.bucket, x.gen, x.owner, back, x.label)
      : noteV2(MARGIN, BigInt(quote), x.margin * unit, 0n, x.owner, back, x.label);
    const spent = orderNullifier(this.keys.secret, o.commitment);
    const proof = await this.d.prove("ticket_reclaim", {
      secret: this.keys.secret, label: x.label, long: x.long, qty: x.qty, limit_usd: x.limitUsd, margin: x.margin, entry_px: x.entryPx, paid0: x.paid0,
      bucket: x.bucket, gen: x.gen, salt: x.salt, market, quote_token: BigInt(quote), quote_unit: unit, commitment: o.commitment, spent, refund, close: x.close,
    });
    return this.d.send(desk, TICKETS.encodeFunctionData("reclaim", [o.id, o.slot, hex(spent), hex(refund), proof]));
  }

  /** An outcome market's quote token and the pool's unit for it. */
  private async outcomeQuote(desk: string, market: number) {
    const reg = new Contract(await new Contract(desk, OUTCOMES, this.rpc).getFunction("registry")(), REGISTRY, this.rpc);
    const quote = String((await reg.getFunction("market")(market)).quote);
    return { quote, unit: BigInt((await this.pool().getFunction("quotes")(quote)).unit) };
  }

  /**
   * Reads this account's outcome orders and shares from OutcomeDesk `desk` (after `sync`): each order from its own
   * sealed copy, what it filled from the keeper's sealed result (believed only once the note it implies is in the pool),
   * its change, what came back from a take-back, and the margin a claim paid. Margin notes found join `notes`.
   */
  async syncOutcomes(desk: string, fromBlock = this.d.fromBlock ?? 0) {
    const head = await this.rpc.getBlockNumber();
    const logs: Awaited<ReturnType<JsonRpcProvider["getLogs"]>> = [];
    for (let from = fromBlock; from <= head; from += LOG_CHUNK)
      logs.push(...(await getLogsPaced(this.rpc, { address: desk, fromBlock: from, toBlock: Math.min(head, from + LOG_CHUNK - 1) })));
    const at = new Map(this.queued.map((c, i) => [c, i]));
    const d = new Contract(desk, OUTCOMES, this.rpc);
    const mine = new Map<bigint, { id: number; slot: number; market: number; change: bigint; j: OutcomeJson }>();
    const results = new Map<number, string[]>();
    const reclaimed = new Map<bigint, boolean>();
    for (const l of logs) {
      const e = (() => { try { return OUTCOMES.parseLog(l); } catch { return null; } })();
      if (!e) continue;
      // anything that does not decode, open and check out is skipped, never allowed to stop the sync
      try {
        if (e.name === "OrderResting") {
          for (const s of abi.decode(["bytes[]"], e.args.sealedOrder)[0] as string[]) {
            const plain = await openAny(s, { viewPriv: this.keys.viewPriv, pqSecret: this.pq.secretKey }).catch(() => null);
            if (!plain) continue;
            const j = JSON.parse(plain) as OutcomeJson & { id: string; market: string; change: string };
            if (j.id !== String(e.args.id) || BigInt(j.owner) !== this.keys.owner) continue;
            const side = j.side === 1 ? 1 : 0;
            if (orderV2(OUTCOME, this.keys.owner, outcomeAsset(BigInt(j.market), side), j.buy, BigInt(j.qty), j.hasLimit, BigInt(j.limitUsd), false, 0n, BigInt(j.lock), BigInt(j.salt), BigInt(j.label)) !== BigInt(e.args.commitment)) continue;
            mine.set(BigInt(e.args.commitment), { id: Number(e.args.id), slot: Number(e.args.slot), market: Number(j.market), change: BigInt(j.change), j });
          }
        } else if (e.name === "CallSettled") {
          results.set(Number(e.args.id), (abi.decode(["bytes[]"], e.args.notes)[0] as string[]) ?? []);
        } else if (e.name === "OrderReclaimed") {
          reclaimed.set(BigInt(e.args.commitment), Boolean(e.args.cancelled));
        }
      } catch {
        continue;
      }
    }
    const quotes = new Map<number, { quote: string; unit: bigint }>();
    const quoteOf = async (m: number) => quotes.get(m) ?? (quotes.set(m, await this.outcomeQuote(desk, m)), quotes.get(m)!);
    const margins: Omit<LiveNote, "spent" | "inTree" | "index">[] = [];
    const shares: Omit<OutcomeHolding, "inTree" | "index">[] = [];
    const owner = this.keys.owner;
    const addMargin = async (m: number, amount: bigint, b: bigint, label: bigint) => {
      const { quote, unit } = await quoteOf(m);
      const commitment = noteV2(MARGIN, BigInt(quote), amount * unit, 0n, owner, b, label);
      margins.push({ kind: MARGIN, asset: BigInt(quote), amount: amount * unit, blinding: b, label, commitment });
      return commitment;
    };
    const addShares = (m: number, side: 0 | 1, n: bigint, b: bigint, label: bigint) => {
      const commitment = outcomeNote(BigInt(m), side, n, owner, b, label);
      shares.push({ market: m, side, shares: n, blinding: b, label, commitment });
      return commitment;
    };
    this.outcomeOrders = [];
    for (const [commitment, m] of mine) {
      const j = m.j;
      const [salt, label, side, qty, lock] = [BigInt(j.salt), BigInt(j.label), (j.side === 1 ? 1 : 0) as 0 | 1, BigInt(j.qty), BigInt(j.lock)];
      // the placement's change: quote left in the spent margin note, or shares left in the spent outcome note
      if (j.buy) {
        const { unit } = await quoteOf(m.market);
        if (m.change > 0n) await addMargin(m.market, m.change / unit, blind(salt, 4n), label);
      } else if (m.change > 0n) addShares(m.market, side, m.change, blind(salt, 4n), label);
      const c = await d.getFunction("calls")(m.id);
      const call = { settled: Boolean(c.settled), voided: Boolean(c.voided), pinnedAt: Number(c.pinnedAt), callTime: Number(c.callTime) };
      const entry: OutcomeOrderLive = {
        id: m.id, slot: m.slot, market: m.market, side, buy: j.buy, qty, limitUsd: BigInt(j.limitUsd), lock, salt, label, commitment,
        status: reclaimed.has(commitment) ? (reclaimed.get(commitment) ? "cancelled" : "reclaimed") : call.settled ? "settled" : call.voided ? "voided" : "resting",
        filled: null, price: null, call,
      };
      this.outcomeOrders.push(entry);
      if (reclaimed.has(commitment)) {
        if (j.buy) await addMargin(m.market, lock, blind(salt, 3n), label);
        else addShares(m.market, side, lock, blind(salt, 3n), label);
        continue;
      }
      const sealed = results.get(m.id)?.[m.slot];
      if (!sealed || sealed === "0x") continue;
      const plain = await openAny(sealed, { viewPriv: this.keys.viewPriv, pqSecret: this.pq.secretKey }).catch(() => null);
      if (!plain) continue;
      let q: bigint, p: bigint;
      try {
        const r = JSON.parse(plain) as { q: string; p: string };
        [q, p] = [BigInt(r.q), BigInt(r.p)];
      } catch {
        continue;
      }
      if (q > (j.buy ? qty : lock) || p > ONE_USD) continue; // a wrong result, ignored
      const price = side === 0 ? p : ONE_USD - p;
      const value = q * price;
      const fee = (value * BigInt(c.feeBps) + 9_999n) / 10_000n;
      if (j.buy && value + fee > lock) continue;
      const implied = j.buy
        ? [addShares(m.market, side, q, blind(salt, 0n), label), await addMargin(m.market, lock - value - fee, blind(salt, 1n), label)]
        : [await addMargin(m.market, value - fee, blind(salt, 0n), label), addShares(m.market, side, lock - q, blind(salt, 1n), label)];
      if (implied.some((x) => at.has(x))) [entry.filled, entry.price] = [q, price];
    }
    // shares in the pool and unspent are held; a claimed note's payout (blinded from it) is margin
    const spent = async (c: bigint, i: number) => Boolean(await this.pool().getFunction("spent")(hex(nullifier(this.keys.secret, c, BigInt(i)))));
    const pay = new Map<number, bigint[] | null>();
    this.holdings = [];
    for (const h of shares) {
      const i = at.get(h.commitment);
      if (i === undefined || h.shares === 0n || this.holdings.some((x) => x.commitment === h.commitment)) continue;
      if (!(await spent(h.commitment, i))) {
        this.holdings.push({ ...h, index: i, inTree: i < this.leaves.length });
        continue;
      }
      if (!pay.has(h.market)) {
        const r = await d.getFunction("resolutions")(h.market);
        pay.set(h.market, r.resolved ? [BigInt(r.pay[0]), BigInt(r.pay[1])] : null);
      }
      const p = pay.get(h.market);
      if (p) await addMargin(h.market, h.shares * p[h.side]!, blind(h.blinding, CLAIM_BLIND), h.label);
    }
    for (const n of margins) {
      const i = at.get(n.commitment);
      if (i === undefined || n.amount === 0n || this.notes.some((x) => x.commitment === n.commitment)) continue;
      if (!(await spent(n.commitment, i))) this.notes.push({ ...n, index: i, inTree: i < this.leaves.length, spent: false });
    }
    this.notes.sort((a, b) => a.index - b.index);
    this.outcomeOrders.sort((a, b) => b.id - a.id || a.slot - b.slot);
    return this;
  }

  /**
   * Places an outcome order in collecting call `id` of OutcomeDesk `desk`: a buy of `qty` shares of `side` at no more than
   * `limitUsd` a share, locking `lock` quote micro-units from one margin note; or a sell of `qty` shares from one Outcome
   * note at no less than `limitUsd`. Side and direction stay private (outcome_order). Returns the order's commitment.
   */
  async placeOutcome(desk: string, id: number, o: { side: 0 | 1; buy: boolean; qty: bigint; limitUsd: bigint; lock?: bigint }) {
    const d = new Contract(desk, OUTCOMES, this.rpc);
    const market = Number((await d.getFunction("calls")(id)).market);
    const { quote, unit } = await this.outcomeQuote(desk, market);
    const lock = o.buy ? o.lock! : o.qty;
    const salt = randomField();
    let n: { amount: bigint; blinding: bigint; label: bigint; commitment: bigint; index: number };
    let change: bigint;
    let left: bigint;
    if (o.buy) {
      const note = this.notes.filter((x) => x.kind === MARGIN && x.asset === BigInt(quote) && x.inTree && !x.spent && x.amount >= lock * unit).sort((a, b) => (a.amount < b.amount ? -1 : 1))[0];
      if (!note) throw new Error("not enough margin in one note: add margin first, or wait for the next tree append");
      n = note;
      left = note.amount - lock * unit;
      change = noteV2(MARGIN, BigInt(quote), left, 0n, this.keys.owner, blind(salt, 4n), note.label);
    } else {
      const h = this.holdings.filter((x) => x.market === market && x.side === o.side && x.inTree && x.shares >= o.qty).sort((a, b) => (a.shares < b.shares ? -1 : 1))[0];
      if (!h) throw new Error("not enough of these shares in one note, or they are not in the tree yet");
      n = { amount: h.shares, blinding: h.blinding, label: h.label, commitment: h.commitment, index: h.index };
      left = h.shares - o.qty;
      change = outcomeNote(BigInt(market), o.side, left, this.keys.owner, blind(salt, 4n), h.label);
    }
    const commitment = orderV2(OUTCOME, this.keys.owner, outcomeAsset(BigInt(market), o.side), o.buy, o.qty, true, o.limitUsd, false, 0n, lock, salt, n.label);
    const spent = nullifier(this.keys.secret, n.commitment, BigInt(n.index));
    const asp = await this.asp(n.label);
    const root = rootOf(this.leaves);
    const proof = await this.d.prove("outcome_order", {
      secret: this.keys.secret, label: n.label, blinding: n.blinding, leaf_index: BigInt(n.index), path: pathOf(this.leaves, n.index), note_amount: n.amount,
      change_blinding: blind(salt, 4n), side: BigInt(o.side), buy: o.buy, qty: o.qty, has_limit: true, limit: o.limitUsd, lock, salt,
      asp_index: asp?.index ?? 0n, asp_path: asp?.path ?? Array<bigint>(DEPTH).fill(0n), root, spent, change, commitment, market: BigInt(market),
      quote_token: BigInt(quote), quote_unit: unit, asp_root: asp?.root ?? 0n,
      min_amount: [BigInt(await d.getFunction("minAmount")(0)), BigInt(await d.getFunction("minAmount")(1))],
    });
    const j: OutcomeJson = {
      owner: this.keys.owner.toString(), salt: salt.toString(), label: n.label.toString(), side: o.side, buy: o.buy, qty: o.qty.toString(), hasLimit: true,
      limitUsd: o.limitUsd.toString(), lock: lock.toString(), viewPub: this.keys.viewPub,
    };
    const own = JSON.stringify({ ...j, id: String(id), market: String(market), change: left.toString() });
    const sealed = abi.encode(["bytes[]"], [
      this.d.operatorPqPub
        ? [await sealPQ(this.d.operatorViewPub, this.d.operatorPqPub, JSON.stringify(j)), await sealPQ(this.keys.viewPub, this.pq.publicKey, own)]
        : [await seal(this.d.operatorViewPub, JSON.stringify(j)), await seal(this.keys.viewPub, own)],
    ]);
    const placement = { root: hex(root), nullifier: hex(spent), change: hex(change), commitment: hex(commitment), aspRoot: hex(asp?.root ?? 0n) };
    await this.d.send(desk, OUTCOMES.encodeFunctionData("placeOrder", [id, placement, proof, sealed]));
    return commitment;
  }

  /** Takes outcome order `o` back (outcome_reclaim, relayed): a cancel while its call collects, or once it was voided. */
  async takeBackOutcome(desk: string, o: OutcomeOrderLive) {
    const d = new Contract(desk, OUTCOMES, this.rpc);
    const c = await d.getFunction("calls")(o.id);
    const now = (await this.rpc.getBlock("latest"))!.timestamp;
    const how = takeBack({ settled: Boolean(c.settled), voided: Boolean(c.voided), pinnedAt: Number(c.pinnedAt), callTime: Number(c.callTime) }, now);
    if (!how) throw new Error(c.settled ? "this call is settled: nothing to take back" : "this call is being settled: wait for its result");
    if (how === "abandon") await this.d.send(desk, OUTCOMES.encodeFunctionData("abandon", [o.id]));
    const { quote, unit } = await this.outcomeQuote(desk, o.market);
    const market = BigInt(o.market);
    const back = blind(o.salt, 3n);
    const refund = o.buy ? noteV2(MARGIN, BigInt(quote), o.lock * unit, 0n, this.keys.owner, back, o.label) : outcomeNote(market, o.side, o.lock, this.keys.owner, back, o.label);
    const spent = orderNullifier(this.keys.secret, o.commitment);
    const proof = await this.d.prove("outcome_reclaim", {
      secret: this.keys.secret, label: o.label, side: BigInt(o.side), buy: o.buy, qty: o.qty, has_limit: true, limit: o.limitUsd, lock: o.lock, salt: o.salt,
      market, quote_token: BigInt(quote), quote_unit: unit, commitment: o.commitment, spent, refund,
    });
    return this.d.send(desk, OUTCOMES.encodeFunctionData("reclaim", [o.id, o.slot, hex(spent), hex(refund), proof]));
  }

  /** Claims shares `h` of a resolved market (outcome_claim, relayed): they become a margin note of what they pay. */
  async claimOutcome(desk: string, h: OutcomeHolding) {
    if (!h.inTree) throw new Error("these shares are not in the tree yet: try again in a minute");
    const d = new Contract(desk, OUTCOMES, this.rpc);
    const r = await d.getFunction("resolutions")(h.market);
    if (!r.resolved) throw new Error("this market is not resolved yet");
    const pay = [BigInt(r.pay[0]), BigInt(r.pay[1])];
    const { quote, unit } = await this.outcomeQuote(desk, h.market);
    const out = blind(h.blinding, CLAIM_BLIND);
    const payout = noteV2(MARGIN, BigInt(quote), h.shares * pay[h.side]! * unit, 0n, this.keys.owner, out, h.label);
    const spent = nullifier(this.keys.secret, h.commitment, BigInt(h.index));
    const root = rootOf(this.leaves);
    const proof = await this.d.prove("outcome_claim", {
      secret: this.keys.secret, label: h.label, blinding: h.blinding, leaf_index: BigInt(h.index), path: pathOf(this.leaves, h.index), side: BigInt(h.side),
      shares: h.shares, out_blinding: out, root, spent, payout, market: BigInt(h.market), quote_token: BigInt(quote), quote_unit: unit, pay,
    });
    return this.d.send(desk, OUTCOMES.encodeFunctionData("claim", [h.market, hex(root), hex(spent), hex(payout), proof]));
  }

  /** A note of exactly `amount` (of `kind`), or null: what a lane-out spends whole. */
  exact(asset: bigint, amount: bigint, kind: bigint) {
    return this.notes.find((n) => n.kind === kind && n.asset === asset && n.amount === amount && n.inTree && !n.spent) ?? null;
  }

  /** A private transfer to this account that splits off a note of exactly `amount` (the rest stays as change). */
  async split(asset: bigint, amount: bigint, kind: bigint = ASSET) {
    const ins = this.cover(asset, amount, kind);
    const change = ins.reduce((t, n) => t + n.amount, 0n) - amount;
    return this.transact(asset, ins, [this.self(amount), this.self(change)], 0n, ZeroAddress, kind);
  }

  /** This account's `j`-th lane exit key: its address labels the lane's arrival on the other pool, and it signs which
   *  note the lane becomes (LaneDesk.exitDigest), so nobody else can complete the lane into a note of their own. From the
   *  spending secret (never the blinding key, which a view-only grant may share): it moves value. */
  exitKey(j: number) {
    return new Wallet(keccak256(abi.encode(["uint256", "string", "uint256"], [this.keys.secret, "luminary.lane.exit", j])));
  }

  /** This account's `j`-th lane exit address. */
  exitAddress(j: number) {
    return this.exitKey(j).address;
  }

  /** The first exit address this account has not used on any of `desks` (every lane desk, both directions: an exit is
   *  never reused, so two lanes are never linked by it). Each desk is read on its own chain (`rpcUrl`). */
  async nextExit(desks: { desk: string; rpcUrl: string; fromBlock?: number }[]) {
    const used = new Set<string>();
    for (const d of desks) {
      const rpc = rpcFor(d.rpcUrl);
      const head = await rpc.getBlockNumber();
      const chunk = LOG_CHUNK;
      for (let from = d.fromBlock ?? 0; from <= head; from += chunk) {
        for (const l of await getLogsPaced(rpc, { address: d.desk, topics: [LANE.getEvent("LaneOut")!.topicHash], fromBlock: from, toBlock: Math.min(head, from + chunk - 1) }))
          used.add(getAddress(LANE.parseLog(l)!.args.exit));
      }
    }
    for (let j = 0; j < LANE_SCAN; j++) if (!used.has(this.exitAddress(j))) return j;
    throw new Error("every lane exit address of this account is used");
  }

  /**
   * Sends `amount` of `kind` (margin for perps) over lane desk `desk` (on this account's pool) to `dest`'s desk and pool:
   * spends one note of exactly `amount` (split first) with no change, under the lane's context, so the proof can only be
   * used for this lane, and pays this account's exit address `j` over there. Returns the lane's id and its transaction.
   */
  async laneOut(desk: string, dest: { chainId: number; desk: string; asset: string }, asset: bigint, amount: bigint, kind: bigint, j: number) {
    const note = this.exact(asset, amount, kind);
    if (!note) throw new Error("no note of exactly this amount: split one off first");
    const lane = new Contract(desk, LANE, this.rpc);
    const exit = this.exitAddress(j);
    const id = BigInt(await lane.getFunction("laneCount")());
    const context = BigInt(await lane.getFunction("laneContext")(id, dest.chainId, dest.desk, dest.asset, kind, exit));
    const dummyBlinding = randomField();
    const dummy = noteV2(kind, asset, 0n, 0n, this.keys.owner, dummyBlinding, note.label);
    const outB = [randomField(), randomField()];
    const outputs = outB.map((b) => noteV2(kind, asset, 0n, 0n, this.keys.owner, b, note.label));
    const spent = [nullifier(this.keys.secret, note.commitment, BigInt(note.index)), nullifier(this.keys.secret, dummy, 0n)];
    const root = rootOf(this.leaves);
    const asp = await this.asp(note.label); // value leaves the pool: its deposit must be approved where the pool screens
    const proof = await this.d.prove("transact_v2", {
      secret: this.keys.secret, label: note.label, in_amounts: [amount, 0n], in_blindings: [note.blinding, dummyBlinding], in_indexes: [BigInt(note.index), 0n],
      in_paths: [pathOf(this.leaves, note.index), Array<bigint>(DEPTH).fill(0n)], out_owners: [this.keys.owner, this.keys.owner], out_amounts: [0n, 0n], out_blindings: outB,
      asp_index: asp?.index ?? 0n, asp_path: asp?.path ?? Array<bigint>(DEPTH).fill(0n), root, asp_root: asp?.root ?? 0n, spent, outputs, kind, asset,
      released: amount, fee: 0n, context, public_label: 0n,
    });
    const o = {
      root: hex(root), aspRoot: hex(asp?.root ?? 0n), nullifiers: spent.map(hex), outputs: outputs.map(hex), kind, asset: getAddress("0x" + asset.toString(16).padStart(40, "0")),
      amount, destChain: dest.chainId, destDesk: dest.desk, destAsset: dest.asset, exit,
    };
    const tx = await this.d.send(desk, LANE.encodeFunctionData("laneOut", [o, proof]));
    return { id, tx, exit };
  }

  /** On the destination pool: turns attested lane `l` (to this account's exit `j`) into a note here (DepositProofV2). */
  async completeLane(desk: string, l: { srcChain: bigint; srcDesk: string; srcAsset: string; id: bigint; destChain: bigint; destDesk: string; destAsset: string; kind: number; amount: bigint; exit: string }, j: number) {
    if (getAddress(l.exit) !== this.exitAddress(j)) throw new Error("this lane does not pay this account's exit address");
    const asset = BigInt(l.destAsset);
    const kind = BigInt(l.kind);
    const label = BigInt(await this.pool().getFunction("depositLabel")(l.exit));
    const blinding = blind(this.keys.blindKey, LANE_DOMAIN + BigInt(j));
    const commitment = noteV2(kind, asset, l.amount, 0n, this.keys.owner, blinding, label);
    const proof = await this.d.prove("deposit_v2", { owner: this.keys.owner, blinding, commitment, kind, asset, amount: l.amount, label });
    const lane = [l.srcChain, l.srcDesk, l.srcAsset, l.id, l.destChain, l.destDesk, l.destAsset, l.kind, l.amount, l.exit];
    // LaneDesk.exitDigest, computed here (never signed as a remote node returns it): this chain, this desk, lane, note
    const digest = keccak256(abi.encode(["bytes32", "uint256", "address", "bytes32", "bytes32"], [keccak256(toUtf8Bytes("luminary.lane.complete")), this.d.chainId, getAddress(desk), laneHash(l), hex(commitment)]));
    const exitSig = this.exitKey(j).signMessageSync(getBytes(digest)); // the exit address chooses this note
    return this.d.send(desk, LANE.encodeFunctionData("complete", [lane, hex(commitment), proof, exitSig]));
  }
}

