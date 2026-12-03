import { createFileRoute } from "@tanstack/react-router";
import { fail, handle, limit, ok } from "@/server/luminary/http";
import { relayFromEnv, relayV2 } from "@/server/luminary/v2/relay";

// POST { data }: Luminary sends a V2 transfer, withdrawal, order or reclaim from its own wallet and pays the gas
// (server/luminary/v2/relay.ts), so the user's wallet does not appear. Answers once it is mined: { tx }.
export const Route = createFileRoute("/api/v2/relay")({
  server: {
    handlers: {
      POST: ({ request }) =>
        handle(async () => {
          const limited = limit(request, "v2-relay", 10); // each request is simulated on the node
          if (limited) return limited;
          const raw = await request.text();
          if (raw.length > 200_000) return fail("request too large", 413);
          let data: unknown;
          try {
            data = (JSON.parse(raw) as { data?: unknown }).data;
          } catch {
            return fail("a JSON body: { data }");
          }
          if (typeof data !== "string" || !/^0x[0-9a-fA-F]+$/.test(data))
            return fail("data: the V2 call, hex");
          const d = relayFromEnv();
          if (!d) return fail("the relayer is not available here: send from your wallet", 503);
          const res = ok(await relayV2(d, data));
          res.headers.set("Cache-Control", "no-store");
          return res;
        }),
    },
  },
});
