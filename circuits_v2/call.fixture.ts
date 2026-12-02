// bun circuits_v2/call.fixture.ts [256]
// Real shard proofs for contracts/test/v2/PoolV2CallFlow.t.sol: a 70-order spot call (2 shards; with 256, a full call in
// 4 shards) cleared with the reference engine, each shard proven with auction_clear_v2. Writes
// contracts/test/v2/fixtures/<name>.json (orders, outputs, states) and fixtures/<name>_s<k>/{proof,public_inputs}, where
// name is call or call256.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { hex, ready } from "../src/shielded/protocol";
import { type CallV2, type OrderV2, shardCall, stateInputs } from "../src/shielded/v2/clearing";

// Must match the Foundry test.
const ASSET = 0xc9f9n; // address(0xc9f9)
const QUOTE = 0x7e8n; // address(0x7e8)
const FEE_OWNER = 424242n;
const OUT = "C:/luminarylah/contracts/test/v2/fixtures";
const PKG = "C:/luminarylah/circuits_v2/auction_clear_v2";

const COUNT = Number(process.argv[2] ?? 70);
const NAME = COUNT === 70 ? "call" : `call${COUNT}`;
await ready();
const CALL: CallV2 = {
  asset: ASSET,
  unit: 10n ** 12n,
  quoteToken: QUOTE,
  quoteUnit: 1n,
  refUsd: 250_000_000n, // the test's feed: 250e8
  capBps: 500n,
  quoteUsd: 1_000_000n, // 1e8
  feeBps: 5n,
  feeOwner: FEE_OWNER,
  feeBlinding: 777n,
  rollAllowed: false,
};

// alternating buys and sells across the band: they cross, and pro rata leaves rounding units
const orders: OrderV2[] = Array.from({ length: COUNT }, (_, i) => {
  const buy = i % 2 === 0;
  const qty = 1_000_000n + BigInt(i) * 7_919n;
  const limitUsd = (buy ? 246_000_000n : 244_000_000n) + BigInt(i % 9) * 1_000_000n;
  const lock = buy ? (qty * limitUsd * 101n) / 100n / 1_000_000n + 1n : qty;
  return { owner: BigInt(1000 + i), salt: BigInt(50_000 + i), buy, qty, hasLimit: true, limitUsd, roll: false, rollsLeft: 0n, lock, label: BigInt(900_000 + i) };
});
const call = shardCall(orders, CALL);
if (call.shards.length !== Math.ceil(COUNT / 64) || call.volume === 0n) throw new Error("expected a crossing call");

type Value = bigint | boolean | Value[] | { [k: string]: Value };
const toml = (v: Value): string =>
  Array.isArray(v)
    ? `[${v.map(toml).join(", ")}]`
    : typeof v === "boolean"
      ? String(v)
      : typeof v === "bigint"
        ? `"${hex(v)}"`
        : `{ ${Object.entries(v).map(([k, x]) => `${k} = ${toml(x)}`).join(", ")} }`;

const script = ["set -e", "cd /mnt/c/luminarylah/circuits_v2"];
call.shards.forEach((s, k) => {
  const { prev, ...rest } = s;
  const inputs: Record<string, Value> = { ...rest, prev: stateInputs(prev) };
  writeFileSync(`${PKG}/Prover_s${k}.toml`, Object.entries(inputs).map(([key, v]) => `${key} = ${toml(v)}`).join("\n") + "\n");
  script.push(
    `~/.nargo/bin/nargo execute --package auction_clear_v2 --prover-name Prover_s${k} --silence-warnings s${k} >/dev/null`,
    `mkdir -p target/fixtures/${NAME}_s${k}`,
    `~/.bb/bb prove -b target/auction_clear_v2.json -w target/s${k}.gz -k target/auction_clear_v2/vk -o target/fixtures/${NAME}_s${k} -t evm >/dev/null`,
  );
});
writeFileSync("C:/luminarylah/circuits_v2/.call.sh", script.join("\n") + "\n");
const r = spawnSync("wsl.exe", ["-d", "Ubuntu", "--", "bash", "/mnt/c/luminarylah/circuits_v2/.call.sh"], { encoding: "utf8" });
rmSync("C:/luminarylah/circuits_v2/.call.sh", { force: true });
call.shards.forEach((_, k) => rmSync(`${PKG}/Prover_s${k}.toml`, { force: true }));
if (r.status !== 0) throw new Error(`${r.stdout}\n${r.stderr}`);

mkdirSync(OUT, { recursive: true });
call.shards.forEach((_, k) => cpSync(`C:/luminarylah/circuits_v2/target/fixtures/${NAME}_s${k}`, `${OUT}/${NAME}_s${k}`, { recursive: true }));
const last = call.shards.at(-1)!;
writeFileSync(
  `${OUT}/${NAME}.json`,
  JSON.stringify(
    {
      commitments: call.shards.flatMap((s) => s.commitments).slice(0, orders.length).map(hex),
      pStar: Number(call.pStar),
      crossedQty: Number(call.volume),
      feeNote: hex(last.fee_note),
      shards: call.shards.map((s) => ({ fills: s.fills.map(hex), residuals: s.residuals.map(hex), rolls: s.rolls, stateOut: hex(s.state_out) })),
    },
    null,
    2,
  ) + "\n",
);
console.log(`call.fixture: ${COUNT} orders, ${call.shards.length} shards, p* ${call.pStar}, volume ${call.volume}`);
