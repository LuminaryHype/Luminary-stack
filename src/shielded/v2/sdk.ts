// Luminary V2 SDK: one shielded account over every V2 note kind (asset, margin, position, ticket, Square, outcome), and
// the witness for each product's order, built exactly as its circuit (circuits_v2/*) checks it. A builder picks the note
// it spends, derives the change, the nullifier and the order commitment, and returns the circuit's inputs by name plus
// the public values the desk contract takes. `src/shielded/v2/sdk.check.ts` runs every builder's witness through the
// compiled circuit. Chain reading, sealing and submission are the app's (M12 wires them to the deployed desks).
import { DEPTH, FEE_LABEL, blind, nullifier, ownerPub, pathOf, rootOf } from "../protocol";
import { NOTE_KIND, noteV2, orderV2, outcomeAsset, outcomeNote, squareNote, squareOrderHash } from "./notes";
import { perkNullifier, tierKey, tierPath, type TierEntry } from "./tiers";

export type Kind = keyof typeof NOTE_KIND;

/** A note this account owns, at its leaf in the pool's tree. */
export interface OwnedNote {
  kind: Kind;
  asset: bigint; // token (asset, margin) or market id (position, ticket, Square, outcome)
  amount: bigint;
  aux: bigint; // the kind's own data: outcome side, ticket terms; 0 for fungible kinds
  blinding: bigint;
  label: bigint;
  leaf: number;
  spent?: boolean;
}

export type Inputs = Record<string, bigint | boolean | bigint[] | bigint[][]>;
export interface Built {
  circuit: string; // circuits_v2 package
  inputs: Inputs;
  commitment: bigint; // the order's (or the claim's output)
  spent: bigint;
  change: bigint;
}

const zeroPath = () => Array<bigint>(DEPTH).fill(0n);

export class V2Account {
  readonly owner: bigint;

  /** `leaves`: the pool's tree, in order; `notes`: the ones this secret owns (the app finds them from memos). */
  constructor(
    private readonly secret: bigint,
    private readonly leaves: bigint[],
    readonly notes: OwnedNote[],
  ) {
    this.owner = ownerPub(secret);
  }

  commitmentOf(n: OwnedNote) {
    return noteV2(NOTE_KIND[n.kind], n.asset, n.amount, n.aux, this.owner, n.blinding, n.label);
  }

  /** One balance: every unspent note, totalled by kind, asset and (for outcomes) side. */
  balances() {
    const out = new Map<string, { kind: Kind; asset: bigint; aux: bigint; amount: bigint; notes: number }>();
    for (const n of this.notes) {
      if (n.spent) continue;
      const key = `${n.kind}:${n.asset}:${n.kind === "Outcome" ? n.aux : 0n}`;
      const b = out.get(key) ?? { kind: n.kind, asset: n.asset, aux: n.kind === "Outcome" ? n.aux : 0n, amount: 0n, notes: 0 };
      b.amount += n.amount;
      b.notes += 1;
      out.set(key, b);
    }
    return [...out.values()];
  }

  /** The largest unspent note of a kind, asset (and side) holding at least `need`, checked to sit in the tree. */
  pick(kind: Kind, asset: bigint, need: bigint, aux = 0n): OwnedNote {
    const n = this.notes
      .filter((x) => !x.spent && x.kind === kind && x.asset === asset && x.aux === aux && x.amount >= need)
      .sort((a, b) => (a.amount > b.amount ? -1 : 1))[0];
    if (!n) throw new Error(`no ${kind} note of ${asset} holding ${need}`);
    if (this.leaves[n.leaf] !== this.commitmentOf(n)) throw new Error("the note is not at its leaf");
    return n;
  }

  private spend(n: OwnedNote) {
    return {
      root: rootOf(this.leaves),
      path: pathOf(this.leaves, n.leaf),
      spent: nullifier(this.secret, this.commitmentOf(n), BigInt(n.leaf)),
    };
  }

  /** A spot order on a V2 pool (order_validity_v2): a buy locks quote, a sell its asset (lock = qty); no relayer fee. */
  spotOrder(o: {
    asset: bigint;
    unit: bigint;
    quoteToken: bigint;
    quoteUnit: bigint;
    buy: boolean;
    qty: bigint;
    limitUsd?: bigint;
    roll?: boolean;
    rollsLeft?: bigint;
    lock: bigint;
    salt: bigint;
    minLock: [bigint, bigint];
    context?: bigint;
    asp?: { index: bigint; path: bigint[]; root: bigint }; // the note's label in the pool's association set, where required
  }): Built {
    const noteAsset = o.buy ? o.quoteToken : o.asset;
    const locked = o.lock * (o.buy ? o.quoteUnit : o.unit);
    const n = this.pick("Asset", noteAsset, locked);
    const s = this.spend(n);
    const change = noteV2(NOTE_KIND.Asset, noteAsset, n.amount - locked, 0n, this.owner, blind(o.salt, 4n), n.label);
    const roll = o.roll ?? false;
    const rollsLeft = o.rollsLeft ?? 0n;
    const commitment = orderV2(NOTE_KIND.Asset, this.owner, o.asset, o.buy, o.qty, o.limitUsd !== undefined, o.limitUsd ?? 0n, roll, rollsLeft, o.lock, o.salt, n.label);
    return {
      circuit: "order_validity_v2",
      commitment,
      spent: s.spent,
      change,
      inputs: {
        secret: this.secret, label: n.label, blinding: n.blinding, note_amount: n.amount, leaf_index: BigInt(n.leaf), path: s.path,
        change_blinding: blind(o.salt, 4n), fee_label: 0n, fee_note_amount: 0n, fee_blinding: 0n, fee_index: 0n, fee_path: zeroPath(),
        fee_change_blinding: 0n, buy: o.buy, qty: o.qty, has_limit: o.limitUsd !== undefined, limit_usd: o.limitUsd ?? 0n, roll,
        rolls_left: rollsLeft, lock: o.lock, salt: o.salt, asp_index: o.asp?.index ?? 0n, asp_path: o.asp?.path ?? zeroPath(), fee_asp_index: 0n, fee_asp_path: zeroPath(),
        root: s.root, spent: s.spent, fee_spent: 0n, change, fee_change: 0n, asset: o.asset, unit: o.unit, quote_token: o.quoteToken,
        quote_unit: o.quoteUnit, commitment, fee: 0n, context: o.context ?? 0n, asp_root: o.asp?.root ?? 0n, min_lock: o.minLock,
      },
    };
  }

  /** An outcome order (outcome_order): buy either side from a margin note, or sell an Outcome note's shares. */
  outcomeOrder(o: { market: bigint; side: 0 | 1; buy: boolean; qty: bigint; limitUsd?: bigint; lock: bigint; salt: bigint; quoteToken: bigint; quoteUnit: bigint; minAmount: [bigint, bigint] }): Built {
    const n = o.buy ? this.pick("Margin", o.quoteToken, o.lock * o.quoteUnit) : this.pick("Outcome", o.market, o.qty, BigInt(o.side));
    const s = this.spend(n);
    const left = n.amount - (o.buy ? o.lock * o.quoteUnit : o.qty);
    const change = o.buy
      ? noteV2(NOTE_KIND.Margin, o.quoteToken, left, 0n, this.owner, blind(o.salt, 4n), n.label)
      : outcomeNote(o.market, o.side, left, this.owner, blind(o.salt, 4n), n.label);
    const hasLimit = o.limitUsd !== undefined;
    const commitment = orderV2(NOTE_KIND.Outcome, this.owner, outcomeAsset(o.market, o.side), o.buy, o.qty, hasLimit, o.limitUsd ?? 0n, false, 0n, o.lock, o.salt, n.label);
    return {
      circuit: "outcome_order",
      commitment,
      spent: s.spent,
      change,
      inputs: {
        secret: this.secret, label: n.label, blinding: n.blinding, leaf_index: BigInt(n.leaf), path: s.path, note_amount: n.amount,
        change_blinding: blind(o.salt, 4n), side: BigInt(o.side), buy: o.buy, qty: o.qty, has_limit: hasLimit, limit: o.limitUsd ?? 0n,
        lock: o.lock, salt: o.salt, asp_index: 0n, asp_path: zeroPath(), root: s.root, spent: s.spent, change, commitment,
        market: o.market, quote_token: o.quoteToken, quote_unit: o.quoteUnit, asp_root: 0n, min_amount: o.minAmount,
      },
    };
  }

  /** A Square mint (from margin) or redemption (from a Square note): square_order. */
  squareOrder(o: { market: bigint; mint: boolean; amount: bigint; limit: bigint; salt: bigint; quoteToken: bigint; quoteUnit: bigint; minAmount: [bigint, bigint] }): Built {
    const n = o.mint ? this.pick("Margin", o.quoteToken, o.amount * o.quoteUnit) : this.pick("Square", o.market, o.amount);
    const s = this.spend(n);
    const left = n.amount - (o.mint ? o.amount * o.quoteUnit : o.amount);
    const change = o.mint
      ? noteV2(NOTE_KIND.Margin, o.quoteToken, left, 0n, this.owner, blind(o.salt, 4n), n.label)
      : squareNote(o.market, left, this.owner, blind(o.salt, 4n), n.label);
    const commitment = squareOrderHash(this.owner, o.market, o.mint, o.amount, o.limit, o.salt, n.label);
    return {
      circuit: "square_order",
      commitment,
      spent: s.spent,
      change,
      inputs: {
        secret: this.secret, label: n.label, blinding: n.blinding, leaf_index: BigInt(n.leaf), path: s.path, note_amount: n.amount,
        change_blinding: blind(o.salt, 4n), mint: o.mint, amount: o.amount, limit: o.limit, salt: o.salt, asp_index: 0n,
        asp_path: zeroPath(), root: s.root, spent: s.spent, change, commitment, market: o.market, quote_token: o.quoteToken,
        quote_unit: o.quoteUnit, asp_root: 0n, min_amount: o.minAmount,
      },
    };
  }

  /** A Capped Ticket open from a margin note (ticket_order, open). */
  /** `context` is TicketDesk.placementContext(call, keccak256(sealed copies)): the proof binds the bytes it is placed with. */
  ticketOpen(o: { market: bigint; long: boolean; qty: bigint; limitUsd: bigint; margin: bigint; salt: bigint; quoteToken: bigint; quoteUnit: bigint; minMargin: bigint; context?: bigint }): Built {
    const n = this.pick("Margin", o.quoteToken, o.margin * o.quoteUnit);
    const s = this.spend(n);
    const change = noteV2(NOTE_KIND.Margin, o.quoteToken, n.amount - o.margin * o.quoteUnit, 0n, this.owner, blind(o.salt, 4n), n.label);
    const commitment = orderV2(NOTE_KIND.Ticket, this.owner, o.market, o.long, o.qty, true, o.limitUsd, false, 0n, o.margin, o.salt, n.label);
    return {
      circuit: "ticket_order",
      commitment,
      spent: s.spent,
      change,
      inputs: {
        secret: this.secret, label: n.label, blinding: n.blinding, leaf_index: BigInt(n.leaf), path: s.path, note_amount: n.amount,
        change_blinding: blind(o.salt, 4n), long: o.long, qty: o.qty, limit_usd: o.limitUsd, margin: o.margin, entry_px: 0n,
        paid0: [0n, 0n], salt: o.salt, asp_index: 0n, asp_path: zeroPath(), root: s.root, spent: s.spent, change, commitment,
        market: o.market, quote_token: o.quoteToken, quote_unit: o.quoteUnit, close: false, side: false, bucket: 0n, gen: 0n,
        asp_root: 0n, min_margin: o.minMargin, context: o.context ?? 0n,
      },
    };
  }

  /** Proof of funds (funds_floor): the two largest unspent notes of `kind` and `asset` (a dummy if only one), at least
   *  `floor` in all, bound to the counterparty's `context` (funds.ts fundsContext). `salt` makes the dummy's nullifier fresh. */
  fundsFloor(o: { kind: "Asset" | "Margin"; asset: bigint; floor: bigint; context: bigint; salt: bigint }): Built {
    const k = NOTE_KIND[o.kind];
    const notes = this.notes.filter((x) => !x.spent && x.kind === o.kind && x.asset === o.asset && x.amount > 0n).sort((a, b) => (a.amount > b.amount ? -1 : 1)).slice(0, 2);
    for (const n of notes) if (this.leaves[n.leaf] !== this.commitmentOf(n)) throw new Error("the note is not at its leaf");
    if (notes.reduce((t, n) => t + n.amount, 0n) < o.floor) throw new Error(`your two largest ${o.kind} notes of ${o.asset} hold less than ${o.floor}`);
    const root = rootOf(this.leaves);
    const slot = (n?: OwnedNote) => {
      const blinding = n?.blinding ?? blind(o.salt, 9n);
      const commitment = noteV2(k, o.asset, n?.amount ?? 0n, 0n, this.owner, blinding, n?.label ?? 0n);
      const index = n?.leaf ?? 0;
      return { label: n?.label ?? 0n, amount: n?.amount ?? 0n, blinding, index: BigInt(index), path: n ? pathOf(this.leaves, index) : zeroPath(), spent: nullifier(this.secret, commitment, BigInt(index)) };
    };
    const s = [slot(notes[0]), slot(notes[1])];
    return {
      circuit: "funds_floor",
      commitment: 0n,
      spent: s[0]!.spent,
      change: 0n,
      inputs: {
        secret: this.secret, labels: s.map((x) => x.label), amounts: s.map((x) => x.amount), blindings: s.map((x) => x.blinding),
        indexes: s.map((x) => x.index), paths: s.map((x) => x.path), root, kind: k, asset: o.asset, floor: o.floor,
        spent: s.map((x) => x.spent), context: o.context,
      },
    };
  }

  /** Statement (statement_v2): this account's asset notes of `asset` that are fills of the period (`period`: the fill
   *  commitments of every call settled in it, in order), at most 8, totalled; bound to the accountant's `context`. */
  statement(o: { asset: bigint; period: bigint[]; context: bigint }): Built & { total: bigint; count: number } {
    const K = 8;
    const set = o.period.filter((f) => f !== 0n);
    const at = new Map(set.map((f, i) => [f, i]));
    const mine = this.notes
      .filter((n) => n.kind === "Asset" && n.asset === o.asset && n.amount > 0n && at.has(this.commitmentOf(n)))
      .map((n) => ({ n, index: at.get(this.commitmentOf(n))! }))
      .sort((a, b) => a.index - b.index);
    if (mine.length > K) throw new Error(`${mine.length} fills in this period: a statement covers at most ${K}, split the period`);
    const pad = <T,>(xs: T[], zero: T) => [...xs, ...Array<T>(K - xs.length).fill(zero)];
    const total = mine.reduce((t, m) => t + m.n.amount, 0n);
    return {
      circuit: "statement_v2",
      commitment: 0n,
      spent: 0n,
      change: 0n,
      total,
      count: mine.length,
      inputs: {
        secret: this.secret,
        amounts: pad(mine.map((m) => m.n.amount), 0n),
        blindings: pad(mine.map((m) => m.n.blinding), 0n),
        labels: pad(mine.map((m) => m.n.label), 0n),
        indexes: pad(mine.map((m) => BigInt(m.index)), 0n),
        paths: pad(mine.map((m) => pathOf(set, m.index)), zeroPath()),
        period: rootOf(set), asset: o.asset, total, count: BigInt(mine.length), context: o.context,
      },
    };
  }

  /** This secret's tier key, to register with LumiStaking.setTierKey. */
  tierKey() {
    return tierKey(this.secret);
  }

  /** The epoch's tier perk (tier_claim), as a note owned by this account. */
  tierClaim(o: { epoch: bigint; entries: TierEntry[]; minTier: number; amount: bigint; quoteToken: bigint; quoteUnit: bigint; blinding: bigint }): Built {
    const p = tierPath(o.entries, o.epoch, tierKey(this.secret));
    const spent = perkNullifier(this.secret, o.epoch);
    const perk = noteV2(NOTE_KIND.Asset, o.quoteToken, o.amount * o.quoteUnit, 0n, this.owner, o.blinding, FEE_LABEL);
    return {
      circuit: "tier_claim",
      commitment: perk,
      spent,
      change: 0n,
      inputs: {
        secret: this.secret, tier: BigInt(p.tier), leaf_index: BigInt(p.index), path: p.path, out_blinding: o.blinding, root: p.root,
        epoch: o.epoch, min_tier: BigInt(o.minTier), nullifier: spent, perk, quote_token: o.quoteToken, quote_unit: o.quoteUnit,
        amount: o.amount,
      },
    };
  }
}
