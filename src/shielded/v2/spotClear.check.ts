// bun src/shielded/v2/spotClear.check.ts [--nargo]
// Spot calls on H with the remainder through HyperCore. Always: random calls; tokens are conserved (the asset the
// buyers get is what the sellers gave plus HyperCore's fill, and the quote the buyers pay covers the sellers plus what
// HyperCore was paid, the pool keeping only rounding dust), and the light side gets exactly the reference. With --nargo
// the circuit (circuits_v2/spot_clear_h) settles a full 256-order call in 4 shards and smaller ones, and refuses an
// altered output.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { hex, ready } from "../protocol";
import { type SpotCallH, type SpotOrder, clearSpotCallH } from "./spotClear";

await ready();
let seed = 0x5b07n;
const rand = (n: number) => {
  seed ^= (seed << 13n) & 0xffffffffffffffffn;
  seed ^= seed >> 7n;
  seed ^= (seed << 17n) & 0xffffffffffffffffn;
  return Number(seed % BigInt(n));
};
const C: SpotCallH = { asset: 0xc0b7n, unit: 100n, quoteToken: 0x7e8n, quoteUnit: 1n, refPx: 60_000_000_000n, slipBps: 30n };
const order = (i: number): SpotOrder | null => {
  if (rand(10) === 0) return null;
  const buy = rand(2) === 0;
  const qty = BigInt(1_000 + rand(2_000_000));
  const limit = buy ? C.refPx + BigInt(rand(500)) * 1_000_000n : C.refPx - BigInt(rand(500)) * 1_000_000n;
  return { owner: BigInt(100 + i), salt: BigInt(9_000 + i), label: BigInt(500 + i), buy, qty, limit, lock: buy ? (qty * limit) / 1_000_000n + 1n : qty };
};
const desk = (pct: number) => (netBuy: boolean, netAbs: bigint) => ({
  filledAbs: (netAbs * BigInt(pct)) / 100n,
  avgPx: netBuy ? C.refPx + BigInt(rand(170)) * 1_000_000n : C.refPx - BigInt(rand(170)) * 1_000_000n,
});

for (let t = 0; t < 60; t++) {
  const slots = Array.from({ length: 1 + rand(256) }, (_, i) => order(i));
  const r = clearSpotCallH(slots, C, desk([0, 60, 100][t % 3]!));
  const side = (b: boolean) => r.filled.reduce((a, f, i) => (slots[i]?.buy === b ? a + f : a), 0n);
  const [bought, sold] = [side(true), side(false)];
  assert.equal(bought - sold, r.netBuy ? r.filledAbs : -r.filledAbs, "the asset: HyperCore's fill is the only difference");
  const core = (r.filledAbs * r.avgPx) / 1_000_000n;
  if (r.netBuy) {
    const dust = r.paid - r.received - core;
    assert.ok(dust >= 0n && dust <= BigInt(slots.length) + 1n, `buyers cover the sellers and HyperCore (dust ${dust})`);
  } else if (r.netAbs > 0n) {
    assert.ok(r.received - r.paid <= core + 1n, "sellers get no more than the buyers and HyperCore paid");
  }
  if (r.netBuy) assert.equal(r.sellPx, C.refPx, "the light side at the reference");
  else if (r.netAbs > 0n) assert.equal(r.buyPx, C.refPx, "the light side at the reference");
}
console.log("spotClear.check (v2): 60 random calls conserve both tokens; the light side trades at the reference");
if (!process.argv.includes("--nargo")) process.exit(0);

type Value = bigint | boolean | Value[] | { [k: string]: Value };
const toml = (v: Value): string =>
  Array.isArray(v) ? `[${v.map(toml).join(", ")}]` : typeof v === "boolean" ? String(v) : typeof v === "bigint" ? `"${hex(v)}"` : `{ ${Object.entries(v).map(([k, x]) => `${k} = ${toml(x)}`).join(", ")} }`;
const PKG = "C:/luminarylah/circuits_v2/spot_clear_h";
function execute(shards: ReturnType<typeof clearSpotCallH>["shards"]) {
  const names = shards.map((s, k) => {
    writeFileSync(`${PKG}/Prover_s${k}.toml`, Object.entries(s as unknown as Record<string, Value>).map(([key, v]) => `${key} = ${toml(v)}`).join("\n") + "\n");
    return `Prover_s${k}`;
  });
  const script = ["cd /mnt/c/luminarylah/circuits_v2", ...names.map((n, k) => `~/.nargo/bin/nargo execute --package spot_clear_h --prover-name ${n} --silence-warnings >/dev/null 2>&1 || { echo FAIL ${k}; exit 0; }`), "echo OK"].join("\n");
  writeFileSync("C:/luminarylah/circuits_v2/.spot.sh", script + "\n");
  const r = spawnSync("wsl.exe", ["-d", "Ubuntu", "--", "bash", "/mnt/c/luminarylah/circuits_v2/.spot.sh"], { encoding: "utf8" });
  names.forEach((n) => rmSync(`${PKG}/${n}.toml`, { force: true }));
  rmSync("C:/luminarylah/circuits_v2/.spot.sh", { force: true });
  const out = r.stdout.trim();
  if (r.status !== 0 || !/^(OK|FAIL \d+)$/.test(out)) throw new Error(`nargo: ${out}\n${r.stderr}`);
  return out === "OK" ? -1 : Number(out.split(" ")[1]);
}
const full = clearSpotCallH(Array.from({ length: 256 }, (_, i) => order(i) ?? order(i + 1000)), C, desk(60));
assert.equal(full.shards.length, 4);
assert.equal(execute(full.shards), -1, "256 spot orders settle in 4 shards");
for (const [n, pct] of [[1, 100], [90, 0], [150, 100]] as const) assert.equal(execute(clearSpotCallH(Array.from({ length: n }, (_, i) => order(i)), C, desk(pct)).shards), -1);
const tampered = clearSpotCallH(Array.from({ length: 100 }, (_, i) => order(i)), C, desk(100)).shards;
const slot = tampered[1]!.fills.findIndex((f) => f !== 0n);
tampered[1]!.fills[slot] = tampered[1]!.fills[slot]! + 1n;
assert.equal(execute(tampered), 1);
console.log("spotClear.check (v2): 256 orders in 4 shards and 1-, 90- and 150-slot calls settle in the circuit; an altered output is refused");
