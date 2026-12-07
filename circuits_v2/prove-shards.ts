// Proves a cleared call's auction_clear_v2 shards with bb natively (WSL Ubuntu: nargo + bb), one proof per 64-order
// shard, as the keeper's `proveShards`. Used by circuits_v2/local-run.ts and the M12 checks; Node only.
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { hex } from "../src/shielded/protocol";
import { type shardCall, stateInputs } from "../src/shielded/v2/clearing";

const ROOT = "C:/luminarylah/circuits_v2";
const PKG = `${ROOT}/auction_clear_v2`;
type Value = bigint | boolean | Value[] | { [k: string]: Value };
const toml = (v: Value): string =>
  Array.isArray(v) ? `[${v.map(toml).join(", ")}]` : typeof v === "boolean" ? String(v) : typeof v === "bigint" ? `"${hex(v)}"` : `{ ${Object.entries(v).map(([k, x]) => `${k} = ${toml(x)}`).join(", ")} }`;

/** The shards' proofs, hex, in shard order. */
export async function proveShards(shards: ReturnType<typeof shardCall>["shards"]) {
  const script = ["set -e", "cd /mnt/c/luminarylah/circuits_v2"];
  shards.forEach((s, k) => {
    const { prev, ...rest } = s;
    const inputs: Record<string, Value> = { ...(rest as unknown as Record<string, Value>), prev: stateInputs(prev) as unknown as Value };
    writeFileSync(`${PKG}/Prover_local${k}.toml`, Object.entries(inputs).map(([key, v]) => `${key} = ${toml(v)}`).join("\n") + "\n");
    script.push(
      `~/.nargo/bin/nargo execute --package auction_clear_v2 --prover-name Prover_local${k} --silence-warnings local${k} >/dev/null`,
      `mkdir -p target/local/s${k}`,
      `~/.bb/bb prove -b target/auction_clear_v2.json -w target/local${k}.gz -k target/auction_clear_v2/vk -o target/local/s${k} -t evm >/dev/null`,
    );
  });
  writeFileSync(`${ROOT}/.local.sh`, script.join("\n") + "\n");
  const r = spawnSync("wsl.exe", ["-d", "Ubuntu", "--", "bash", "/mnt/c/luminarylah/circuits_v2/.local.sh"], { encoding: "utf8", env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
  rmSync(`${ROOT}/.local.sh`, { force: true });
  shards.forEach((_, k) => rmSync(`${PKG}/Prover_local${k}.toml`, { force: true }));
  if (r.status !== 0) throw new Error(`shard proving failed\n${r.stdout}\n${r.stderr}`);
  return shards.map((_, k) => "0x" + readFileSync(`${ROOT}/target/local/s${k}/proof`).toString("hex"));
}

/** A ticket call's ticket_clear_v2 shards (ticketClear.ts clearTicketCall), proven the same way: hex proofs in order. */
export const proveTicketShards = (shards: { [k: string]: unknown }[]) => provePackage("ticket_clear_v2", "tk", shards);
/** An outcome call's outcome_cross shards (outcomeClear.ts clearOutcomeCall), as the outcome keeper's `proveShards`. */
export const proveOutcomeShards = (shards: { [k: string]: unknown }[]) => provePackage("outcome_cross", "oc", shards);

async function provePackage(pkg: string, tag: string, shards: { [k: string]: unknown }[]) {
  const script = ["set -e", "cd /mnt/c/luminarylah/circuits_v2", `mkdir -p target/${pkg}`];
  script.push(`[ -f target/${pkg}/vk ] || ~/.bb/bb write_vk -b target/${pkg}.json -o target/${pkg} -t evm >/dev/null`);
  shards.forEach((s, k) => {
    writeFileSync(`${ROOT}/${pkg}/Prover_${tag}${k}.toml`, Object.entries(s as Record<string, Value>).map(([key, v]) => `${key} = ${toml(v)}`).join("\n") + "\n");
    script.push(
      `~/.nargo/bin/nargo execute --package ${pkg} --prover-name Prover_${tag}${k} --silence-warnings local_${tag}${k} >/dev/null`,
      `mkdir -p target/local_${tag}/s${k}`,
      `~/.bb/bb prove -b target/${pkg}.json -w target/local_${tag}${k}.gz -k target/${pkg}/vk -o target/local_${tag}/s${k} -t evm >/dev/null`,
    );
  });
  writeFileSync(`${ROOT}/.${tag}.sh`, script.join("\n") + "\n");
  const r = spawnSync("wsl.exe", ["-d", "Ubuntu", "--", "bash", `/mnt/c/luminarylah/circuits_v2/.${tag}.sh`], { encoding: "utf8", env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
  rmSync(`${ROOT}/.${tag}.sh`, { force: true });
  shards.forEach((_, k) => rmSync(`${ROOT}/${pkg}/Prover_${tag}${k}.toml`, { force: true }));
  if (r.status !== 0) throw new Error(`${pkg} shard proving failed\n${r.stdout}\n${r.stderr}`);
  return shards.map((_, k) => "0x" + readFileSync(`${ROOT}/target/local_${tag}/s${k}/proof`).toString("hex"));
}
