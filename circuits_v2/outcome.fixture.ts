// bun circuits_v2/outcome.fixture.ts
// Real shard proofs for contracts/test/v2/OutcomeFlow.t.sol: a 70-order outcome call (2 shards), fee 10 bps: YES and NO
// buys and sells with limits all over the range. Writes contracts/test/v2/fixtures/outcome.json and
// fixtures/outcome_s<k>/{proof,public_inputs}.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { hex, ready } from "../src/shielded/protocol";
import { type OutcomeCall, type OutcomeOrder, clearOutcomeCall } from "../src/shielded/v2/outcomeClear";

const OUT = "C:/luminarylah/contracts/test/v2/fixtures";
const PKG = "C:/luminarylah/circuits_v2/outcome_cross";
export const CALL: OutcomeCall = { market: 7n, quoteToken: 0x7e8n, quoteUnit: 1n, feeBps: 10n, feeOwner: 424242n, feeBlinding: 777n };

await ready();
const orders: OutcomeOrder[] = Array.from({ length: 70 }, (_, i) => {
  const side = (i % 2) as 0 | 1;
  const buy = i % 3 !== 0;
  const qty = 5n + BigInt((i * 7) % 40);
  const limitUsd = BigInt(300_000 + ((i * 37_000) % 400_000)); // $0.30–$0.70
  const lock = buy ? (qty * limitUsd * 10_010n) / 10_000n + 1_000n : qty;
  return { owner: BigInt(100 + i), salt: BigInt(9000 + i), side, buy, qty, hasLimit: true, limitUsd, lock, label: BigInt(500 + i) };
});
const r = clearOutcomeCall(orders, CALL);

type Value = bigint | boolean | Value[] | { [k: string]: Value };
const toml = (v: Value): string =>
  Array.isArray(v) ? `[${v.map(toml).join(", ")}]` : typeof v === "boolean" ? String(v) : typeof v === "bigint" ? `"${hex(v)}"` : `{ ${Object.entries(v).map(([k, x]) => `${k} = ${toml(x)}`).join(", ")} }`;
const script = ["set -e", "cd /mnt/c/luminarylah/circuits_v2", "mkdir -p target/outcome_cross"];
script.push("[ -f target/outcome_cross/vk ] || ~/.bb/bb write_vk -b target/outcome_cross.json -o target/outcome_cross -t evm >/dev/null");
r.shards.forEach((s, k) => {
  writeFileSync(`${PKG}/Prover_s${k}.toml`, Object.entries(s as unknown as Record<string, Value>).map(([key, v]) => `${key} = ${toml(v)}`).join("\n") + "\n");
  script.push(
    `~/.nargo/bin/nargo execute --package outcome_cross --prover-name Prover_s${k} --silence-warnings o${k} >/dev/null`,
    `mkdir -p target/fixtures/outcome_s${k}`,
    `~/.bb/bb prove -b target/outcome_cross.json -w target/o${k}.gz -k target/outcome_cross/vk -o target/fixtures/outcome_s${k} -t evm >/dev/null`,
  );
});
writeFileSync("C:/luminarylah/circuits_v2/.outcome.sh", script.join("\n") + "\n");
const run = spawnSync("wsl.exe", ["-d", "Ubuntu", "--", "bash", "/mnt/c/luminarylah/circuits_v2/.outcome.sh"], { encoding: "utf8" });
rmSync("C:/luminarylah/circuits_v2/.outcome.sh", { force: true });
r.shards.forEach((_, k) => rmSync(`${PKG}/Prover_s${k}.toml`, { force: true }));
if (run.status !== 0) throw new Error(`${run.stdout}\n${run.stderr}`);

mkdirSync(OUT, { recursive: true });
r.shards.forEach((_, k) => cpSync(`C:/luminarylah/circuits_v2/target/fixtures/outcome_s${k}`, `${OUT}/outcome_s${k}`, { recursive: true }));
const last = r.shards[r.shards.length - 1]!;
writeFileSync(
  `${OUT}/outcome.json`,
  JSON.stringify(
    {
      commitments: r.outputs.slice(0, 70).map((x) => hex(x.commitment)),
      pStar: String(r.pStar),
      crossedQty: String(r.volume),
      feeNote: hex(last.fee_note),
      totals: r.totals.map(String),
      sets: String(r.sets),
      shards: r.shards.map((s) => ({ fills: s.fills.map(hex), residuals: s.residuals.map(hex), stateOut: hex(s.state_out) })),
    },
    null,
    2,
  ) + "\n",
);
console.log(`outcome.fixture: 70 orders, p* ${r.pStar}, ${r.volume} crossed, ${r.sets} sets, totals ${r.totals.join(" ")}`);
