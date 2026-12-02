// bun circuits_v2/tier.fixture.ts
// A real TierClaimProof for contracts/test/v2/Lumi.t.sol: three stakers in epoch 2,930 (tiers 1, 3, 4); the tier-3 staker
// claims the tier-2 perk ($5) without naming its leaf. Writes contracts/test/v2/fixtures/tier.json and fixtures/tier/.
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { FEE_LABEL, hex, ownerPub, ready } from "../src/shielded/protocol";
import { NOTE_KIND, noteV2 } from "../src/shielded/v2/notes";
import { perkNullifier, tierKey, tierPath } from "../src/shielded/v2/tiers";

const OUT = "C:/luminarylah/contracts/test/v2/fixtures";
const PKG = "C:/luminarylah/circuits_v2/tier_claim";
const EPOCH = 2930n;
const QUOTE = 0x7e8n;
const AMOUNT = 5_000_000n;

await ready();
const secret = 4242n;
const entries = [
  { key: tierKey(1111n), tier: 1 },
  { key: tierKey(secret), tier: 3 },
  { key: tierKey(9999n), tier: 4 },
];
const p = tierPath(entries, EPOCH, tierKey(secret));
const nullifier = perkNullifier(secret, EPOCH);
const perk = noteV2(NOTE_KIND.Asset, QUOTE, AMOUNT, 0n, ownerPub(secret), 77n, FEE_LABEL);
const inputs: Record<string, bigint | bigint[]> = {
  secret,
  tier: BigInt(p.tier),
  leaf_index: BigInt(p.index),
  path: p.path,
  out_blinding: 77n,
  root: p.root,
  epoch: EPOCH,
  min_tier: 2n,
  nullifier,
  perk,
  quote_token: QUOTE,
  quote_unit: 1n,
  amount: AMOUNT,
};
const toml = (v: bigint | bigint[]): string => (Array.isArray(v) ? `[${v.map(toml).join(", ")}]` : `"${hex(v)}"`);
writeFileSync(`${PKG}/Prover.toml`, Object.entries(inputs).map(([k, v]) => `${k} = ${toml(v)}`).join("\n") + "\n");
const script = [
  "set -e",
  "cd /mnt/c/luminarylah/circuits_v2",
  "~/.nargo/bin/nargo execute --package tier_claim --silence-warnings t0 >/dev/null",
  "mkdir -p target/tier_claim target/fixtures/tier",
  "[ -f target/tier_claim/vk ] || ~/.bb/bb write_vk -b target/tier_claim.json -o target/tier_claim -t evm >/dev/null",
  "~/.bb/bb prove -b target/tier_claim.json -w target/t0.gz -k target/tier_claim/vk -o target/fixtures/tier -t evm >/dev/null",
];
writeFileSync("C:/luminarylah/circuits_v2/.tier.sh", script.join("\n") + "\n");
const run = spawnSync("wsl.exe", ["-d", "Ubuntu", "--", "bash", "/mnt/c/luminarylah/circuits_v2/.tier.sh"], { encoding: "utf8" });
rmSync("C:/luminarylah/circuits_v2/.tier.sh", { force: true });
rmSync(`${PKG}/Prover.toml`, { force: true });
if (run.status !== 0) throw new Error(`${run.stdout}\n${run.stderr}`);
mkdirSync(OUT, { recursive: true });
cpSync("C:/luminarylah/circuits_v2/target/fixtures/tier", `${OUT}/tier`, { recursive: true });
writeFileSync(`${OUT}/tier.json`, JSON.stringify({ epoch: String(EPOCH), root: hex(p.root), nullifier: hex(nullifier), perk: hex(perk), amount: String(AMOUNT) }, null, 2) + "\n");
console.log(`tier.fixture: root ${hex(p.root).slice(0, 12)}…, tier-3 leaf ${p.index} claims the tier-2 perk`);
