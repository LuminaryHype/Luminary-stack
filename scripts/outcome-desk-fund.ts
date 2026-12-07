// bun scripts/outcome-desk-fund.ts [usd] [send]: funds the outcome desk's own shielded account (the quoter that makes a
// lone order fill) on HyperEVM mainnet. The deployer wallet deposits two margin notes of `usd` USDC each (default $25:
// each side of a call spends its own note; 20 shares at up to $1 plus the fee need $20.02) into the HyperEVM pool,
// owned by the desk account, which is derived from the perps keeper's signature (deskAccountMessage), as the keeper
// derives it. The notes are added to ~/.luminary-v2/outcome-desk.json, where the keeper keeps them (restart it to load
// them). The USDC must already be in the deployer's HyperEVM wallet. Without `send` it prints the plan; with `send` it
// also needs OUTCOMES_FUND=1 (the owner's go-ahead). Keys from the mainnet keys file: V2_TINY_PRIVATE_KEY sends,
// PERPS_KEEPER_KEY only signs the derivation message. Nothing secret is printed.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { Contract, NonceManager, Wallet, hexlify, randomBytes } from "ethers";
import { keysFromSignature } from "../src/shielded/crypto";
import { prove } from "../src/shielded/prove";
import { hex, ready } from "../src/shielded/protocol";
import { HYPEREVM, rpcFor } from "../src/shielded/v2/hyperevm";
import { NOTE_KIND, noteV2 } from "../src/shielded/v2/notes";
import { deskAccountMessage } from "../src/shielded/v2/outcomeKeeper";
import type { OwnedNote } from "../src/shielded/v2/sdk";

const args = process.argv.slice(2);
const usd = Number(args.find((a) => a !== "send") ?? 25);
if (!(usd >= 21 && usd <= 500)) throw new Error("usd: from 21 to 500 a note");
const amount = BigInt(Math.round(usd * 1e6));
const FILE = join(homedir(), ".luminary-v2", "outcome-desk.json");
const keys = readFileSync(join(homedir(), ".luminary-mainnet", "keys.env"), "utf8").split(/\r?\n/);
const key = (n: string) => {
  const v = keys.find((l) => l.startsWith(`${n}=`))?.slice(n.length + 1).trim();
  if (!v) throw new Error(`${n} is not in the mainnet keys file`);
  return v;
};
const rpc = rpcFor(HYPEREVM.rpcUrl, 999); // paced: waits out the public RPC's rate limits
const owner = new Wallet(key("V2_TINY_PRIVATE_KEY"), rpc);
const usdc = new Contract(HYPEREVM.usdc, ["function balanceOf(address) view returns (uint256)", "function approve(address,uint256) returns (bool)"], rpc);
const have = BigInt(await usdc.getFunction("balanceOf")(owner.address));
console.log(`desk account: 2 margin notes of $${usd} from the deployer wallet (it holds $${Number(have) / 1e6} USDC on HyperEVM)`);
if (have < 2n * amount) throw new Error("not enough USDC in the deployer's HyperEVM wallet");
if (!args.includes("send")) process.exit(0);
if (process.env["OUTCOMES_FUND"] !== "1") throw new Error("this moves the owner's USDC: set OUTCOMES_FUND=1 once the owner has approved it");

await ready();
const desk = keysFromSignature(await new Wallet(key("PERPS_KEEPER_KEY")).signMessage(deskAccountMessage(HYPEREVM.chainId, HYPEREVM.PoolV2H)));
const w = new NonceManager(owner);
const pool = new Contract(
  HYPEREVM.PoolV2H,
  ["function depositLabel(address) view returns (uint256)", "function deposit(uint8,address,uint256,bytes32,bytes) payable"],
  w,
);
const circuit = JSON.parse(readFileSync("circuits_v2/target/deposit_v2.json", "utf8")) as Parameters<typeof prove>[0];
const saved = existsSync(FILE) ? (JSON.parse(readFileSync(FILE, "utf8")) as { notes: unknown[]; orders: unknown[] }) : { notes: [], orders: [] };
const wait = {}; // gas estimated; the deployer sends in big blocks
await (await usdc.connect(w).getFunction("approve")(HYPEREVM.PoolV2H, 2n * amount, wait)).wait(1, 300_000);
for (let i = 0; i < 2; i++) {
  const label = BigInt(await pool.getFunction("depositLabel")(owner.address));
  const blinding = BigInt(hexlify(randomBytes(31)));
  const commitment = noteV2(NOTE_KIND.Margin, BigInt(HYPEREVM.usdc), amount, 0n, desk.owner, blinding, label);
  const { proof } = await prove(circuit, { owner: desk.owner, blinding, commitment, kind: NOTE_KIND.Margin, asset: BigInt(HYPEREVM.usdc), amount, label } as never, 8);
  const r = await (await pool.getFunction("deposit")(NOTE_KIND.Margin, HYPEREVM.usdc, amount, hex(commitment), proof, wait)).wait(1, 300_000);
  if (r?.status !== 1) throw new Error("the deposit reverted");
  const note: OwnedNote = { kind: "Margin", asset: BigInt(HYPEREVM.usdc), amount, aux: 0n, blinding, label, leaf: -1 };
  saved.notes.push(note);
  // saved after each deposit, so a failure later loses no note (bigints as "123n", as the keeper reads them)
  writeFileSync(FILE, JSON.stringify(saved, (_, v) => (typeof v === "bigint" ? `${v}n` : v), 1));
  console.log(`deposited note ${i + 1} of 2 ($${usd}) for the desk account: ${r.hash}`);
}
console.log(`saved to ${FILE}: restart the keeper (run-perps.ps1) to load it`);
