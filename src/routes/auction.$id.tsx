import { createFileRoute } from "@tanstack/react-router";
import { JsonRpcProvider, formatUnits } from "ethers";
import { useEffect, useState } from "react";
import { SiteFooter, SiteHeader } from "@/components/site-chrome";
import { CONFIG, DEPLOYMENT, addressUrl, txUrl } from "@/lib/luminary-config";
import { leftOutSlots, readSettlement, verifyProof, type Check, type Settlement } from "@/shielded/verify-clearing";

// One auction's settlement, and "Verify in my browser": the proof is re-checked here with bb.js against inputs rebuilt
// from the chain alone (src/shielded/verify-clearing.ts). Nothing on this page comes from our server.

const PUBLIC_REPO = "https://github.com/LuminaryHype/Luminary-stack";

const symbolOf = (address: string) =>
  Object.entries(DEPLOYMENT?.tokens ?? {}).find(([, t]) => t.toLowerCase() === address.toLowerCase())?.[0] ?? address.slice(0, 10);

/** Fairness watch: which orders this settlement left out, read from its own calldata. */
function FairnessRow({ list, excluded }: { list: string[]; excluded: bigint }) {
  const orders = list.filter((x) => BigInt(x) !== 0n).length;
  const out = leftOutSlots(list, excluded);
  return (
    <div className="verify-row">
      <strong>{out.length ? "✗ " : "✓ "}Orders left out</strong>
      <span className={out.length ? "verify-bad" : undefined}>
        {out.length
          ? `${out.length} of ${orders} orders left out (slot${out.length > 1 ? "s" : ""} ${out.join(", ")}). They cleared to nothing and their owners can reclaim their locks.`
          : `None: all ${orders} orders went through the clearing proof.`}
      </span>
      <small className="muted">
        A settlement may leave out an order whose sealed copy does not open; the operator chooses which, so every left-out order is shown here and on
        /stats (SECURITY.md, accepted risk 11). An owner whose order was left out sees it in the dashboard, with Reclaim.
      </small>
    </div>
  );
}

function AuctionPage() {
  const { id } = Route.useParams();
  const n = Number(id);
  const [s, setS] = useState<Settlement | null | undefined>(undefined);
  const [error, setError] = useState("");
  const [check, setCheck] = useState<Check | "running" | null>(null);
  const [checkError, setCheckError] = useState("");
  const [showInputs, setShowInputs] = useState(false);

  useEffect(() => {
    if (!DEPLOYMENT || !Number.isInteger(n) || n < 0) return setError("Not an auction number.");
    setS(undefined);
    setCheck(null);
    readSettlement(CONFIG.rpcUrl, DEPLOYMENT.AuctionPool, n, DEPLOYMENT.deployBlock, DEPLOYMENT.RfqDesk).then(setS, (e) => setError(String(e?.message ?? e)));
  }, [n]);

  const run = async () => {
    if (!s) return;
    setCheck("running");
    setCheckError("");
    try {
      const code = await new JsonRpcProvider(CONFIG.rpcUrl, undefined, { staticNetwork: true }).getCode(s.verifier);
      setCheck(await verifyProof(s.circuit, s.proof, s.inputs, code));
    } catch (e) {
      setCheck(null);
      setCheckError(String((e as Error)?.message ?? e));
    }
  };

  const c = s?.source;
  return (
    <main className="landing editorial-page">
      <SiteHeader />
      <section className="section-wrap stats-page">
        <p className="eyebrow orange">AUCTION #{id} / VERIFY IT YOURSELF</p>
        <h1>Auction #{id}</h1>
        <p className="muted">
          Read in your browser from Elysium's public RPC ({CONFIG.rpcUrl}). The clearing proof comes from the settlement transaction's calldata; its
          public inputs are rebuilt from the pool's storage at the block before, exactly as the contract builds them; and the button below re-runs the
          proof's verifier here, with bb.js, against the published circuit.
        </p>
        {error && <p className="verify-bad">{error}</p>}
        {!error && s === undefined && <p className="muted">Reading the chain…</p>}
        {s === null && (
          <p className="muted">
            No settlement found for this auction: it has not settled yet, or it was voided.
          </p>
        )}
        {s && c && (
          <>
            <div className="verify-list">
              {s.kind === "clear" ? (
                <>
                  <div className="verify-row">
                    <strong>Clearing</strong>
                    <span>
                      {symbolOf(s.source.asset)} at ${formatUnits(s.source.clearing.pStar, 6)}, {formatUnits(s.source.clearing.crossedQty, 6)} crossed. Reference $
                      {formatUnits(s.source.refUsd, 6)}, band ±{Number(s.source.capBps) / 100}%, fee {Number(s.source.feeBps) / 100}%.
                    </span>
                  </div>
                  <FairnessRow list={s.source.list} excluded={s.source.clearing.excluded} />
                </>
              ) : (
                <div className="verify-row">
                  <strong>RFQ block</strong>
                  <span>
                    {s.source.crossedQty > 0n
                      ? `${symbolOf(s.source.asset)}: ${formatUnits(s.source.crossedQty, 6)} crossed whole at the pinned reference, $${formatUnits(s.source.refUsd, 6)}, fee ${Number(s.source.feeBps) / 100}%.`
                      : `${symbolOf(s.source.asset)}: the two sides did not match, so both were refunded in full.`}
                  </span>
                  <small className="muted">
                    An RFQ block has two agreed orders and no price discovery: it crosses whole at the reference or refunds both (circuits/rfq_cross).
                  </small>
                </div>
              )}
              <div className="verify-row">
                <strong>Settlement transaction</strong>
                <span>
                  <a href={txUrl(s.txHash)} target="_blank" rel="noreferrer">
                    {s.txHash}
                  </a>{" "}
                  (block {s.block})
                </span>
              </div>
              <div className="verify-row">
                <strong>Proof</strong>
                <span>
                  {(s.proof.length - 2) / 2} bytes, {s.inputs.length} public inputs, {c.list.filter((x) => BigInt(x) !== 0n).length} orders. On chain it was checked by{" "}
                  <a href={addressUrl(s.verifier)} target="_blank" rel="noreferrer">
                    {s.verifier}
                  </a>
                  .
                </span>
                <small className="muted">
                  <button type="button" className="exit-link" onClick={() => setShowInputs(!showInputs)}>
                    {showInputs ? "Hide" : "Show"} the public inputs
                  </button>
                </small>
                {showInputs && (
                  <code style={{ whiteSpace: "pre-wrap" }}>{s.inputs.map((x, i) => `${String(i).padStart(3, " ")}  ${x}`).join("\n")}</code>
                )}
              </div>
              <div className="verify-row">
                <strong>
                  {check && check !== "running" ? (check.ok && check.vkInVerifier ? "✓ " : "✗ ") : ""}
                  Verify in my browser
                </strong>
                {check === null && (
                  <span>
                    <button type="button" className="exit-link" onClick={run}>
                      Verify in my browser
                    </button>{" "}
                    <small className="muted">Downloads the prover library and the circuit (a few MB); verifying takes a few seconds.</small>
                  </span>
                )}
                {check === "running" && <span className="muted">Verifying…</span>}
                {check && check !== "running" && (
                  <>
                    <span className={check.ok ? undefined : "verify-bad"}>
                      {check.ok
                        ? `The proof verifies against the inputs rebuilt from the chain (${(check.ms / 1000).toFixed(1)} s). ${s.kind === "clear" ? "This clearing price is the one the proof binds." : "This block's outcome is the one the proof binds."}`
                        : "The proof does NOT verify against the inputs rebuilt from the chain."}
                    </span>
                    <span className={check.vkInVerifier ? undefined : "verify-bad"}>
                      {check.vkInVerifier
                        ? `Verification key ${check.vkHash.slice(0, 18)}…: every word of it is a constant in the deployed verifier's code, so this check uses the key the chain uses.`
                        : `Verification key ${check.vkHash.slice(0, 18)}… is NOT in the deployed verifier's code.`}
                    </span>
                  </>
                )}
                {checkError && <span className="verify-bad">Could not verify: {checkError}</span>}
                <small className="muted">
                  The circuit is src/shielded/circuits/{s.circuit}.json and the input rebuild is src/shielded/verify-clearing.ts.{" "}
                  <a href={`${PUBLIC_REPO}/blob/main/src/shielded/verify-clearing.ts`} target="_blank" rel="noreferrer">
                    Source
                  </a>
                </small>
              </div>
            </div>
          </>
        )}
      </section>
      <SiteFooter />
    </main>
  );
}

export const Route = createFileRoute("/auction/$id")({
  head: ({ params }) => ({
    meta: [
      { title: `Auction #${params.id} — Luminary` },
      { name: "description", content: "One auction's settlement, with its clearing proof re-verified in your browser." },
      { property: "og:title", content: `Auction #${params.id} — Luminary` },
    ],
  }),
  component: AuctionPage,
});
