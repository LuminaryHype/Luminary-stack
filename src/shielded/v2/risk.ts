// Liquidation and funding view (V2): what anyone can see about Capped Tickets and margin perps without seeing a single
// position's size. A settled ticket call publishes each new ticket's tag (1 + bucket + long · 2^128: TicketDesk's
// newTags), so the book of liquidation buckets is public as counts per (side, bucket); TicketBook publishes every
// liquidation; TicketDesk publishes each hour's funding (FundingAccrued). Sizes, margins and owners stay in the notes.
// Browser-safe (no server code): the preview and the chain readers both use it.

const TWO_128 = 1n << 128n;
export const MAX_RATE_PPM = 40_000n; // TicketDesk: 4% an hour, HyperCore's funding cap

/** A ticket's public tag (TicketDesk newTags): its side and liquidation bucket, nothing else. */
export function decodeTag(tag: bigint) {
  if (tag === 0n) throw new Error("tag 0 is no ticket");
  const long = tag >= TWO_128;
  return { long, bucket: (long ? tag - TWO_128 : tag) - 1n };
}

export interface Bucket {
  long: boolean;
  bucket: number;
  edge: number; // micro-USD: the price at which the bucket is liquidated (longs at or below, shorts at or above)
  tickets: number; // how many tickets sit in it: public; their sizes are not
  distance: number; // fraction of the reference price to the edge (negative: already crossed)
  liquidated: boolean; // the reference has reached the edge (TicketBook would liquidate it now)
}

/** The public book: tickets per (side, bucket) from settled calls' tags, against a reference price. */
export function liquidationMap(tags: bigint[], step: bigint, refPx: bigint): Bucket[] {
  const counts = new Map<string, { long: boolean; bucket: bigint; n: number }>();
  for (const t of tags) {
    if (t === 0n) continue;
    const d = decodeTag(t);
    const k = `${d.long}:${d.bucket}`;
    const c = counts.get(k) ?? { ...d, n: 0 };
    c.n++;
    counts.set(k, c);
  }
  return [...counts.values()]
    .map(({ long, bucket, n }) => {
      const edge = bucket * step;
      const liquidated = long ? refPx <= edge : refPx >= edge;
      return { long, bucket: Number(bucket), edge: Number(edge), tickets: n, distance: Number(long ? refPx - edge : edge - refPx) / Number(refPx), liquidated };
    })
    .sort((a, b) => a.edge - b.edge || Number(a.long) - Number(b.long));
}

export interface FundingHour {
  time: number; // ms
  ratePpm: number; // millionths an hour; > 0: longs pay shorts
  px: number; // micro-USD, the reference it is priced at
  paidLong: number; // TicketDesk's index: micro-USD a unit (1e6 micro-units) of longs has paid so far
  paidShort: number;
  capped: boolean; // over MAX_RATE_PPM: TicketDesk refuses the accrual, so the hour is skipped
}

/** Hourly funding run through TicketDesk.accrue: the paying side's index grows by |rate| · px / 1e6. */
export function fundingIndexes(hours: { time: number; rate: number; px: number }[]): FundingHour[] {
  let long = 0n;
  let short = 0n;
  return hours.map((h) => {
    const ratePpm = BigInt(Math.round(h.rate * 1e6)); // the keeper submits whole millionths
    const abs = ratePpm < 0n ? -ratePpm : ratePpm;
    const capped = abs > MAX_RATE_PPM;
    if (!capped) {
      const add = (abs * BigInt(Math.round(h.px))) / 1_000_000n;
      if (ratePpm > 0n) long += add;
      else short += add;
    }
    return { time: h.time, ratePpm: Number(ratePpm), px: h.px, paidLong: Number(long), paidShort: Number(short), capped };
  });
}
