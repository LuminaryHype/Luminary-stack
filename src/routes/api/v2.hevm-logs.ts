import { createFileRoute } from "@tanstack/react-router";
import { fail, handle, ok } from "@/server/luminary/http";
import { hevmLogs } from "@/server/luminary/v2/hevm";
import { INDEXED } from "@/shielded/v2/hyperevm";

const WATCHED = new Set(INDEXED.map((a) => a.toLowerCase()));

// GET ?address=0x..,0x..&from=N&to=M: the V2 perps contracts' logs on HyperEVM in [from, to] from the server's index,
// and `upTo`, the last block covered (blocks after it are not indexed yet). Public: every log is on chain already.
export const Route = createFileRoute("/api/v2/hevm-logs")({
  server: {
    handlers: {
      GET: ({ request }) =>
        handle(async () => {
          const q = new URL(request.url).searchParams;
          const addresses = (q.get("address") ?? "").split(",").map((a) => a.trim().toLowerCase());
          const from = Number(q.get("from"));
          const to = Number(q.get("to"));
          if (!addresses.length || addresses.some((a) => !WATCHED.has(a)))
            return fail("address must list indexed contracts", 400);
          if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from < 0 || to < from)
            return fail("from and to must be blocks, from <= to", 400);
          return ok(await hevmLogs(addresses, from, to));
        }),
    },
  },
});
