// The live checks behind /verify, shared with scripts/verify-live.ts so a browser and a terminal run exactly the same
// code: the sealing key the site serves, the public commit of its build, the owners and timelock, the Safe, the prints,
// and the seven proof verifiers' keys against the published circuits. Each reads the site's public API and Elysium's
// public RPC only; nothing is asserted by the server alone.
import { Contract, JsonRpcProvider } from "ethers";
import { DEPLOYMENT, addressUrl } from "@/lib/luminary-config";
import { sealingKey, sealingLabel } from "@/lib/sealing";

export type Check = { label: string; value: string; ok: boolean | null; how: string; link?: string };

export const PUBLIC_REPO = "https://github.com/LuminaryHype/Luminary-stack";
const PUBLIC_API = "https://api.github.com/repos/LuminaryHype/Luminary-stack";

const json = async <T,>(url: string) => (await (await fetch(url)).json()) as T;

export async function sealingCheck(base = ""): Promise<Check> {
  const res = await json<{ data?: { sealPublic?: string } }>(`${base}/api/pool`);
  const served = res.data?.sealPublic ?? "(none)";
  const ok = served.toLowerCase() === sealingKey().toLowerCase();
  return {
    label: "The key orders are sealed to",
    value: ok ? `${sealingLabel()}: ${sealingKey()}` : `The server sends ${served}, the published key is ${sealingKey()}`,
    ok,
    how: "The key the server sends (/api/pool, sealPublic) against src/lib/committee.json, built into this app. Your browser refuses to seal an order when they differ.",
    link: `${PUBLIC_REPO}/blob/main/src/lib/committee.json`,
  };
}

/** True if `pub` is on the public repository's main branch and its message has the line "Source commit: <build>"; null
 * when GitHub cannot be reached. */
async function publicCommitNames(pub: string, build: string): Promise<boolean | null> {
  try {
    const [c, cmp] = await Promise.all([
      json<{ sha?: string; commit?: { message?: string } }>(`${PUBLIC_API}/commits/${encodeURIComponent(pub)}`),
      json<{ status?: string }>(`${PUBLIC_API}/compare/main...${encodeURIComponent(pub)}`),
    ]);
    if (c.sha === undefined || cmp.status === undefined) return null; // rate-limited or unreachable
    const onMain = cmp.status === "identical" || cmp.status === "behind";
    return c.sha.toLowerCase() === pub.toLowerCase() && onMain && new RegExp(`^Source commit: ${build}$`, "m").test(c.commit?.message ?? "");
  } catch {
    return null;
  }
}

export async function buildCheck(base = ""): Promise<Check> {
  const res = await json<{ data?: { build?: { commit?: string; publicCommit?: string | null; contractsTag?: string } } }>(`${base}/api/status`);
  const b = res.data?.build;
  const pub = b?.publicCommit;
  // the public commit must be on the public repository's main branch (a commit pushed to a fork is also served under
  // this repository's API, so reachability from main is checked) and its message must name this build as its source
  const sha = /^[0-9a-f]{40}$/i;
  const names = !pub ? false : !sha.test(pub) || !sha.test(b?.commit ?? "") ? false : await publicCommitNames(pub, b!.commit!);
  return {
    label: "The app you are using is public",
    value: !pub
      ? `Build ${b?.commit?.slice(0, 7) ?? "?"} has no public commit yet`
      : `Build ${b?.commit?.slice(0, 7)} is public commit ${pub.slice(0, 7)} (contracts tag ${b?.contractsTag})${names === false ? ", but that is not a commit on the public main branch naming this build" : names === null ? ", not confirmed: GitHub could not be reached (try again)" : ""}`,
    ok: names === true, // fails closed: unconfirmed is not a pass
    how: "/api/status names the commit this deployment was built from and the public commit that carries it; that commit, read from GitHub, must be on the public main branch and say \"Source commit: …\" with the same build.",
    link: pub ? `${PUBLIC_REPO}/commit/${pub}` : PUBLIC_REPO,
  };
}

export async function chainChecks(rpcUrl: string): Promise<Check[]> {
  const d = DEPLOYMENT!;
  const rpc = new JsonRpcProvider(rpcUrl, Number(d.chainId), { staticNetwork: true });
  const owned = (a: string) => new Contract(a, ["function owner() view returns (address)"], rpc).getFunction("owner")() as Promise<string>;
  const timelock = new Contract(d.owner, ["function getMinDelay() view returns (uint256)"], rpc);
  const safe = new Contract(d.safe, ["function getThreshold() view returns (uint256)", "function getOwners() view returns (address[])"], rpc);
  const prints = new Contract(d.PrintRegistry, ["function count() view returns (uint256)"], rpc);
  const [poolOwner, gateOwner, delay, threshold, owners, printCount] = await Promise.all([
    owned(d.AuctionPool),
    owned(d.ScreeningGate),
    timelock.getFunction("getMinDelay")() as Promise<bigint>,
    safe.getFunction("getThreshold")() as Promise<bigint>,
    safe.getFunction("getOwners")() as Promise<string[]>,
    prints.getFunction("count")() as Promise<bigint>,
  ]);
  const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  return [
    {
      label: "The pool and the screening gate are owned by the timelock",
      value: `AuctionPool.owner() = ${poolOwner}, ScreeningGate.owner() = ${gateOwner}`,
      ok: same(poolOwner, d.owner) && same(gateOwner, d.owner),
      how: "owner() of each contract, read from Elysium, against the timelock in contracts/deployments/99901.json.",
      link: addressUrl(d.owner),
    },
    {
      label: "Every owner action waits 48 hours in public",
      value: `TimelockController.getMinDelay() = ${Number(delay) / 3600} hours`,
      ok: delay >= 172_800n,
      how: "getMinDelay() of the timelock: any change to the pool is visible on chain for this long before it can run.",
      link: addressUrl(d.owner),
    },
    {
      label: "The timelock's proposer is a multi-signature Safe",
      value: `${threshold} of ${owners.length} signers`,
      ok: threshold >= 2n,
      how: "getThreshold() and getOwners() of the Safe.",
      link: addressUrl(d.safe),
    },
    {
      label: "Auctions settled on chain (prints)",
      value: `${printCount} print${printCount === 1n ? "" : "s"} on the public tape`,
      ok: null,
      how: "PrintRegistry.count(): one print per settled auction. Each print's clearing proof can be re-verified at /auction/<id>; /stats counts every deposit, order and settlement from the chain logs.",
      link: "/stats",
    },
  ];
}

/** The seven proof verifiers: which circuit each checks, and where the chain names it. */
export const VERIFIERS = [
  { circuit: "deposit", what: "deposits", on: "AuctionPool", getter: "depositVerifier" },
  { circuit: "transact", what: "private sends, withdrawals and ragequits", on: "AuctionPool", getter: "transactVerifier" },
  { circuit: "order_validity", what: "sealed orders", on: "AuctionPool", getter: "orderVerifier" },
  { circuit: "reclaim", what: "cancels and reclaims", on: "AuctionPool", getter: "reclaimVerifier" },
  { circuit: "tree_update", what: "the note tree", on: "AuctionPool", getter: "treeVerifier" },
  { circuit: "auction_clear", what: "auction settlements", on: "AuctionPool", getter: "clearVerifier" },
  { circuit: "rfq_cross", what: "RFQ blocks", on: "RfqDesk", getter: "rfqVerifier" },
] as const;

/** For each verifier: the key bb.js derives from the published circuit must be the one in the deployed verifier's code.
 * Loads bb.js and the seven circuits (several MB). */
export async function verifierChecks(rpcUrl: string): Promise<Check[]> {
  const d = DEPLOYMENT!;
  const rpc = new JsonRpcProvider(rpcUrl, Number(d.chainId), { staticNetwork: true });
  const { verificationKeyOf, keyInCode } = await import("@/shielded/verify-clearing");
  const out: Check[] = [];
  for (const v of VERIFIERS) {
    const address = (await new Contract(d[v.on], [`function ${v.getter}() view returns (address)`], rpc).getFunction(v.getter)()) as string;
    const [code, vk] = await Promise.all([rpc.getCode(address), verificationKeyOf(v.circuit)]);
    const ok = keyInCode(vk, code);
    out.push({
      label: `Verifier for ${v.what} (${v.circuit})`,
      value: ok ? `${address}: its code holds the key of the published circuit` : `${address}: its code does NOT hold the key of src/shielded/circuits/${v.circuit}.json`,
      ok,
      how: `${v.on}.${v.getter}(), read from Elysium; the key is derived in place from the published circuit with bb.js and must be the constants the verifier's code pushes, in order (PostDeployCheck.s.sol compares the whole code byte for byte).`,
      link: addressUrl(address),
    });
  }
  return out;
}
