// Layered Swap (v2.md section 6): a client-chosen route of up to three hops between the Elysium pool (E) and the
// HyperEVM pool (H): [a spot call on E] → [the lane E→H] → [a spot leg on H through HyperCore], or the reverse. Each hop
// spends a note and creates a fresh one under a new owner key; the final amount is cut into standard sizes released over
// several calls; the route is recorded, sealed to the user's viewing key, so they can disclose it. The app shows each
// hop's set size (distinct notes through it in the last 24 h) and warns below a minimum.
// Honest description: the route leaves an observer fewer links to make. It does not make value untraceable.
// Hop keys derive from the spending secret, never from the viewing key: an auditor given the viewing key (Disclosure)
// can read the route but must not be able to spend.
import { H } from "../protocol";
import { open, seal } from "../crypto";
import { ownerPub } from "../protocol";

const TAG_ROUTE = 18n;
export const MICRO = 1_000_000n;
/** Standard output sizes, quote micro-units (USDC equivalents): 10,000, 1,000, 100. */
export const STANDARD_SIZES = [10_000n * MICRO, 1_000n * MICRO, 100n * MICRO];
export const MIN_SET = 10; // distinct notes in 24 h below which a hop is flagged
export const DAY = 24 * 3600;

export type Pool = "E" | "H";
export type Hop =
  | { kind: "spot"; pool: Pool; from: string; to: string } // a sealed spot call in that pool
  | { kind: "lane"; from: Pool; to: Pool } // LaneDesk
  | { kind: "core"; pool: "H"; from: string; to: string }; // a spot leg through HyperCore (H's spot remainder routing)

export interface Leg {
  pool: Pool;
  asset: string;
}

/**
 * The hops from `from` to `to`. The lane carries only `laneAssets` (what both pools hold, USDC): on the starting side a
 * spot call first turns the asset into one, the lane crosses, and on the far side a spot leg (a call on E, HyperCore on
 * H) turns it into the destination asset. Within one pool, one swap.
 */
export function planRoute(from: Leg, to: Leg, spotPairs: Record<Pool, string[]>, laneAssets: string[] = ["USDC"]): Hop[] {
  const has = (pool: Pool, a: string, b: string) => spotPairs[pool].includes(`${a}/${b}`) || spotPairs[pool].includes(`${b}/${a}`);
  const swap = (pool: Pool, a: string, b: string): Hop => {
    if (pool === "H") return { kind: "core", pool: "H", from: a, to: b };
    if (!has("E", a, b)) throw new Error(`planRoute: no ${a}/${b} call on E`);
    return { kind: "spot", pool: "E", from: a, to: b };
  };
  if (from.pool === to.pool) return from.asset === to.asset ? [] : [swap(from.pool, from.asset, to.asset)];
  const hops: Hop[] = [];
  let asset = from.asset;
  if (!laneAssets.includes(asset)) {
    const via = laneAssets.find((l) => from.pool === "H" || has(from.pool, asset, l));
    if (!via) throw new Error(`planRoute: ${asset} cannot reach a lane asset on ${from.pool}`);
    hops.push(swap(from.pool, asset, via));
    asset = via;
  }
  hops.push({ kind: "lane", from: from.pool, to: to.pool });
  if (asset !== to.asset) hops.push(swap(to.pool, asset, to.asset));
  return hops;
}

/** The owner secret of hop `hop`'s output in route `routeId`: fresh per hop, from the spending secret only. */
export const hopSecret = (secret: bigint, routeId: bigint, hop: number) => H(TAG_ROUTE, secret, routeId, BigInt(hop));
export const hopOwner = (secret: bigint, routeId: bigint, hop: number) => ownerPub(hopSecret(secret, routeId, hop));

/** `amount` cut greedily into standard sizes (at most `maxPieces` of them) plus one remainder, largest first. */
export function splitStandard(amount: bigint, maxPieces = 12): bigint[] {
  const pieces: bigint[] = [];
  let left = amount;
  for (const size of STANDARD_SIZES) {
    while (left >= size && pieces.length < maxPieces) {
      pieces.push(size);
      left -= size;
    }
  }
  if (left > 0n) pieces.push(left);
  return pieces;
}

/** Pieces released over `k` consecutive calls, spread so no call carries more than one piece more than another. */
export function schedule(pieces: bigint[], k: number): bigint[][] {
  if (k < 1) throw new Error("schedule: at least one call");
  const calls: bigint[][] = Array.from({ length: Math.min(k, Math.max(1, pieces.length)) }, () => []);
  pieces.forEach((p, i) => calls[i % calls.length]!.push(p));
  return calls;
}

export interface RouteRecord {
  routeId: string;
  createdAt: number;
  hops: Hop[];
  amount: string;
  pieces: string[][];
}

/** The route, sealed to the account's viewing key: only it (or an auditor it is shared with) reads it. */
export const sealRoute = (viewPub: string, r: RouteRecord) => seal(viewPub, JSON.stringify(r));
export async function openRoute(viewPriv: string, sealed: string): Promise<RouteRecord | null> {
  const text = await open(viewPriv, sealed);
  return text ? (JSON.parse(text) as RouteRecord) : null;
}

/** One public trace of a note passing through a hop: which hop, when, and an id that tells distinct notes apart. */
export interface Trace {
  hop: string; // e.g. "spot:E:UETH/USDC", "lane:E>H", "core:H:HYPE/USDC"
  at: number; // unix seconds
  id: string; // an order commitment, a lane id, a nullifier
}

export const hopKey = (h: Hop) => (h.kind === "lane" ? `lane:${h.from}>${h.to}` : `${h.kind}:${h.pool}:${[h.from, h.to].sort().join("/")}`);

/**
 * Each hop's set size (distinct notes through it in the last 24 h) and whether it is below the minimum. Fails closed:
 * the traces must be the client's own reading of the pools' chain logs (eth_getLogs over a public RPC, as /stats does)
 * covering the whole 24 hours; when `source.complete` is not true (a server's summary, a partial or failed read), every
 * hop warns, so a wrong or missing feed can never hide a thin hop.
 */
export function setSizes(hops: Hop[], traces: Trace[], now: number, source: { fromChainLogs: boolean; complete: boolean }, min = MIN_SET) {
  const trusted = source.fromChainLogs && source.complete;
  return hops.map((h) => {
    const key = hopKey(h);
    const size = new Set(traces.filter((t) => t.hop === key && t.at > now - DAY && t.at <= now).map((t) => t.id)).size;
    return { hop: key, size, warn: !trusted || size < min };
  });
}

/** The warning the app shows, or null when every hop is above the minimum. Never "untraceable". */
export function setSizeWarning(sizes: { hop: string; size: number; warn: boolean }[], min = MIN_SET): string | null {
  const thin = sizes.filter((s) => s.warn);
  if (!thin.length) return null;
  return `Few notes passed through ${thin.map((s) => `${s.hop} (${s.size})`).join(", ")} in the last 24 hours (fewer than ${min}). This route adds little: an observer has few other notes to confuse yours with.`;
}
