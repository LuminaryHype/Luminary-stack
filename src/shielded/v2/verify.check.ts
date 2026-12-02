// bun src/shielded/v2/verify.check.ts: V2 "Verify it yourself" against the real shard proofs in
// contracts/test/v2/fixtures. For every settled call (a 70-order spot call in 2 shards, a 256-order one in 4, a Square
// call, a ticket call, an outcome call): each shard's inputs, rebuilt from the call's settle data and its pinned values,
// equal the proof's own public inputs word for word; every shard proof verifies; and a changed output fails.
// The pinned values (a header the desk reads from storage) are taken from the proof here, as the chain would give them.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { keyInCode } from "../verify-clearing";
import { LAYOUTS, type SettleCircuit, type Shard, type Word, outcomeCall, poolCall, squareCall, ticketCall, verifyShard } from "./verify";

const FX = "contracts/test/v2/fixtures/";
const json = (f: string) => JSON.parse(readFileSync(FX + f + ".json", "utf8"));
const proofOf = (dir: string) => new Uint8Array(readFileSync(`${FX}${dir}/proof`));
const inputsOf = (dir: string) => {
  const raw = readFileSync(`${FX}${dir}/public_inputs`);
  return Array.from({ length: raw.length / 32 }, (_, i) => "0x" + raw.subarray(i * 32, i * 32 + 32).toString("hex"));
};
const vkOf = (c: string) => new Uint8Array(readFileSync(`circuits_v2/target/${c}/vk`));
/** The words the desk reads from storage, as the chain gives them (here: from the first shard's proof). */
const header = (c: SettleCircuit, dir: string) => inputsOf(dir).slice(0, LAYOUTS[c].header);
const at = (dir: string, i: number) => inputsOf(dir)[i]!;

async function check(name: string, circuit: SettleCircuit, dirs: string[], rebuilt: string[][]) {
  assert.equal(rebuilt.length, dirs.length);
  for (const [k, dir] of dirs.entries()) {
    assert.deepEqual(rebuilt[k], inputsOf(dir), `${name}: shard ${k} inputs rebuilt word for word`);
    assert.ok(await verifyShard(vkOf(circuit), proofOf(dir), rebuilt[k]!), `${name}: shard ${k} verifies`);
  }
  const bad = [...rebuilt[0]!];
  const fill = LAYOUTS[circuit].header + 64; // the first fill
  bad[fill] = "0x" + (BigInt(bad[fill]!) ^ 1n).toString(16).padStart(64, "0");
  assert.equal(await verifyShard(vkOf(circuit), proofOf(dirs[0]!), bad), false, `${name}: a changed fill fails`);
  console.log(`  ${name}: ${dirs.length} shard(s) rebuilt and verified (${circuit})`);
}

// spot calls on PoolV2 (auction_clear_v2): 70 orders in 2 shards, and 256 in 4
for (const [f, n] of [["call", 2], ["call256", 4]] as const) {
  const fx = json(f);
  const dirs = Array.from({ length: n }, (_, k) => `${f}_s${k}`);
  const shards: Shard[] = fx.shards.map((s: { fills: string[]; residuals: string[]; rolls: boolean[]; stateOut: string }) => ({ fills: s.fills, residuals: s.residuals, extra: [s.rolls], stateOut: s.stateOut }));
  const t = LAYOUTS.auction_clear_v2.header + 4 * 64;
  const rebuilt = poolCall(header("auction_clear_v2", dirs[0]!), fx.commitments, shards, { feeOwner: at(dirs[0]!, t), feeNote: fx.feeNote, roll: BigInt(at(dirs[0]!, t + 2)) === 1n, excluded: 0n });
  await check(`${f} (${fx.commitments.length} orders)`, "auction_clear_v2", dirs, rebuilt);
}

// Square
{
  const fx = json("square");
  const dirs = ["square_s0", "square_s1"];
  const shards: Shard[] = fx.shards.map((s: { fills: string[]; refunds: string[]; stateOut: string }) => ({ fills: s.fills, residuals: s.refunds, stateOut: s.stateOut }));
  await check("square", "square_clear", dirs, squareCall(header("square_clear", dirs[0]!), fx.commitments, shards, fx.totals as Word[]));
}

// outcome markets
{
  const fx = json("outcome");
  const dirs = ["outcome_s0", "outcome_s1"];
  const shards: Shard[] = fx.shards.map((s: { fills: string[]; residuals: string[]; stateOut: string }) => ({ fills: s.fills, residuals: s.residuals, stateOut: s.stateOut }));
  const t = LAYOUTS.outcome_cross.header + 3 * 64;
  await check("outcome", "outcome_cross", dirs, outcomeCall(header("outcome_cross", dirs[0]!), fx.commitments, shards, { feeOwner: at(dirs[0]!, t), feeNote: fx.feeNote, totals: fx.totals as Word[] }));
}

// Capped Tickets: the dead-close flags come from the ticket book's state (here: from the proof, as the chain gives them)
{
  const fx = json("ticket");
  const dirs = ["ticket_s0", "ticket_s1"];
  const dead = (dir: string) => inputsOf(dir).slice(13 + 5 * 64, 13 + 6 * 64);
  const shards: Shard[] = fx.shards.map((s: { fills: string[]; residuals: string[]; newTags: string[]; newGens: Word[]; stateOut: string }, k: number) => ({
    fills: s.fills,
    residuals: s.residuals,
    extra: [s.newTags, s.newGens, dead(dirs[k]!)],
    stateOut: s.stateOut,
  }));
  const list = fx.orders.map((o: { commitment: string }) => o.commitment);
  await check("tickets", "ticket_clear_v2", dirs, ticketCall(header("ticket_clear_v2", dirs[0]!), list, shards, [fx.payouts, fx.released]));
}
// the keys are the deployed verifiers': every word a constant the compiled verifier pushes, in order (and not another's)
const verifierCode = (name: string) => JSON.parse(readFileSync(`contracts/out/${name}Verifier.sol/HonkVerifier.json`, "utf8")).deployedBytecode.object.replace(/__\$[0-9a-f]{34}\$__/g, "0".repeat(40)) as string;
const VERIFIERS: [SettleCircuit, string][] = [["auction_clear_v2", "AuctionClearV2"], ["square_clear", "SquareClear"], ["outcome_cross", "OutcomeCross"], ["ticket_clear_v2", "TicketClearV2"], ["spot_clear_h", "SpotClearH"]];
for (const [c, name] of VERIFIERS) assert.ok(keyInCode(vkOf(c), verifierCode(name)), `${c}: its key is in ${name}Verifier`);
assert.equal(keyInCode(vkOf("square_clear"), verifierCode("OutcomeCross")), false, "a key is not in another circuit's verifier");
console.log("  keys: all five settling circuits' keys are in their compiled verifiers, and not in another's");
console.log("verify.check (v2): ok");
process.exit(0);
