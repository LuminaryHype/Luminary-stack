import { createFileRoute } from "@tanstack/react-router";
import { isCronAuthorized, runJob } from "@/server/luminary/cron";
import { fail, handle, ok } from "@/server/luminary/http";
import { indexHevm } from "@/server/luminary/v2/hevm";

// Every minute (pg_cron job lum-hevm-index): indexes the V2 perps contracts' new logs on HyperEVM (server/luminary/v2/hevm.ts).
export const Route = createFileRoute("/api/cron/hevm-index")({
  server: {
    handlers: {
      GET: ({ request }) =>
        handle(async () =>
          isCronAuthorized(request)
            ? ok(await runJob("hevm-index", { index: indexHevm }))
            : fail("Unauthorized", 401),
        ),
    },
  },
});
