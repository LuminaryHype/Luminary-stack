// bun circuits_v2/square.fixture.ts
// Real shard proofs for contracts/test/v2/SquareFlow.t.sol: a 70-order Square call (2 shards) at a pinned value of
// $60,000 per note, fee 10 bps: mints and redemptions, a few whose limits the value misses. Writes
// contracts/test/v2/fixtures/square.json and fixtures/square_s<k>/{proof,public_inputs}.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { hex, ready } from "../src/shielded/protocol";
import { type SquareCall, type SquareOrder, clearSquareCall } from "../src/shielded/v2/squareClear";

const OUT = "C:/luminarylah/contracts/test/v2/fixtures";
const PKG = "C:/luminarylah/circuits_v2/square_clear";
const CALL: SquareCall = { market: 6n, quoteToken: 0x7e8n, quoteUnit: 1n, value: 60_000_000_000n, feeBps: 10n };

await ready();
const orders: SquareOrder[] = Array.from({ length: 70 }, (_, i) =>
  i % 5 === 0
    ? { owner: BigInt(100 + i), salt: BigInt(9000 + i), label: BigInt(500 + i), mint: false, amount: 10_000n + BigInt(i) * 100n, limit: i % 15 === 0 ? 61_000_000_000n : 59_000_000_000n }
    : { owner: BigInt(100 + i), salt: BigInt(9000 + i), label: BigInt(500 + i), mint: true, amount: 30_000_000_000n + BigInt(i) * 1_000_000n, limit: i % 7 === 0 ? 59_000_000_000n : 61_000_000_000n },
);
const r = clearSquareCall(orders, CALL);

type Value = bigint | boolean | Value[] | { [k: string]: Value };
const toml = (v: Value): string =>
  Array.isArray(v) ? `[${v.map(toml).join(", ")}]` : typeof v === "boolean" ? String(v) : typeof v === "bigint" ? `"${hex(v)}"` : `{ ${Object.entries(v).map(([k, x]) => `${k} = ${toml(x)}`).join(", ")} }`;
const script = ["set -e", "cd /mnt/c/luminarylah/circuits_v2", "mkdir -p target/square_clear"];
script.push("[ -f target/square_clear/vk ] || ~/.bb/bb write_vk -b target/square_clear.json -o target/square_clear -t evm >/dev/null");
r.shards.forEach((s, k) => {
  writeFileSync(`${PKG}/Prover_s${k}.toml`, Object.entries(s as unknown as Record<string, Value>).map(([key, v]) => `${key} = ${toml(v)}`).join("\n") + "\n");
  script.push(
    `~/.nargo/bin/nargo execute --package square_clear --prover-name Prover_s${k} --silence-warnings q${k} >/dev/null`,
    `mkdir -p target/fixtures/square_s${k}`,
    `~/.bb/bb prove -b target/square_clear.json -w target/q${k}.gz -k target/square_clear/vk -o target/fixtures/square_s${k} -t evm >/dev/null`,
  );
});
writeFileSync("C:/luminarylah/circuits_v2/.square.sh", script.join("\n") + "\n");
const run = spawnSync("wsl.exe", ["-d", "Ubuntu", "--", "bash", "/mnt/c/luminarylah/circuits_v2/.square.sh"], { encoding: "utf8" });
rmSync("C:/luminarylah/circuits_v2/.square.sh", { force: true });
r.shards.forEach((_, k) => rmSync(`${PKG}/Prover_s${k}.toml`, { force: true }));
if (run.status !== 0) throw new Error(`${run.stdout}\n${run.stderr}`);

mkdirSync(OUT, { recursive: true });
r.shards.forEach((_, k) => cpSync(`C:/luminarylah/circuits_v2/target/fixtures/square_s${k}`, `${OUT}/square_s${k}`, { recursive: true }));
writeFileSync(
  `${OUT}/square.json`,
  JSON.stringify(
    {
      commitments: r.out.slice(0, 70).map((x) => hex(x.commitment)),
      totals: r.totals.map(String),
      shards: r.shards.map((s) => ({ fills: s.fills.map(hex), refunds: s.refunds.map(hex), stateOut: hex(s.state_out) })),
    },
    null,
    2,
  ) + "\n",
);
console.log(`square.fixture: 70 orders, minted ${r.totals[0]}, redeemed ${r.totals[1]}, quote in ${r.totals[2]}, out ${r.totals[3]}`);
