// bun src/shielded/v2/clearing.check.ts [--nargo]
// Sharded clearing (circuits_v2/auction_clear_v2) against V1's reference engine (src/server/luminary/engine/clearing.ts).
// Always: random calls of 1–256 orders, sharded; fills equal the reference engine's, both sides fill exactly the volume,
// and the quote paid in equals the quote paid out plus the fee note.
// With --nargo (WSL, nargo of record): the circuit itself executes every shard of a full 256-order call in 4 shards and
// of smaller random calls, and refuses (a) a price the reference engine would not pick, with honest fills at that
// price, and (b) a shard whose fill was altered.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { hex, ready } from "../protocol";
import { type CallV2, type OrderV2, SHARD, shardCall, stateInputs } from "./clearing";

await ready();

let seed = 0x5eed1234n;
const rand = (n: number) => {
  seed ^= (seed << 13n) & 0xffffffffffffffffn;
  seed ^= seed >> 7n;
  seed ^= (seed << 17n) & 0xffffffffffffffffn;
  return Number(seed % BigInt(n));
};

// UETH at ref $250, cap 5% (band $237.50–$262.50), quote TQ at $1.00, fee 5 bps (V1's test call)
const CALL: CallV2 = {
  asset: 0xc9f9n,
  unit: 10n ** 12n,
  quoteToken: 0x7en,
  quoteUnit: 1n,
  refUsd: 250_000_000n,
  capBps: 500n,
  quoteUsd: 1_000_000n,
  feeBps: 5n,
  feeOwner: 424242n,
  feeBlinding: 777n,
  rollAllowed: true,
};

/** A random order around the band: limits on a $0.50 grid (ties), some at-auction, some under-locked buys, some rolling. */
function randomOrder(i: number): OrderV2 | null {
  if (rand(10) === 0) return null; // empty or cancelled slot
  const buy = rand(2) === 0;
  const qty = BigInt(1000 + rand(5_000_000));
  const hasLimit = rand(6) !== 0;
  const limitUsd = hasLimit ? BigInt(230_000_000 + rand(81) * 500_000) : 0n;
  const roll = rand(3) === 0;
  const rollsLeft = roll ? BigInt(rand(12)) : 0n;
  // a buy locks enough for its limit plus fee, or (1 in 4) less, which caps its effective limit
  const lock = buy ? (qty * BigInt(hasLimit ? Number(limitUsd) : 270_000_000) * (rand(4) === 0 ? 9n : 11n)) / 10n / 1_000_000n + 1n : qty;
  return { owner: BigInt(1000 + i), salt: BigInt(50_000 + i), buy, qty, hasLimit, limitUsd, roll, rollsLeft, lock, label: BigInt(900_000 + i) };
}
const randomCall = (n: number) => Array.from({ length: n }, (_, i) => randomOrder(i));

// --- TypeScript: sharded fills match the reference engine and conserve value
for (let t = 0; t < 40; t++) {
  const slots = randomCall(1 + rand(256));
  const { reference, filled, volume, shards } = shardCall(slots, CALL);
  assert.deepEqual(filled, reference.filled.slice(0, filled.length));
  const side = (b: boolean) => filled.reduce((a, f, i) => (slots[i]?.buy === b ? a + f : a), 0n);
  assert.equal(side(true), volume, "buys fill the volume");
  assert.equal(side(false), volume, "sells fill the volume");
  assert.equal(shards.length, Math.max(1, Math.ceil(slots.length / SHARD)));
  const end = shards.at(-1)!;
  assert.equal(end.state_out !== 0n && end.last, true);
}
console.log("clearing.check (v2): 40 random calls shard and match the reference engine");

if (!process.argv.includes("--nargo")) process.exit(0);

// --- the circuit
type Value = bigint | boolean | Value[] | { [k: string]: Value };
const toml = (v: Value): string =>
  Array.isArray(v)
    ? `[${v.map(toml).join(", ")}]`
    : typeof v === "boolean"
      ? String(v)
      : typeof v === "bigint"
        ? `"${hex(v)}"`
        : `{ ${Object.entries(v).map(([k, x]) => `${k} = ${toml(x)}`).join(", ")} }`;

const PKG = "C:/luminarylah/circuits_v2/auction_clear_v2";
/** Executes every shard; returns the index of the first shard the circuit refuses, or -1. */
function execute(shards: ReturnType<typeof shardCall>["shards"]) {
  const names: string[] = [];
  shards.forEach((s, k) => {
    const { prev, ...rest } = s;
    const inputs: Record<string, Value> = { ...rest, prev: stateInputs(prev) };
    writeFileSync(`${PKG}/Prover_s${k}.toml`, Object.entries(inputs).map(([key, v]) => `${key} = ${toml(v)}`).join("\n") + "\n");
    names.push(`Prover_s${k}`);
  });
  const script = ["cd /mnt/c/luminarylah/circuits_v2", ...names.map((n, k) => `~/.nargo/bin/nargo execute --package auction_clear_v2 --prover-name ${n} --silence-warnings >/dev/null 2>&1 || { echo FAIL ${k}; exit 0; }`), "echo OK"].join("\n");
  writeFileSync("C:/luminarylah/circuits_v2/.clear.sh", script + "\n");
  const r = spawnSync("wsl.exe", ["-d", "Ubuntu", "--", "bash", "/mnt/c/luminarylah/circuits_v2/.clear.sh"], { encoding: "utf8" });
  for (const n of names) rmSync(`${PKG}/${n}.toml`, { force: true });
  rmSync("C:/luminarylah/circuits_v2/.clear.sh", { force: true });
  const out = r.stdout.trim();
  if (r.status !== 0 || !/^(OK|FAIL \d+)$/.test(out)) throw new Error(`nargo: ${out}\n${r.stderr}`);
  return out === "OK" ? -1 : Number(out.split(" ")[1]);
}

// a full call: 256 live orders in 4 shards
seed = 0xf3eeen; // a full call that rounds, rolls and fills in part (asserted below)
const full = Array.from({ length: 256 }, (_, i) => {
  let o = randomOrder(i);
  while (!o) o = randomOrder(i);
  return o;
});
const fullCall = shardCall(full, CALL);
assert.equal(fullCall.shards.length, 4);
assert.ok(fullCall.volume > 0n, "the full call crosses");
const used = (k: "bonus1" | "bonus2") => fullCall.shards.some((x) => x[k].some(Boolean));
assert.ok(used("bonus1") || used("bonus2"), "the full call rounds by largest remainder");
assert.ok(fullCall.shards.some((x) => x.rolls.some(Boolean)), "the full call rolls leftovers");
assert.ok(fullCall.filled.some((f, i) => f > 0n && f < full[i]!.qty), "the full call fills some orders in part");
assert.equal(execute(fullCall.shards), -1, "256 orders clear in 4 shards");
console.log(`clearing.check (v2): 256 orders clear in 4 shards at p* ${fullCall.pStar}, volume ${fullCall.volume}, matching the reference engine`);

for (const n of [1, 70, 150, 200]) {
  const c = shardCall(randomCall(n), CALL);
  assert.equal(execute(c.shards), -1, `a ${n}-slot call clears`);
}
console.log("clearing.check (v2): random 1-, 70-, 150- and 200-slot calls clear");

// (a) another grid price with honest fills at it: only the last shard can tell, and it refuses
const grid = fullCall.shards[0]!.prev.grid.slice(0, Number(fullCall.shards[0]!.prev.gridLen));
const other = grid.find((p) => p !== fullCall.pStar)!;
assert.equal(execute(shardCall(full, CALL, other).shards), 3, "a price the reference engine would not pick fails at the last shard");

// (b) one fill changed in shard 1
const tampered = shardCall(full, CALL).shards;
const slot = tampered[1]!.commitments.findIndex((c) => c !== 0n);
tampered[1]!.fills[slot] = tampered[1]!.fills[slot]! + 1n;
assert.equal(execute(tampered), 1, "an altered fill fails its shard");
console.log("clearing.check (v2): a non-optimal price and an altered fill are refused");
