import { createFileRoute } from "@tanstack/react-router";
import { getAddress } from "ethers";
import { useCallback, useEffect, useState } from "react";
import { SiteFooter, SiteHeader } from "@/components/site-chrome";
import { CONFIG, LUMI } from "@/lib/luminary-config";
import { injectedWallet } from "@/lib/luminary-client";
import { type Proposal, voteMessage } from "@/lib/proposals";

// Advisory LUMI votes: proposals with live tallies from /api/votes, and a vote signed in the browser wallet (no
// transaction). The weight is the wallet's LUMI at each proposal's snapshot block. Votes and their wallets are public.

type Tallied = Proposal & { open: boolean; tally: { choice: string; weight: string; voters: number; teamWeight: string; teamVoters: number }[] };
const fmt = (n: number) => n.toLocaleString("en", { maximumFractionDigits: 0 });
const day = (iso: string) => new Date(iso).toISOString().slice(0, 16).replace("T", " ") + " UTC";

function Vote() {
  const [proposals, setProposals] = useState<Tallied[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [wallet, setWallet] = useState<string | null>(null);
  const [status, setStatus] = useState<Record<string, string>>({});

  const load = useCallback(async () => {
    try {
      const body = (await (await fetch("/api/votes")).json()) as { ok: boolean; data: { proposals: Tallied[] }; error?: string };
      if (!body.ok) throw new Error(body.error);
      setProposals(body.data.proposals);
    } catch (e) {
      setError(String((e as Error)?.message ?? e));
    }
  }, []);
  useEffect(() => void load(), [load]);

  async function connect() {
    const eth = injectedWallet();
    if (!eth) return setError("No browser wallet found. Install MetaMask or another wallet, then reload.");
    const [a] = (await eth.request({ method: "eth_requestAccounts" })) as string[];
    setWallet(a ? getAddress(a) : null);
  }

  async function cast(p: Tallied, choice: string) {
    const eth = injectedWallet();
    if (!eth || !wallet) return;
    const say = (s: string) => setStatus((m) => ({ ...m, [p.id]: s }));
    try {
      say("Sign the vote in your wallet. It is free and sends no transaction.");
      const issued = new Date().toISOString();
      const message = voteMessage({ proposal: p.id, choice, wallet, issued });
      const hex = "0x" + Array.from(new TextEncoder().encode(message), (b) => b.toString(16).padStart(2, "0")).join("");
      const signature = (await eth.request({ method: "personal_sign", params: [hex, wallet] })) as string;
      say("Counting your LUMI at the snapshot…");
      const res = (await (await fetch("/api/votes", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ proposal: p.id, choice, wallet, issued, signature }) })).json()) as {
        ok: boolean;
        data?: { weight: string };
        error?: string;
      };
      if (!res.ok) throw new Error(res.error);
      say(`Counted: "${choice}" with ${fmt(Number(res.data!.weight))} LUMI. You can change it until the vote closes.`);
      await load();
    } catch (e) {
      say(String((e as Error)?.message ?? e));
    }
  }

  return (
    <main className="landing editorial-page">
      <SiteHeader />
      <div className="section-wrap docs-page vote-page">
        <p className="eyebrow orange">LUMI · ADVISORY VOTES</p>
        <h1>Have a say.</h1>
        <p className="muted">
          LUMI holders vote on what the team builds and changes next. Each vote is signed in your wallet (no transaction) and weighed by the LUMI the
          wallet held at the proposal's snapshot block, so tokens moved later cannot vote twice.
        </p>
        <p className="docs-note">
          These votes are <strong>advisory</strong>. Every protocol change is still proposed by the Safe and runs only after the 48-hour timelock. Votes,
          and the wallets that cast them, are public: anyone can download the signed receipts and re-check the tally. Weight from the team's own
          wallets (the list on <a href="/stats">/stats</a>) is shown apart under each choice.
        </p>
        <div className="vote-wallet">
          {wallet ? (
            <span>
              Voting as <code>{wallet}</code>
            </span>
          ) : (
            <button className="primary-action" onClick={() => void connect()}>
              Connect wallet to vote
            </button>
          )}
          {LUMI && (
            <a href={`${CONFIG.explorer}/address/${LUMI.address}`} target="_blank" rel="noreferrer">
              LUMI {LUMI.address.slice(0, 8)}…{LUMI.address.slice(-6)} ↗
            </a>
          )}
        </div>
        {error && <p role="alert">{error}</p>}
        {!proposals && !error && <p className="muted">Loading the votes…</p>}
        {proposals?.map((p) => {
          const total = p.tally.reduce((s, t) => s + Number(t.weight), 0);
          return (
            <section key={p.id} className="docs-section vote-card">
              <h2>{p.title}</h2>
              <p>{p.question}</p>
              <ul className="vote-options">
                {p.options.map((o) => {
                  const t = p.tally.find((x) => x.choice === o);
                  const share = total > 0 && t ? (Number(t.weight) / total) * 100 : 0;
                  return (
                    <li key={o}>
                      <div className="vote-row">
                        <span>{o}</span>
                        <span className="muted">
                          {share.toFixed(1)}% · {fmt(Number(t?.weight ?? 0))} LUMI · {t?.voters ?? 0} {t?.voters === 1 ? "wallet" : "wallets"}
                          {t && t.teamVoters > 0 && ` (incl. ${fmt(Number(t.teamWeight))} LUMI from ${t.teamVoters} team ${t.teamVoters === 1 ? "wallet" : "wallets"})`}
                        </span>
                      </div>
                      <div className="vote-bar">
                        <i style={{ width: `${share}%` }} />
                      </div>
                      {p.open && wallet && (
                        <button className="small-link" onClick={() => void cast(p, o)}>
                          Vote for this ↗
                        </button>
                      )}
                    </li>
                  );
                })}
              </ul>
              {status[p.id] && <p className="docs-note">{status[p.id]}</p>}
              <p className="vote-meta">
                {p.open ? "Open" : Date.now() < Date.parse(p.opens) ? "Opens " + day(p.opens) : "Closed"} · closes {day(p.closes)} · snapshot block{" "}
                {p.snapshotBlock.toLocaleString("en")} ·{" "}
                <a href={`/api/votes?receipts=${encodeURIComponent(p.id)}`} target="_blank" rel="noreferrer">
                  signed receipts ↗
                </a>
              </p>
            </section>
          );
        })}
      </div>
      <SiteFooter />
    </main>
  );
}

export const Route = createFileRoute("/vote")({
  head: () => ({
    meta: [
      { title: "Advisory votes — Luminary" },
      { name: "description", content: "LUMI holders vote on what Luminary builds and changes next. Advisory; signed in the wallet; weighed at a snapshot block." },
      { property: "og:title", content: "Advisory votes — Luminary" },
    ],
  }),
  component: Vote,
});
