// bun circuits_v2/ticket.fixture.ts
// Real shard proofs for contracts/test/v2/TicketFlow.t.sol: a 70-order Capped Ticket call (2 shards) on BTC at a $60,000
// reference: opens on both sides (some the reference does not meet), closes of earlier tickets, and one close whose
// bucket the test liquidates before settlement (dead). CoreDesk fills the whole net in whole lots at the reference.
// Writes contracts/test/v2/fixtures/ticket.json and fixtures/ticket_s<k>/{proof,public_inputs}.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { hex, ready } from "../src/shielded/protocol";
import { type TicketCall, type TicketOrder, clearTicketCall } from "../src/shielded/v2/ticketClear";
import { liqBucket } from "../src/shielded/v2/tickets";

// Must match the Foundry test.
const OUT = "C:/luminarylah/contracts/test/v2/fixtures";
const PKG = "C:/luminarylah/circuits_v2/ticket_clear_v2";
const REF = 60_000_000_000n;
const LOT = 10n; // BTC: szDecimals 5
const CALL: TicketCall = { market: 3n, quoteToken: 0x7e8n, quoteUnit: 1n, refPx: REF, step: 300_000_000n, maxLevX10: 100n, mmBps: 0n, paid: [0n, 0n] };

await ready();
const orders: TicketOrder[] = [];
for (let i = 0; i < 62; i++) {
  const long = i % 2 === 0;
  const qty = 100_000n + BigInt(i) * 3_331n;
  const margin = (qty * REF) / 1_000_000n / 5n; // 5x
  const limitUsd = long ? REF + BigInt((i % 7) - 1) * 50_000_000n : REF - BigInt((i % 5) - 1) * 50_000_000n; // a few miss
  orders.push({ owner: BigInt(100 + i), salt: BigInt(10_000 + i), label: BigInt(20_000 + i), close: false, long, qty, limitUsd, margin, entryPx: 0n, paid0: [0n, 0n], bucket: 0n, gen: 0n });
}
for (let i = 0; i < 8; i++) {
  // closes of earlier shorts (buckets far above), and the last one a long the test liquidates (bucket 177, $53,100)
  const long = i === 7;
  const qty = 150_000n + BigInt(i) * 10_000n;
  const entryPx = long ? 58_000_000_000n : 61_000_000_000n + BigInt(i) * 1_000_000_000n;
  const margin = long ? (qty * 5_000_000_000n) / 1_000_000n : (qty * entryPx) / 1_000_000n / 3n;
  const bucket = liqBucket(long, qty, entryPx, margin, CALL.step);
  orders.push({ owner: BigInt(300 + i), salt: BigInt(30_000 + i), label: BigInt(40_000 + i), close: true, long, qty, limitUsd: 0n, margin, entryPx, paid0: [0n, 0n], bucket, gen: 0n });
}
const dead = orders.map((o, i) => o.close && i === orders.length - 1);
if (orders.at(-1)!.bucket !== 177n) throw new Error("the dead close must sit in bucket 177");
const r = clearTicketCall(orders, CALL, (_, netAbs) => ({ filledAbs: (netAbs / LOT) * LOT, avgPx: REF }), dead);
if (r.shards.length !== 2 || r.netAbs === 0n) throw new Error("expected a 2-shard call with a net");

type Value = bigint | boolean | Value[] | { [k: string]: Value };
const toml = (v: Value): string =>
  Array.isArray(v)
    ? `[${v.map(toml).join(", ")}]`
    : typeof v === "boolean"
      ? String(v)
      : typeof v === "bigint"
        ? `"${hex(v)}"`
        : `{ ${Object.entries(v).map(([k, x]) => `${k} = ${toml(x)}`).join(", ")} }`;
const script = ["set -e", "cd /mnt/c/luminarylah/circuits_v2", "mkdir -p target/ticket_clear_v2"];
script.push("[ -f target/ticket_clear_v2/vk ] || ~/.bb/bb write_vk -b target/ticket_clear_v2.json -o target/ticket_clear_v2 -t evm >/dev/null");
r.shards.forEach((s, k) => {
  writeFileSync(`${PKG}/Prover_s${k}.toml`, Object.entries(s as unknown as Record<string, Value>).map(([key, v]) => `${key} = ${toml(v)}`).join("\n") + "\n");
  script.push(
    `~/.nargo/bin/nargo execute --package ticket_clear_v2 --prover-name Prover_s${k} --silence-warnings t${k} >/dev/null`,
    `mkdir -p target/fixtures/ticket_s${k}`,
    `~/.bb/bb prove -b target/ticket_clear_v2.json -w target/t${k}.gz -k target/ticket_clear_v2/vk -o target/fixtures/ticket_s${k} -t evm >/dev/null`,
  );
});
writeFileSync("C:/luminarylah/circuits_v2/.ticket.sh", script.join("\n") + "\n");
const run = spawnSync("wsl.exe", ["-d", "Ubuntu", "--", "bash", "/mnt/c/luminarylah/circuits_v2/.ticket.sh"], { encoding: "utf8" });
rmSync("C:/luminarylah/circuits_v2/.ticket.sh", { force: true });
r.shards.forEach((_, k) => rmSync(`${PKG}/Prover_s${k}.toml`, { force: true }));
if (run.status !== 0) throw new Error(`${run.stdout}\n${run.stderr}`);

mkdirSync(OUT, { recursive: true });
r.shards.forEach((_, k) => cpSync(`C:/luminarylah/circuits_v2/target/fixtures/ticket_s${k}`, `${OUT}/ticket_s${k}`, { recursive: true }));
writeFileSync(
  `${OUT}/ticket.json`,
  JSON.stringify(
    {
      orders: orders.map((o, i) => ({ commitment: hex(r.out[i]!.commitment), close: o.close, side: o.close && o.long, bucket: Number(o.close ? o.bucket : 0n), gen: 0 })),
      net: (r.netBuy ? "" : "-") + r.netAbs.toString(),
      filledAbs: Number(r.filledAbs),
      avgPx: Number(r.avgPx),
      p: Number(r.p),
      payouts: r.payouts.toString(),
      released: r.released.toString(),
      shards: r.shards.map((s) => ({
        fills: s.fills.map(hex),
        residuals: s.residuals.map(hex),
        newTags: s.new_tags.map(hex),
        newGens: s.new_gens.map(Number),
        stateOut: hex(s.state_out),
      })),
    },
    null,
    2,
  ) + "\n",
);
console.log(`ticket.fixture: 70 orders, B ${r.b}, S ${r.s}, net ${r.netBuy ? "+" : "-"}${r.netAbs}, filled ${r.filledAbs}, p ${r.p}, payouts ${r.payouts}, released ${r.released}`);
