import { createFileRoute } from "@tanstack/react-router";
import { handle, ok } from "@/server/luminary/http";
import { currentV2Association } from "@/server/luminary/v2/pool";

// The newest V2 association set the screening gate accepts: its root and approved labels in leaf order, for the V2 app
// to prove a withdrawal's or order's label is in it. Public: the labels are already public in Deposited events.
export const Route = createFileRoute("/api/v2/association")({
  server: {
    handlers: {
      GET: () =>
        handle(async () => {
          const res = ok({ association: await currentV2Association() });
          res.headers.set("Cache-Control", "public, max-age=10");
          return res;
        }),
    },
  },
});
