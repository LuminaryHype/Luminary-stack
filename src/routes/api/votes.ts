import { createFileRoute } from "@tanstack/react-router";
import { PROPOSALS, isOpen } from "@/lib/proposals";
import { rpc } from "@/server/luminary/db";
import { handle, ok, readJson } from "@/server/luminary/http";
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
          const proposals = await Promise.all(
            PROPOSALS.map(async (p) => ({ ...p, open: isOpen(p), tally: await rpc<{ choice: string; weight: string; voters: number }[]>("lum_vote_tally", { p_proposal: p.id }) })),
          );
          const res = ok({ proposals });
          res.headers.set("Cache-Control", "public, max-age=10");
          return res;
        }),
      POST: ({ request }) =>
        handle(async () => {
          const body = await readJson(request);
          const weight = await castVote(body as never);
          return ok({ weight });
        }),
    },
  },
});
