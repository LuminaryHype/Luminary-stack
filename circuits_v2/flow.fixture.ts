// bun circuits_v2/flow.fixture.ts
// Real proofs for contracts/test/v2/PoolV2Flow.t.sol: a depositor shields 100 USDC as a margin note (DepositProofV2),
// it is appended (V1's TreeUpdateProof), 40 USDC is withdrawn to a recipient with 60 of change (TransactProofV2), the
// outputs are appended, and the change is ragequit back to the depositor with the deposit's label public.
// Proofs land in contracts/test/v2/fixtures/<name>/{proof,public_inputs} and flow.json.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { AbiCoder, keccak256, ZeroAddress } from "ethers";
import { depositLabel, DEPTH, FIELD, hex, nullifier, ownerPub, pathOf, ready, treeUpdateInputs } from "../src/shielded/protocol";
import { NOTE_KIND, noteV2 } from "../src/shielded/v2/notes";

// Must match the Foundry test (deployCodeTo addresses, chain id).
const CHAIN_ID = 31337n;
const POOL = "0x00000000000000000000000000000000000a0c72";
const USDC = 0x00000000000000000000000000000000000007e8n;
const DEPOSITOR = "0x000000000000000000000000000000000000d0d0";
const TO = "0x000000000000000000000000000000000000a11c";
const OUT = "C:/luminarylah/contracts/test/v2/fixtures";

type Value = bigint | boolean | Value[];
const toml = (v: Value): string => (Array.isArray(v) ? `[${v.map(toml).join(", ")}]` : typeof v === "boolean" ? String(v) : `"${hex(v)}"`);

/** Executes and proves `pkg` of the workspace at `win` (WSL path `wsl`); copies proof + public inputs to OUT/name. */
function prove(win: string, wsl: string, pkg: string, name: string, inputs: Record<string, Value>) {
  writeFileSync(`${win}/${pkg}/Prover.toml`, Object.entries(inputs).map(([k, v]) => `${k} = ${toml(v)}`).join("\n") + "\n");
  // the commands go through a script: wsl.exe would expand $ in arguments
  const script = [
    "set -e",
    `~/.nargo/bin/nargo execute --package ${pkg} --silence-warnings`,
    `[ -f target/${pkg}/vk ] || { mkdir -p target/${pkg}; ~/.bb/bb write_vk -b target/${pkg}.json -o target/${pkg} -t evm; }`,
    `mkdir -p target/fixtures/${name}`,
    `~/.bb/bb prove -b target/${pkg}.json -w target/${pkg}.gz -k target/${pkg}/vk -o target/fixtures/${name} -t evm`,
  ].join("\n");
  writeFileSync(`${win}/.prove.sh`, script + "\n");
  const r = spawnSync("wsl.exe", ["-d", "Ubuntu", "--cd", wsl, "--", "bash", ".prove.sh"], { encoding: "utf8", env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
  if (r.status !== 0) throw new Error(`${pkg} ${name}\n${r.stdout}\n${r.stderr}`);
  mkdirSync(`${OUT}/${name}`, { recursive: true });
  cpSync(`${win}/target/fixtures/${name}`, `${OUT}/${name}`, { recursive: true });
}
const v1 = (pkg: string, name: string, inputs: Record<string, Value>) => prove("C:/luminarylah/circuits", "/mnt/c/luminarylah/circuits", pkg, name, inputs);
const v2 = (pkg: string, name: string, inputs: Record<string, Value>) => prove("C:/luminarylah/circuits_v2", "/mnt/c/luminarylah/circuits_v2", pkg, name, inputs);

await ready();
const abi = AbiCoder.defaultAbiCoder();
const context = (to: string, relayer: string, fee: bigint) =>
  BigInt(keccak256(abi.encode(["uint256", "address", "address", "address", "uint256"], [CHAIN_ID, POOL, to, relayer, fee]))) % FIELD;
const zeroPath = () => Array<bigint>(DEPTH).fill(0n);
const values = (o: Record<string, unknown>): Record<string, Value> =>
  Object.fromEntries(Object.entries(o).map(([k, v]) => [k, (typeof v === "number" ? BigInt(v) : v) as Value]));

const U = 1_000_000n;
const M = NOTE_KIND.Margin;
const secret = 1001n;
const owner = ownerPub(secret);
const label = depositLabel(CHAIN_ID, POOL, DEPOSITOR, 0n);
const n = (amount: bigint, blinding: bigint) => noteV2(M, USDC, amount, 0n, owner, blinding, label);

// 1. a margin deposit, appended
const deposit = n(100n * U, 11n);
v2("deposit_v2", "v2_deposit", { owner, blinding: 11n, commitment: deposit, kind: M, asset: USDC, amount: 100n * U, label });
const advance1 = treeUpdateInputs([deposit], 0, 1);
v1("tree_update", "v2_advance1", values(advance1));
const root1 = advance1.new_root;

// 2. withdraw 40 to TO, 60 stays as change (dummy second input), no association proof, no relayer
const dummy = n(0n, 555n);
const withdraw = {
  nullifiers: [nullifier(secret, deposit, 0n), nullifier(secret, dummy, 0n)],
  outputs: [n(60n * U, 21n), n(0n, 22n)],
};
v2("transact_v2", "v2_withdraw", {
  secret, label, in_amounts: [100n * U, 0n], in_blindings: [11n, 555n], in_indexes: [0n, 0n], in_paths: [pathOf([deposit], 0), zeroPath()],
  out_owners: [owner, owner], out_amounts: [60n * U, 0n], out_blindings: [21n, 22n], asp_index: 0n, asp_path: zeroPath(),
  root: root1, asp_root: 0n, spent: withdraw.nullifiers, outputs: withdraw.outputs, kind: M, asset: USDC, released: 40n * U,
  fee: 0n, context: context(TO, ZeroAddress, 0n), public_label: 0n,
});

// 3. append the two outputs, then ragequit the 60 of change to the depositor, label public
const all = [deposit, ...withdraw.outputs];
const advance2 = treeUpdateInputs(all, 1, 2);
v1("tree_update", "v2_advance2", values(advance2));
const root2 = advance2.new_root;
const dummy2 = n(0n, 666n);
const ragequit = {
  nullifiers: [nullifier(secret, withdraw.outputs[0]!, 1n), nullifier(secret, dummy2, 0n)],
  outputs: [n(0n, 31n), n(0n, 32n)],
};
v2("transact_v2", "v2_ragequit", {
  secret, label, in_amounts: [60n * U, 0n], in_blindings: [21n, 666n], in_indexes: [1n, 0n], in_paths: [pathOf(all, 1), zeroPath()],
  out_owners: [owner, owner], out_amounts: [0n, 0n], out_blindings: [31n, 32n], asp_index: 0n, asp_path: zeroPath(),
  root: root2, asp_root: 0n, spent: ragequit.nullifiers, outputs: ragequit.outputs, kind: M, asset: USDC, released: 60n * U,
  fee: 0n, context: context(DEPOSITOR, ZeroAddress, 0n), public_label: label,
});

if (!existsSync(OUT)) mkdirSync(OUT, { recursive: true });
writeFileSync(
  `${OUT}/flow.json`,
  JSON.stringify(
    { deposit, root1, withdraw, root2, ragequit },
    (_, v) => (typeof v === "bigint" ? hex(v) : v),
    2,
  ),
);
console.log("v2 flow fixture: ok");
