// bun src/shielded/v2/replay.check.ts: the call replay against the real settled test calls (70 orders in 2 shards, 256 in
// 4). The replayed commitments are the call's, the replayed p* and volume are the settlement's, every replayed fill and
// refund note is the one the shard proofs state, both sides fill exactly the volume, and the book at p* is the price's.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ready } from "../protocol";
import { fixtureOrders, replayOf } from "./replay";

await ready();
for (const [name, count] of [["call", 70], ["call256", 256]] as const) {
  const fx = JSON.parse(readFileSync(`contracts/test/v2/fixtures/${name}.json`, "utf8"));
  const r = replayOf(fixtureOrders(count));
  assert.deepEqual(r.commitments, fx.commitments, `${name}: the sealed slots are the call's`);
  assert.equal(r.pStar, fx.pStar, `${name}: p*`);
  assert.equal(r.volume, fx.crossedQty, `${name}: volume`);
  fx.shards.forEach((s: { fills: string[]; residuals: string[] }, k: number) => {
    assert.deepEqual(r.fills[k], s.fills, `${name}: shard ${k} fills, word for word`);
    assert.deepEqual(r.residuals[k], s.residuals, `${name}: shard ${k} refunds, word for word`);
  });
  const side = (buy: boolean) => r.orders.filter((o) => o.buy === buy).reduce((t, o) => t + o.filled, 0);
  assert.equal(side(true), r.volume, `${name}: buyers get the volume`);
  assert.equal(side(false), r.volume, `${name}: sellers give the volume`);
  const at = r.levels.find((l) => l.price === r.pStar)!;
  assert.equal(Math.min(at.demand, at.supply), r.volume, `${name}: the book at p* crosses the volume`);
  assert.ok(r.levels.every((l) => Math.min(l.demand, l.supply) <= r.volume), `${name}: no price crosses more`);
  assert.ok(r.orders.every((o) => (o.tier === "out" ? o.filled === 0 : true)), `${name}: an order beyond p* gets nothing`);
  console.log(`  ${name}: ${count} orders, p* $${r.pStar / 1e6}, ${r.volume / 1e6} UETH, ${r.orders.filter((o) => o.filled > 0).length} filled, ${r.levels.length} candidate prices`);
}
console.log("replay.check (v2): ok");
process.exit(0);
