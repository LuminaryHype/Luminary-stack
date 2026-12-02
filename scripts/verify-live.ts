// bun scripts/verify-live.ts [--site https://useluminaries.com] [--rpc <your own Elysium RPC>]
// The /verify page's checks, run from outside the site: the same code (src/lib/live-checks.ts) against the site's public
// API and an Elysium RPC of your choice, plus every print's clearing proof re-verified with bb.js against inputs
// rebuilt from the chain (src/shielded/verify-clearing.ts). Exits 1 if anything does not match.
import { JsonRpcProvider } from "ethers";
import { buildCheck, chainChecks, sealingCheck, verifierChecks, type Check } from "../src/lib/live-checks";
import { CONFIG, DEPLOYMENT } from "../src/lib/luminary-config";
import { leftOutSlots, readSettlement, verifyProof } from "../src/shielded/verify-clearing";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const site = (arg("site") ?? "https://useluminaries.com").replace(/\/$/, "");
const rpcUrl = arg("rpc") ?? CONFIG.rpcUrl;
if (!DEPLOYMENT) throw new Error("no deployment");

let failed = 0;
const show = (c: Check) => {
  if (c.ok === false) failed++;
  console.log(`${c.ok === true ? "✓" : c.ok === false ? "✗" : "·"} ${c.label}\n    ${c.value}`);
};
const section = async (title: string, run: () => Promise<Check | Check[]>) => {
  console.log(`\n${title}`);
  try {
    const r = await run();
    (Array.isArray(r) ? r : [r]).forEach(show);
  } catch (e) {
    failed++;
    console.log(`✗ could not be read: ${(e as Error)?.message ?? e}`);
  }
};

console.log(`verify-live: ${site}, RPC ${rpcUrl}`);
await section("Sealing key", () => sealingCheck(site));
await section("Build", () => buildCheck(site));
await section("On chain", () => chainChecks(rpcUrl));
await section("Proof verifiers", () => verifierChecks(rpcUrl));
await section("Prints: each clearing proof re-verified", async () => {
  const prints = (await (await fetch(`${site}/api/prints?limit=500`)).json()) as { data?: { prints?: { auctionId: number }[] }; prints?: { auctionId: number }[] };
  const ids = (prints.data?.prints ?? prints.prints ?? []).map((p) => p.auctionId);
  const rpc = new JsonRpcProvider(rpcUrl, undefined, { staticNetwork: true });
  const out: Check[] = [];
  for (const id of ids) {
    const s = await readSettlement(rpcUrl, DEPLOYMENT!.AuctionPool, id, DEPLOYMENT!.deployBlock, DEPLOYMENT!.RfqDesk);
    if (!s) {
      out.push({ label: `Auction #${id}`, value: "printed, but no settlement transaction found to re-verify", ok: false, how: "" });
      continue;
    }
    const check = await verifyProof(s.circuit, s.proof, s.inputs, await rpc.getCode(s.verifier));
    const what = s.kind === "clear" ? `${leftOutSlots(s.source.list, s.source.clearing.excluded).length} order(s) left out` : "RFQ block";
    out.push({
      label: `Auction #${id}`,
      value: `${check.ok ? "proof verifies" : "proof does NOT verify"}, key ${check.vkInVerifier ? "matches" : "does NOT match"} the verifier, ${what} (tx ${s.txHash})`,
      ok: check.ok && check.vkInVerifier === true,
      how: "",
    });
  }
  if (!ids.length) out.push({ label: "No prints yet", value: "nothing settled on chain to re-verify", ok: null, how: "" });
  return out;
});

console.log(failed ? `\nverify-live: ${failed} check(s) FAILED` : "\nverify-live: everything matches");
process.exit(failed ? 1 : 0);
