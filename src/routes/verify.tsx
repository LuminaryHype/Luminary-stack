import { createFileRoute } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { SiteFooter, SiteHeader } from "@/components/site-chrome";
import { buildCheck, chainChecks, sealingCheck, verifierChecks, type Check } from "@/lib/live-checks";
import { CONFIG, DEPLOYMENT } from "@/lib/luminary-config";
import { PUBLISHED, independent } from "@/lib/sealing";

// Check it yourself: every line below is read live in your browser, from this site's public API and Elysium's public
// RPC, and compared with what this repository publishes. Nothing is cached or asserted by the server alone. The same
// checks run from a terminal with scripts/verify-live.ts (src/lib/live-checks.ts).

function Row({ x }: { x: Check | { label: string; error: string } }) {
  return "error" in x ? (
    <div className="verify-row">
      <strong>{x.label}</strong>
      <span className="verify-bad">Could not be read: {x.error}</span>
    </div>
  ) : (
    <div className="verify-row">
      <strong>
        {x.ok === true ? "✓ " : x.ok === false ? "✗ " : ""}
        {x.label}
      </strong>
      <span className={x.ok === false ? "verify-bad" : undefined}>{x.value}</span>
      <small className="muted">
        {x.how} {x.link && <a href={x.link} target={x.link.startsWith("/") ? undefined : "_blank"} rel="noreferrer">Source</a>}
      </small>
    </div>
  );
}

function Verify() {
  const [checks, setChecks] = useState<(Check | { label: string; error: string })[]>([]);
  useEffect(() => {
    if (!DEPLOYMENT) return;
    const safe = <T,>(p: Promise<T>, label: string) => p.catch((e) => ({ label, error: String(e?.message ?? e) }));
    void Promise.all([safe(sealingCheck(), "Sealing key"), safe(buildCheck(), "Build"), safe(chainChecks(CONFIG.rpcUrl), "On chain")]).then((r) =>
      setChecks(r.flatMap((x) => (Array.isArray(x) ? x : [x]))),
    );
  }, []);
  const [keys, setKeys] = useState<(Check | { label: string; error: string })[] | "running" | null>(null);
  const runKeys = () => {
    setKeys("running");
    verifierChecks(CONFIG.rpcUrl).then(setKeys, (e) => setKeys([{ label: "Proof verifiers", error: String(e?.message ?? e) }]));
  };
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
          {checks.map((x) => (
            <Row key={x.label} x={x} />
          ))}
        </div>
        <div className="verify-row">
          <strong>The seven proof verifiers</strong>
          <small className="muted">
            Every proof the pool accepts is checked by one of seven verifier contracts. This derives each one's key, in your browser with bb.js, from
            the circuit this repository publishes, and checks the deployed verifier's code holds exactly that key: the circuits you can read are the
            ones the chain enforces. It downloads bb.js and the seven circuits (several MB) and takes about a minute.
          </small>
          {keys === null && (
            <span>
              <button type="button" className="exit-link" onClick={runKeys}>
                Check the seven verifiers
              </button>
            </span>
          )}
          {keys === "running" && <span className="muted">Deriving the keys…</span>}
        </div>
        {Array.isArray(keys) && (
          <div className="verify-list">
            {keys.map((x) => (
              <Row key={x.label} x={x} />
            ))}
          </div>
        )}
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
      { name: "description", content: "Check the sealing key, the public build, the owner and timelock, the prints and the seven proof verifiers, live in your browser." },
      { property: "og:title", content: "Verify — Luminary" },
    ],
  }),
  component: Verify,
});
