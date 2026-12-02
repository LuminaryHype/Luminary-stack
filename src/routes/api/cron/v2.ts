import { createFileRoute } from "@tanstack/react-router";
import { isCronAuthorized, runJob } from "@/server/luminary/cron";
import { fail, handle, ok } from "@/server/luminary/http";
import { indexV2, publishV2Association } from "@/server/luminary/v2/pool";

// Every minute: post V2's association root if the approved labels changed, then index PoolV2's new logs (Elysium).
export const Route = createFileRoute("/api/cron/v2")({
  server: {
    handlers: {
      GET: ({ request }) =>
        handle(async () => (isCronAuthorized(request) ? ok(await runJob("v2", { association: publishV2Association, index: indexV2 })) : fail("Unauthorized", 401))),
    },
  },
});
