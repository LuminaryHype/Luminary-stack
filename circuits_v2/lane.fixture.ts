// bun circuits_v2/lane.fixture.ts
// Real proofs for contracts/test/v2/LaneFlow.t.sol: on pool E a depositor shields 100 USDC as a margin note (DepositProofV2),
// it is appended (V1's TreeUpdateProof), and 40 of it goes out on the lane to pool H (TransactProofV2 whose context is
// LaneDesk E's lane context: destination desk, asset, kind and exit address), 60 staying as change; on pool H the exit
// address's 40 USDC note is deposited from LaneDesk H's inventory (DepositProofV2 for the exit address's label).
// Proofs land in contracts/test/v2/fixtures/<name>/{proof,public_inputs} and lane.json.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, writeFileSync } from "node:fs";
import { AbiCoder, keccak256, toUtf8Bytes } from "ethers";
import { depositLabel, DEPTH, FIELD, hex, nullifier, ownerPub, pathOf, ready, treeUpdateInputs } from "../src/shielded/protocol";
import { NOTE_KIND, noteV2 } from "../src/shielded/v2/notes";

// Must match the Foundry test.
const CHAIN_ID = 31337n;
const POOL_E = "0x00000000000000000000000000000000000e0001";
const POOL_H = "0x00000000000000000000000000000000000e0002";
const DESK_E = "0x00000000000000000000000000000000000d0001";
const DESK_H = "0x00000000000000000000000000000000000d0002";
const USDC_E = 0x00000000000000000000000000000000000c0001n;
const USDC_H = 0x00000000000000000000000000000000000c0002n;
const DEPOSITOR = "0x000000000000000000000000000000000000d0d0";
const EXIT = "0x602D0849864c5bA5B4C2F4267976c9A705c27e72"; // the address of key 0xe71: it signs its arrival note
const OUT = "C:/luminarylah/contracts/test/v2/fixtures";

type Value = bigint | boolean | Value[];
const toml = (v: Value): string => (Array.isArray(v) ? `[${v.map(toml).join(", ")}]` : typeof v === "boolean" ? String(v) : `"${hex(v)}"`);
function prove(win: string, wsl: string, pkg: string, name: string, inputs: Record<string, Value>) {
  writeFileSync(`${win}/${pkg}/Prover.toml`, Object.entries(inputs).map(([k, v]) => `${k} = ${toml(v)}`).join("\n") + "\n");
  const script = [
    "set -e",
    `~/.nargo/bin/nargo execute --package ${pkg} --silence-warnings`,
    `[ -f target/${pkg}/vk ] || { mkdir -p target/${pkg}; ~/.bb/bb write_vk -b target/${pkg}.json -o target/${pkg} -t evm; }`,
    `mkdir -p target/fixtures/${name}`,
    `~/.bb/bb prove -b target/${pkg}.json -w target/${pkg}.gz -k target/${pkg}/vk -o target/fixtures/${name} -t evm`,
  ].join("\n");
  writeFileSync(`${win}/.prove.sh`, script + "\n");
  const r = spawnSync("wsl.exe", ["-d", "Ubuntu", "--cd", wsl, "--", "bash", ".prove.sh"], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`${pkg} ${name}\n${r.stdout}\n${r.stderr}`);
  mkdirSync(`${OUT}/${name}`, { recursive: true });
  cpSync(`${win}/target/fixtures/${name}`, `${OUT}/${name}`, { recursive: true });
}
const v1 = (pkg: string, name: string, inputs: Record<string, Value>) => prove("C:/luminarylah/circuits", "/mnt/c/luminarylah/circuits", pkg, name, inputs);
const v2 = (pkg: string, name: string, inputs: Record<string, Value>) => prove("C:/luminarylah/circuits_v2", "/mnt/c/luminarylah/circuits_v2", pkg, name, inputs);
const values = (o: Record<string, unknown>): Record<string, Value> => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, (typeof v === "number" ? BigInt(v) : v) as Value]));
const zeroPath = () => Array<bigint>(DEPTH).fill(0n);

await ready();
const abi = AbiCoder.defaultAbiCoder();
const U = 1_000_000n;
const M = NOTE_KIND.Margin;

// LaneDesk.laneContext(0, chain, DESK_H, USDC_H, margin, EXIT), on DESK_E
const LANE = keccak256(toUtf8Bytes("luminary.lane"));
const context =
  BigInt(keccak256(abi.encode(["bytes32", "uint256", "address", "uint256", "uint256", "address", "address", "uint8", "address"], [LANE, CHAIN_ID, DESK_E, 0n, CHAIN_ID, DESK_H, hex(USDC_H).slice(0, 2) + hex(USDC_H).slice(26), 1, EXIT]))) % FIELD;

// 1. pool E: a 100 USDC margin deposit, appended
const secret = 2002n;
const owner = ownerPub(secret);
const label = depositLabel(CHAIN_ID, POOL_E, DEPOSITOR, 0n);
const n = (amount: bigint, blinding: bigint) => noteV2(M, USDC_E, amount, 0n, owner, blinding, label);
const deposit = n(100n * U, 11n);
v2("deposit_v2", "lane_deposit", { owner, blinding: 11n, commitment: deposit, kind: M, asset: USDC_E, amount: 100n * U, label });
const advance = treeUpdateInputs([deposit], 0, 1);
v1("tree_update", "lane_advance", values(advance));
const root = advance.new_root;

// 2. the lane-out: 40 released under the lane context, 60 of change
const dummy = n(0n, 555n);
const out = { nullifiers: [nullifier(secret, deposit, 0n), nullifier(secret, dummy, 0n)], outputs: [n(60n * U, 21n), n(0n, 22n)] };
v2("transact_v2", "lane_out", {
  secret, label, in_amounts: [100n * U, 0n], in_blindings: [11n, 555n], in_indexes: [0n, 0n], in_paths: [pathOf([deposit], 0), zeroPath()],
  out_owners: [owner, owner], out_amounts: [60n * U, 0n], out_blindings: [21n, 22n], asp_index: 0n, asp_path: zeroPath(),
  root, asp_root: 0n, spent: out.nullifiers, outputs: out.outputs, kind: M, asset: USDC_E, released: 40n * U, fee: 0n, context, public_label: 0n,
});

// 3. pool H: the exit address's 40 USDC note (its first deposit label there)
const exitOwner = ownerPub(3003n);
const exitLabel = depositLabel(CHAIN_ID, POOL_H, EXIT, 0n);
const landed = noteV2(M, USDC_H, 40n * U, 0n, exitOwner, 33n, exitLabel);
v2("deposit_v2", "lane_in", { owner: exitOwner, blinding: 33n, commitment: landed, kind: M, asset: USDC_H, amount: 40n * U, label: exitLabel });

writeFileSync(`${OUT}/lane.json`, JSON.stringify({ deposit, root, out, landed }, (_, v) => (typeof v === "bigint" ? hex(v) : v), 2));
console.log("lane fixture: ok");
