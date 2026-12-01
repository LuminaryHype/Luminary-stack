import { createFileRoute } from "@tanstack/react-router";
import { teamWallets } from "@/lib/luminary-config";
import { PROPOSALS, isOpen } from "@/lib/proposals";
import { rpc } from "@/server/luminary/db";
import { handle, limit, ok, readJson } from "@/server/luminary/http";
import { castVote } from "@/server/luminary/votes";

// Advisory LUMI votes. GET: every proposal with its tally (?receipts=<id>: that proposal's signed votes, for anyone to
// re-check). POST { proposal, choice, wallet, issued, signature }: a vote signed by the wallet, weighed by its LUMI at
// the proposal's snapshot block. Votes and the wallets that cast them are public.
export const Route = createFileRoute("/api/votes")({
  server: {
    handlers: {
      GET: ({ request }) =>
        handle(async () => {
          const id = new URL(request.url).searchParams.get("receipts");
          if (id) return ok({ receipts: await rpc("lum_vote_receipts", { p_proposal: id }) });
          // per choice: all votes, and the part from team wallets (the same list /stats uses), shown apart for honesty
          const team = teamWallets();
          const proposals = await Promise.all(
            PROPOSALS.map(async (p) => {
              const votes = await rpc<{ wallet: string; choice: string; weight: string }[]>("lum_vote_receipts", { p_proposal: p.id });
              const tally = p.options.map((choice) => {
                const mine = votes.filter((v) => v.choice === choice);
                const ofTeam = mine.filter((v) => team.has(v.wallet.toLowerCase()));
                const sum = (vs: typeof votes) => String(vs.reduce((s, v) => s + Number(v.weight), 0));
                return { choice, weight: sum(mine), voters: mine.length, teamWeight: sum(ofTeam), teamVoters: ofTeam.length };
              });
              return { ...p, open: isOpen(p), tally };
            }),
          );
          const res = ok({ proposals });
          res.headers.set("Cache-Control", "public, max-age=10");
          return res;
        }),
      POST: ({ request }) =>
        handle(async () => {
          const refused = limit(request, "votes", 30); // each vote costs an archive read
          if (refused) return refused;
          const body = await readJson(request);
          const weight = await castVote(body as never);
          return ok({ weight });
        }),
    },
  },
});
