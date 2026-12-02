// bun src/shielded/v2/ticketClear.check.ts [--nargo]
// Capped Ticket calls. Always: random calls of 1–256 orders (opens and closes, both sides, some ineligible, some dead)
// against CoreDesk fills of every fraction; both sides fill their targets, the light side in full, and value is never
// created by rounding. With --nargo the circuit (circuits_v2/ticket_clear_v2) executes every shard of a full 256-order
// call and of smaller calls, and refuses an altered payout and a misreported net.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { hex, ready } from "../protocol";
import { type TicketCall, type TicketOrder, clearTicketCall, eligibility } from "./ticketClear";
import { liqBucket } from "./tickets";

await ready();

let seed = 0x7ec4e7n;
const rand = (n: number) => {
  seed ^= (seed << 13n) & 0xffffffffffffffffn;
  seed ^= seed >> 7n;
  seed ^= (seed << 17n) & 0xffffffffffffffffn;
  return Number(seed % BigInt(n));
};

const TICKETS: TicketCall = { market: 3n, quoteToken: 0x7e8n, quoteUnit: 1n, refPx: 60_000_000_000n, step: 300_000_000n, maxLevX10: 100n, mmBps: 0n, paid: [7_000n, 9_000n] };
const PERPS: TicketCall = { ...TICKETS, market: 4n, mmBps: 100n }; // 1% maintenance
let CALL = TICKETS;

function randomOrder(i: number): TicketOrder | null {
  if (rand(12) === 0) return null;
  const long = rand(2) === 0;
  const qty = BigInt(1000 + rand(2_000_000));
  const lev = BigInt(10 + rand(110)); // 1x to 12x: some above the 10x cap
  const margin = (qty * CALL.refPx) / 1_000_000n / lev * 10n + 1n;
  const base = { owner: BigInt(5000 + i), salt: BigInt(70_000 + i), label: BigInt(800_000 + i), long, qty, margin };
  if (rand(3) === 0) {
    // a close of a ticket opened earlier around the reference
    const entryPx = CALL.refPx - 2_000_000_000n + BigInt(rand(4_000)) * 1_000_000n;
    return { ...base, close: true, limitUsd: 0n, entryPx, paid0: [BigInt(rand(7_000)), BigInt(rand(9_000))], bucket: liqBucket(long, qty, entryPx, margin, CALL.step), gen: BigInt(rand(3)) };
  }
  const limitUsd = CALL.refPx - 600_000_000n + BigInt(rand(1_200)) * 1_000_000n; // some do not meet the reference
  return { ...base, close: false, limitUsd, entryPx: 0n, paid0: [0n, 0n], bucket: 0n, gen: 0n };
}

/** CoreDesk filling `pct` percent of the net, at a price 0–10 bps worse than the reference. */
const desk = (pct: number) => (netBuy: boolean, netAbs: bigint) => {
  const bps = BigInt(rand(11));
  return { filledAbs: (netAbs * BigInt(pct)) / 100n, avgPx: netBuy ? (CALL.refPx * (10_000n + bps)) / 10_000n : (CALL.refPx * (10_000n - bps)) / 10_000n };
};

function call(n: number, pct: number) {
  const slots = Array.from({ length: n }, (_, i) => randomOrder(i));
  const dead = slots.map((o) => !!o?.close && rand(5) === 0);
  return { slots, dead, r: clearTicketCall(slots, CALL, desk(pct), dead) };
}

for (let t = 0; t < 60; t++) {
  CALL = t % 2 ? PERPS : TICKETS;
  const { slots, dead, r } = call(1 + rand(256), [0, 37, 100][t % 3]!);
  const { buy, size } = eligibility(slots, CALL, dead);
  const filled = (side: boolean) => r.filled.reduce((a, f, i) => (buy[i] === side ? a + f : a), 0n);
  const crossed = r.b < r.s ? r.b : r.s;
  assert.equal(filled(r.b >= r.s), r.b === r.s ? r.b : crossed + r.filledAbs, "the heavy side fills the cross plus CoreDesk's fill");
  assert.equal(filled(r.b < r.s), r.b === r.s ? r.s : crossed, "the light side fills in full");
  r.filled.forEach((f, i) => assert.ok(f <= (size[i] ?? 0n), "no order fills beyond its size")); // padded slots: size 0
  assert.ok(r.p >= (CALL.refPx * 9_990n) / 10_000n && r.p <= (CALL.refPx * 10_010n) / 10_000n, "the blended price stays within the desk's slippage");
}
console.log("ticketClear.check (v2): 60 random ticket and perp calls fill both sides exactly at one blended price");
CALL = TICKETS;

if (!process.argv.includes("--nargo")) process.exit(0);

type Value = bigint | boolean | Value[] | { [k: string]: Value };
const toml = (v: Value): string =>
  Array.isArray(v)
    ? `[${v.map(toml).join(", ")}]`
    : typeof v === "boolean"
      ? String(v)
      : typeof v === "bigint"
        ? `"${hex(v)}"`
        : `{ ${Object.entries(v).map(([k, x]) => `${k} = ${toml(x)}`).join(", ")} }`;

const PKG = "C:/luminarylah/circuits_v2/ticket_clear_v2";
function execute(shards: ReturnType<typeof clearTicketCall>["shards"]) {
  const names = shards.map((s, k) => {
    writeFileSync(`${PKG}/Prover_s${k}.toml`, Object.entries(s as unknown as Record<string, Value>).map(([key, v]) => `${key} = ${toml(v)}`).join("\n") + "\n");
    return `Prover_s${k}`;
  });
  const script = ["cd /mnt/c/luminarylah/circuits_v2", ...names.map((n, k) => `~/.nargo/bin/nargo execute --package ticket_clear_v2 --prover-name ${n} --silence-warnings >/dev/null 2>&1 || { echo FAIL ${k}; exit 0; }`), "echo OK"].join("\n");
  writeFileSync("C:/luminarylah/circuits_v2/.tclear.sh", script + "\n");
  const r = spawnSync("wsl.exe", ["-d", "Ubuntu", "--", "bash", "/mnt/c/luminarylah/circuits_v2/.tclear.sh"], { encoding: "utf8" });
  names.forEach((n) => rmSync(`${PKG}/${n}.toml`, { force: true }));
  rmSync("C:/luminarylah/circuits_v2/.tclear.sh", { force: true });
  const out = r.stdout.trim();
  if (r.status !== 0 || !/^(OK|FAIL \d+)$/.test(out)) throw new Error(`nargo: ${out}\n${r.stderr}`);
  return out === "OK" ? -1 : Number(out.split(" ")[1]);
}

seed = 0xf011n;
const full = call(256, 37);
assert.equal(full.r.shards.length, 4);
assert.ok(full.r.filledAbs > 0n && full.r.netAbs > full.r.filledAbs, "a part-filled net: the heavy side is scaled");
assert.ok(full.slots.some((o, i) => o?.close && !full.dead[i]) && full.dead.some(Boolean), "closes alive and dead");
assert.ok(full.r.shards.some((s) => s.bonus.some(Boolean)), "largest-remainder rounding");
assert.equal(execute(full.r.shards), -1, "256 ticket orders settle in 4 shards");
console.log(`ticketClear.check (v2): 256 ticket orders settle in 4 shards (B ${full.r.b}, S ${full.r.s}, net filled ${full.r.filledAbs} of ${full.r.netAbs}, p ${full.r.p})`);

for (const [n, pct] of [[1, 100], [70, 0], [150, 100], [200, 50]] as const) {
  assert.equal(execute(call(n, pct).r.shards), -1, `a ${n}-slot call settles`);
}
CALL = PERPS;
for (const [n, pct] of [[100, 60], [256, 100]] as const) {
  assert.equal(execute(call(n, pct).r.shards), -1, `a ${n}-slot perp call settles`);
}
CALL = TICKETS;
console.log("ticketClear.check (v2): 1-, 70-, 150- and 200-slot ticket calls and 100- and 256-slot perp calls settle");

const tampered = call(150, 100).r.shards;
const slot = tampered[1]!.fills.findIndex((f) => f !== 0n);
tampered[1]!.fills[slot] = tampered[1]!.fills[slot]! + 1n;
assert.equal(execute(tampered), 1, "an altered payout fails its shard");
const misreported = call(70, 100).r.shards;
misreported.forEach((s) => (s.net_abs += 1n));
assert.equal(execute(misreported), 1, "a net other than the one CoreDesk was asked for fails at the last shard");
console.log("ticketClear.check (v2): an altered payout and a misreported net are refused");
