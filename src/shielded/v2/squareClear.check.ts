// bun src/shielded/v2/squareClear.check.ts [--nargo]
// Square calls. Always: random calls of 1–256 orders; value is never created (a mint's notes are worth no more than its
// quote, a redemption pays no more than its notes are worth) and the totals add up. With --nargo the circuit
// (circuits_v2/square_clear) executes every shard of a full 256-order call and smaller ones, and refuses altered outputs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { hex, ready } from "../protocol";
import { type SquareCall, type SquareOrder, clearSquareCall } from "./squareClear";

await ready();
let seed = 0x5a5an;
const rand = (n: number) => {
  seed ^= (seed << 13n) & 0xffffffffffffffffn;
  seed ^= seed >> 7n;
  seed ^= (seed << 17n) & 0xffffffffffffffffn;
  return Number(seed % BigInt(n));
};
const CALL: SquareCall = { market: 6n, quoteToken: 0x7e8n, quoteUnit: 1n, value: 60_000_000_000n, feeBps: 10n };
const order = (i: number): SquareOrder | null =>
  rand(10) === 0
    ? null
    : rand(2) === 0
      ? { owner: BigInt(100 + i), salt: BigInt(9000 + i), label: BigInt(500 + i), mint: true, amount: BigInt(25_000_000 + rand(50_000_000_000)), limit: 59_000_000_000n + BigInt(rand(2_000)) * 1_000_000n }
      : { owner: BigInt(100 + i), salt: BigInt(9000 + i), label: BigInt(500 + i), mint: false, amount: BigInt(1_000 + rand(2_000_000)), limit: 59_000_000_000n + BigInt(rand(2_000)) * 1_000_000n };

for (let t = 0; t < 50; t++) {
  const slots = Array.from({ length: 1 + rand(256) }, (_, i) => order(i));
  const r = clearSquareCall(slots, CALL);
  const [minted, redeemed, quoteIn, quoteOut] = r.totals;
  assert.ok((minted! * CALL.value) / 1_000_000n <= quoteIn!, "minted notes are worth no more than the quote paid");
  assert.ok(quoteOut! <= (redeemed! * CALL.value) / 1_000_000n, "redemptions pay no more than the notes are worth");
}
console.log("squareClear.check (v2): 50 random calls create no value");
if (!process.argv.includes("--nargo")) process.exit(0);

type Value = bigint | boolean | Value[] | { [k: string]: Value };
const toml = (v: Value): string =>
  Array.isArray(v) ? `[${v.map(toml).join(", ")}]` : typeof v === "boolean" ? String(v) : typeof v === "bigint" ? `"${hex(v)}"` : `{ ${Object.entries(v).map(([k, x]) => `${k} = ${toml(x)}`).join(", ")} }`;
const PKG = "C:/luminarylah/circuits_v2/square_clear";
function execute(shards: ReturnType<typeof clearSquareCall>["shards"]) {
  const names = shards.map((s, k) => {
    writeFileSync(`${PKG}/Prover_s${k}.toml`, Object.entries(s as unknown as Record<string, Value>).map(([key, v]) => `${key} = ${toml(v)}`).join("\n") + "\n");
    return `Prover_s${k}`;
  });
  const script = ["cd /mnt/c/luminarylah/circuits_v2", ...names.map((n, k) => `~/.nargo/bin/nargo execute --package square_clear --prover-name ${n} --silence-warnings >/dev/null 2>&1 || { echo FAIL ${k}; exit 0; }`), "echo OK"].join("\n");
  writeFileSync("C:/luminarylah/circuits_v2/.sq.sh", script + "\n");
  const r = spawnSync("wsl.exe", ["-d", "Ubuntu", "--", "bash", "/mnt/c/luminarylah/circuits_v2/.sq.sh"], { encoding: "utf8" });
  names.forEach((n) => rmSync(`${PKG}/${n}.toml`, { force: true }));
  rmSync("C:/luminarylah/circuits_v2/.sq.sh", { force: true });
  const out = r.stdout.trim();
  if (r.status !== 0 || !/^(OK|FAIL \d+)$/.test(out)) throw new Error(`nargo: ${out}\n${r.stderr}`);
  return out === "OK" ? -1 : Number(out.split(" ")[1]);
}

const full = clearSquareCall(Array.from({ length: 256 }, (_, i) => order(i) ?? order(i + 1000)), CALL);
assert.equal(full.shards.length, 4);
assert.equal(execute(full.shards), -1, "256 Square orders settle in 4 shards");
for (const n of [1, 90]) assert.equal(execute(clearSquareCall(Array.from({ length: n }, (_, i) => order(i)), CALL).shards), -1);
console.log(`squareClear.check (v2): 256 orders in 4 shards and 1- and 90-slot calls settle (minted ${full.totals[0]}, redeemed ${full.totals[1]})`);
const tampered = clearSquareCall(Array.from({ length: 100 }, (_, i) => order(i)), CALL).shards;
const slot = tampered[1]!.fills.findIndex((f) => f !== 0n);
tampered[1]!.fills[slot] = tampered[1]!.fills[slot]! + 1n;
assert.equal(execute(tampered), 1, "an altered output fails its shard");
console.log("squareClear.check (v2): an altered output is refused");
