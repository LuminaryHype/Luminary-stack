import { createFileRoute } from "@tanstack/react-router";
import { formatEther } from "ethers";
import { provider, relayProvider } from "@/server/luminary/chain";
import { rpc } from "@/server/luminary/db";
import { handle, ok } from "@/server/luminary/http";
import { operator } from "@/server/luminary/pool/contract";
import deployment from "../../../contracts/deployments/99901.json";

const PUBLIC_REPO = "LuminaryHype/Luminary-stack";
// source commit -> public mirror commit; a miss is retried after MISS_SEC (the mirror is published after the deploy)
const mirrored = new Map<string, { sha: string | null; at: number }>();
const MISS_SEC = 300;

/** The public commit whose message names `source` ("Source commit: <sha>", scripts/publish-public.mjs), or null. */
async function publicCommit(source: string): Promise<string | null> {
  const hit = mirrored.get(source);
  if (hit && (hit.sha || Date.now() / 1000 - hit.at < MISS_SEC)) return hit.sha;
  let sha: string | null = null;
  try {
    const res = await fetch(`https://api.github.com/repos/${PUBLIC_REPO}/commits?per_page=50`, { headers: { "user-agent": "luminary-status", accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(3_000) });
    if (res.ok) sha = ((await res.json()) as { sha: string; commit: { message: string } }[]).find((c) => c.commit.message.includes(`Source commit: ${source}`))?.sha ?? null;
  } catch {
    // GitHub unreachable or rate limited: report null, retry later
  }
  mirrored.set(source, { sha, at: Date.now() / 1000 });
  return sha;
}

// Worker health: each cron step's last run and stall streak, the operator wallet's gas balance, and the build: its source
// commit, the public mirror commit published from it (null until the mirror holds it) and the contracts' tag.
export const Route = createFileRoute("/api/status")({
  server: {
    handlers: {
      GET: () =>
        handle(async () => {
          const commit = process.env.VERCEL_GIT_COMMIT_SHA ?? null;
          const [cron, wei, relayWei, publicSha] = await Promise.all([rpc<unknown>("lum_cron_status", {}), provider().getBalance(operator().address), relayProvider().getBalance(operator().address), commit ? publicCommit(commit) : null]);
          // worker errors are public here: keep their shape, drop any long number they quote (amounts, keys, salts)
          const scrub = (v: unknown, inError: boolean): unknown =>
            typeof v === "string"
              ? inError ? v.replace(/\d{7,}/g, "#") : v
              : Array.isArray(v)
                ? v.map((x) => scrub(x, inError))
                : v && typeof v === "object"
                  ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x, inError || k === "error" || k === "errors")]))
                  : v;
          const redacted = scrub(cron, false);
          return ok({ build: { commit, publicCommit: publicSha, publicRepo: PUBLIC_REPO, contractsTag: deployment.deployTag }, cron: redacted, operator: { address: operator().address, hype: formatEther(wei), hyperEvmHype: formatEther(relayWei) } });
        }),
    },
  },
});
