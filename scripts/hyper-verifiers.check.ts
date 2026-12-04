// RPC=<url> bun scripts/hyper-verifiers.check.ts: the HyperEVM builds of the V2 verifiers (contracts/src/v2/verifiers-h,
// circuits_v2/hyper-verifiers.py) against the generated ones, on every proof fixture in contracts/test/v2/fixtures, by
// eth_call with a state override (nothing is deployed; libraries are linked at override addresses): for every fixture and
// every verifier both builds must give the same answer, every proof a generated verifier accepts the HyperEVM build
// accepts too, and a tampered copy is refused by both. Default RPC: the local chain (forge build first).
import { readFileSync } from "node:fs";
import { Interface, JsonRpcProvider, hexlify } from "ethers";
const p = new JsonRpcProvider(process.env["RPC"] ?? "http://127.0.0.1:8545", undefined, {
  staticNetwork: true,
});
const V = new Interface([
  "function verify(bytes proof, bytes32[] publicInputs) view returns (bool)",
]);
const F = "contracts/test/v2/fixtures";
const OUT = "contracts/out";
const GAS = "0x3938700"; // 60M
const inputsOf = (dir: string) => {
  const b = readFileSync(`${F}/${dir}/public_inputs`);
  return Array.from({ length: b.length / 32 }, (_, i) => hexlify(b.subarray(i * 32, i * 32 + 32)));
};
const art = (file: string, c: string) =>
  JSON.parse(readFileSync(`${OUT}/${file}/${c}.json`, "utf8"));
const deployCode = async (creation: string) =>
  p.send("eth_call", [{ data: creation, gas: GAS }, "latest"]) as Promise<string>;

/** The verifier in `file` and its libraries as a state override, the verifier at `at`. */
async function overrideFor(file: string, at: string) {
  const v = art(file, "HonkVerifier");
  let creation: string = v.bytecode.object;
  const ov: Record<string, { code: string }> = {};
  let n = 0;
  for (const [, libs] of Object.entries(
    v.bytecode.linkReferences as Record<
      string,
      Record<string, { start: number; length: number }[]>
    >,
  )) {
    for (const [lib, refs] of Object.entries(libs)) {
      const addr = "0x00000000000000000000000000000000000cab" + String(++n).padStart(2, "0");
      ov[addr] = { code: await deployCode(art(file, lib).bytecode.object) };
      for (const r of refs)
        creation =
          creation.slice(0, 2 + r.start * 2) +
          addr.slice(2).toLowerCase() +
          creation.slice(2 + (r.start + r.length) * 2);
    }
  }
  ov[at] = { code: await deployCode(creation) };
  return ov;
}

const A = "0x00000000000000000000000000000000000c0de2";
import { readdirSync, existsSync } from "node:fs";
const dirs = readdirSync(F).filter(
  (d) => existsSync(`${F}/${d}/proof`) && existsSync(`${F}/${d}/public_inputs`),
);
const names = readdirSync("contracts/src/v2/verifiers").map((f) => f.replace(".sol", ""));
const call = async (ov: object, data: string) => {
  try {
    return String(
      V.decodeFunctionResult(
        "verify",
        await p.send("eth_call", [{ to: A, data, gas: GAS }, "latest", ov]),
      )[0],
    );
  } catch {
    return "reverted";
  }
};
const ovs: Record<string, [object, object]> = {};
for (const n of names)
  ovs[n] = [await overrideFor(`${n}.sol`, A), await overrideFor(`${n}H.sol`, A)];
let pairs = 0,
  bad = 0;
for (const d of dirs) {
  const proof = readFileSync(`${F}/${d}/proof`);
  const data = V.encodeFunctionData("verify", [hexlify(proof), inputsOf(d)]);
  const t = Buffer.from(proof);
  t[200] ^= 4;
  const tData = V.encodeFunctionData("verify", [hexlify(t), inputsOf(d)]);
  for (const n of names) {
    const [o, h] = ovs[n]!;
    const a = await call(o, data),
      b = await call(h, data);
    if (a !== b) {
      bad++;
      console.log(`MISMATCH ${n} on ${d}: generated ${a}, HyperEVM build ${b}`);
    }
    if (a === "true") {
      pairs++;
      const ta = await call(o, tData),
        tb = await call(h, tData);
      console.log(`${d.padEnd(16)} ${n.padEnd(26)} valid: ${a}/${b}  tampered: ${ta}/${tb}`);
      if (tb === "true" || ta === "true") {
        bad++;
        console.log("TAMPERED ACCEPTED");
      }
    }
  }
}
console.log(`${pairs} proof/verifier pairs accepted by both; ${bad} disagreements`);
if (bad) process.exit(1);
