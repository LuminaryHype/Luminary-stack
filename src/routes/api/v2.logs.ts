import { createFileRoute } from "@tanstack/react-router";
import { fail, handle, ok } from "@/server/luminary/http";
import { v2LogsAfter } from "@/server/luminary/v2/pool";

// PoolV2's logs after `after` (an index id), in chain order, for the V2 app to sync from. Public: every log is on
// Elysium already; this only saves each browser scanning the chain from the deploy block.
export const Route = createFileRoute("/api/v2/logs")({
  server: {
    handlers: {
      GET: ({ request }) =>
        handle(async () => {
          const after = Number(new URL(request.url).searchParams.get("after") ?? "0");
          if (!Number.isSafeInteger(after) || after < 0) return fail("after must be a non-negative integer", 400);
          const res = ok({ logs: await v2LogsAfter(after) });
          res.headers.set("Cache-Control", "public, max-age=5");
          return res;
        }),
    },
  },
});
