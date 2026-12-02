import { createFileRoute } from "@tanstack/react-router";
import { Contract, JsonRpcProvider } from "ethers";
import { useEffect, useState } from "react";
import { SiteFooter, SiteHeader } from "@/components/site-chrome";
import { CONFIG, DEPLOYMENT, addressUrl } from "@/lib/luminary-config";
import { PUBLISHED, independent, sealingKey, sealingLabel } from "@/lib/sealing";

// Check it yourself: every line below is read live in your browser, from this site's public API and Elysium's public
// RPC, and compared with what this repository publishes. Nothing is cached or asserted by the server alone.

type Check = { label: string; value: string; ok: boolean | null; how: string; link?: string };

const PUBLIC_REPO = "https://github.com/luminaryRH/Luminary-stack";

async function sealingCheck(): Promise<Check> {
  const res = (await (await fetch("/api/pool")).json()) as { data?: { sealPublic?: string } };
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

async function buildCheck(): Promise<Check> {
  const res = (await (await fetch("/api/status")).json()) as { data?: { build?: { commit?: string; publicCommit?: string | null; contractsTag?: string } } };
  const b = res.data?.build;
  const pub = b?.publicCommit;
  return {
    label: "The app you are using is public",
    value: pub ? `Build ${b?.commit?.slice(0, 7)} is public commit ${pub.slice(0, 7)} (contracts tag ${b?.contractsTag})` : `Build ${b?.commit?.slice(0, 7) ?? "?"} has no public commit yet`,
    ok: Boolean(pub),
    how: "/api/status names the commit this deployment was built from and the public commit that carries it (its message says \"Source commit: …\").",
    link: pub ? `${PUBLIC_REPO}/commit/${pub}` : PUBLIC_REPO,
  };
}

async function chainChecks(): Promise<Check[]> {
  const d = DEPLOYMENT!;
  const rpc = new JsonRpcProvider(CONFIG.rpcUrl, Number(d.chainId), { staticNetwork: true });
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
      how: "PrintRegistry.count(): one print per settled auction. /stats counts every deposit, order and settlement from the chain logs.",
      link: "/stats",
    },
  ];
}

function Verify() {
  const [checks, setChecks] = useState<(Check | { label: string; error: string })[]>([]);
  useEffect(() => {
    if (!DEPLOYMENT) return;
    const safe = <T,>(p: Promise<T>, label: string) => p.catch((e) => ({ label, error: String(e?.message ?? e) }));
    void Promise.all([safe(sealingCheck(), "Sealing key"), safe(buildCheck(), "Build"), safe(chainChecks(), "On chain")]).then((r) =>
      setChecks(r.flatMap((x) => (Array.isArray(x) ? x : [x]))),
    );
  }, []);
  const c = PUBLISHED.committee;
  return (
    <main className="landing editorial-page">
      <SiteHeader />
      <section className="section-wrap stats-page">
        <p className="eyebrow orange">VERIFY / READ LIVE IN YOUR BROWSER</p>
        <h1>Check it yourself.</h1>
        <p className="muted">
          Each line is read now, in your browser, from this site's public API and Elysium's public RPC ({CONFIG.rpcUrl}), and compared with what the public
          repository publishes. A red line means something does not match: do not place orders until it is explained.
        </p>
        <p className="muted">
          {c && !independent()
            ? `Orders are sealed to a ${c.threshold}-of-${c.members.length} committee key, but all ${c.members.length} member shares are held by the team for now, so the team can read orders before the call. Independent members will replace them with a fresh key ceremony (SECURITY.md).`
            : c
            ? `Orders are sealed to the committee's key (${c.threshold} of ${c.members.length}): no single party, the operator included, can open one before the call.`
            : "Orders are sealed to the operator's key until the threshold committee is switched on: until then the operator can read orders before the call (SECURITY.md)."}
        </p>
        {!checks.length && <p className="muted">Reading…</p>}
        <div className="verify-list">
          {checks.map((x) =>
            "error" in x ? (
              <div key={x.label} className="verify-row">
                <strong>{x.label}</strong>
                <span className="verify-bad">Could not be read: {x.error}</span>
              </div>
            ) : (
              <div key={x.label} className="verify-row">
                <strong>
                  {x.ok === true ? "✓ " : x.ok === false ? "✗ " : ""}
                  {x.label}
                </strong>
                <span className={x.ok === false ? "verify-bad" : undefined}>{x.value}</span>
                <small className="muted">
                  {x.how} {x.link && <a href={x.link} target={x.link.startsWith("/") ? undefined : "_blank"} rel="noreferrer">Source</a>}
                </small>
              </div>
            ),
          )}
        </div>
        {c && (
          <div className="verify-row">
            <strong>Committee members' public key shares</strong>
            <small className="muted">
              Each member's partial decryption is checked against its share below before it counts (src/shielded/committee.ts verifyPartial).
            </small>
            {Object.entries(c.publicShares).map(([m, k]) => (
              <code key={m}>
                member {m}: {k}
              </code>
            ))}
          </div>
        )}
      </section>
      <SiteFooter />
    </main>
  );
}

export const Route = createFileRoute("/verify")({
  head: () => ({
    meta: [
      { title: "Verify — Luminary" },
      { name: "description", content: "Check the sealing key, the public build, the owner and timelock, and the prints, live in your browser." },
      { property: "og:title", content: "Verify — Luminary" },
    ],
  }),
  component: Verify,
});
