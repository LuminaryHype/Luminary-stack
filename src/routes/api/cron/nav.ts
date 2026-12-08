import { createFileRoute } from "@tanstack/react-router";
import { isCronAuthorized, runJob } from "@/server/luminary/cron";
import { fail, handle, ok } from "@/server/luminary/http";
import { watchAlerts } from "@/server/luminary/alerts";
import { watchPrices } from "@/server/luminary/nav";
import { watchKeepers } from "@/server/luminary/v2/keeper-alerts";

// Every 5 minutes: record the mirrored Chainlink price marks for the dashboard, then check the alert conditions (alerts.ts) and
// that the V2 keepers (perps, outcomes, spot) are doing their work (v2/keeper-alerts.ts).
export const Route = createFileRoute("/api/cron/nav")({
  server: {
    handlers: {
      GET: ({ request }) => handle(async () => (isCronAuthorized(request) ? ok(await runJob("nav", { prices: watchPrices, alerts: watchAlerts, keepers: () => watchKeepers() })) : fail("Unauthorized", 401))),
    },
  },
});
