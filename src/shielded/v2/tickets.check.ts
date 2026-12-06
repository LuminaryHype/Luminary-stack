// bun src/shielded/v2/tickets.check.ts [--print]: the TypeScript ticket math equals circuits_v2/notes/src/tickets.nr.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { hex, ready } from "../protocol";
import { fundingHistory, liqBucket, liqDistance, liqLevel, pnlAt, ticketAux, ticketValue, withinLeverage } from "./tickets";

await ready();
const E = 60_000_000_000n;
const Q = 500_000n;
const M = 3_000_000_000n;
const STEP = 300_000_000n;

const src = readFileSync(new URL("../../../circuits_v2/notes/src/tickets.nr", import.meta.url), "utf8");
const fixture = (name: string) => src.match(new RegExp(`${name}: Field = (0x[0-9a-f]+|0);`))![1]!;
const aux = ticketAux(true, Q, E, [7n, 9n], 180n, 2n);
if (process.argv.includes("--print")) console.log("aux", hex(aux));
assert.equal(hex(aux), fixture("AUX_FIXTURE"), "update AUX_FIXTURE with the --print value");

// the same cases as the Noir tests
assert.equal(ticketValue(true, Q, E, M, [0n, 0n], 62_000_000_000n, [0n, 0n]), M + 1_000_000_000n);
assert.equal(ticketValue(true, Q, E, M, [0n, 0n], 40_000_000_000n, [0n, 0n]), 0n);
assert.equal(ticketValue(false, Q, E, M, [0n, 0n], 58_000_000_000n, [0n, 0n]), M + 1_000_000_000n);
assert.equal(ticketValue(true, Q, E, M, [100n, 200n], E, [10_000_100n, 4_000_200n]), M - 3_000_000n);
assert.equal(ticketValue(true, 3n, E, 100n, [0n, 0n], E - 1_000_001n, [0n, 0n]), 96n);
assert.equal(liqBucket(true, Q, E, M, STEP), 180n);
assert.equal(liqBucket(true, Q, E, M - 50_000_000n, STEP), 181n);
assert.equal(liqBucket(false, Q, E, M, STEP), 220n);
assert.equal(liqBucket(true, Q, E, 30_000_000_000n, STEP), 0n);
assert.ok(withinLeverage(Q, E, M, 100n) && !withinLeverage(Q, E, M - 1n, 100n));
assert.equal(liqLevel(true, Q, E, M, 100n), 54_545_454_546n); // perps: 1% maintenance, as the Noir test
assert.equal(liqBucket(true, Q, E, M, STEP, 100n), 182n);
assert.equal(liqLevel(false, Q, E, M, 100n), 65_346_534_653n);
assert.equal(liqBucket(false, Q, E, M, STEP, 100n), 217n);

// at its bucket edge a ticket has at most one grid step of value left, and one step inside it is still alive
for (const [long, margin] of [[true, M], [false, M], [true, 2_222_222_222n], [false, 1_111_111_111n]] as const) {
  const b = liqBucket(long, Q, E, margin, STEP);
  const edge = b * STEP;
  const inside = long ? edge + STEP : edge - STEP;
  assert.ok(ticketValue(long, Q, E, margin, [0n, 0n], edge, [0n, 0n]) <= Q * STEP / 1_000_000n, "at most one step of value left at the edge");
  assert.ok(ticketValue(long, Q, E, margin, [0n, 0n], inside, [0n, 0n]) > 0n, "alive one step inside");
}
// live P&L at the mark: gains and losses, funding counted, a loss capped at the margin
const pos = (long: boolean) => ({ long, qty: Q, entryPx: E, margin: M, paid0: [100n, 200n] as [bigint, bigint] });
assert.equal(pnlAt(pos(true), 62_000_000_000n, [100n, 200n]), 1_000_000_000n, "long, up $2,000 on 0.5: +$1,000");
assert.equal(pnlAt(pos(false), 62_000_000_000n, [100n, 200n]), -1_000_000_000n, "short, same move: -$1,000");
assert.equal(pnlAt(pos(true), E, [10_000_100n, 4_000_200n]), -3_000_000n, "flat price: funding paid $5, received $2");
assert.equal(pnlAt(pos(true), 1_000_000n, [100n, 200n]), -M, "a loss never exceeds the margin");
assert.equal(liqDistance(true, 54_000_000_000n, 60_000), 0.1, "long: 10% above its level");
assert.equal(liqDistance(false, 66_000_000_000n, 60_000), 0.1, "short: 10% below its level");
assert.ok(liqDistance(true, 61_000_000_000n, 60_000)! < 0, "past the level");
assert.equal(liqDistance(true, 0n, 60_000), null, "a fully covered long: never");
// funding history: each accrual since the position opened, paid or received at its size; the total matches its value
{
  const ev = (block: number, ratePpm: bigint, px: bigint, paid: [bigint, bigint]) => ({ market: 7, ratePpm, px, paid, block });
  const events = [
    ev(1, 100n, 60_000_000_000n, [6_000_000n, 0n]), // before it opened: longs' index at its paid0
    ev(2, 100n, 60_000_000_000n, [12_000_000n, 0n]), // 0.01% of $60,000: longs pay $6 a unit
    ev(3, -50n, 62_000_000_000n, [12_000_000n, 3_100_000n]), // shorts pay $3.10 a unit
    ev(4, 0n, 62_000_000_000n, [12_000_000n, 3_100_000n]),
    ev(5, 100n, 60_000_000_000n, [18_000_000n, 3_100_000n]),
  ];
  const long = { market: 7, long: true, qty: 500_000n, entryPx: E, margin: M, paid0: [6_000_000n, 0n] as [bigint, bigint] };
  const h = fundingHistory(long, events);
  assert.deepEqual(h.rows.map((r) => [r.block, r.amount]), [[5, -3_000_000n], [3, 1_550_000n], [2, -3_000_000n]], "newest first; the zero-rate hour skipped");
  assert.equal(h.total, -4_450_000n);
  assert.equal(h.total, pnlAt(long, E, [18_000_000n, 3_100_000n]), "the same as its value at entry price");
  const short = fundingHistory({ ...long, long: false, paid0: [12_000_000n, 0n] }, events);
  assert.deepEqual(short.rows.map((r) => r.amount), [3_000_000n, -1_550_000n], "a short opened after hour 2: received, then paid");
  assert.equal(fundingHistory({ ...long, market: 8 }, events).rows.length, 0, "another market's funding");
}
console.log("tickets.check (v2): ok");
