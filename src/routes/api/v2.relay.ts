import { createFileRoute } from "@tanstack/react-router";
import { fail, handle, limit, ok } from "@/server/luminary/http";
import { relayFromEnv, relayV2 } from "@/server/luminary/v2/relay";

// POST { data, to?, net? }: Luminary sends a V2 transfer, withdrawal, order or reclaim from its own wallet and pays the
// gas (server/luminary/v2/relay.ts), so the user's wallet does not appear. `net` is "elysium" (default, V2 spot) or
// "hyperevm" (V2 private perps: also perps orders, position claims and margin changes, and the lane); `to` defaults to
// the chain's pool. Answers once it is mined: { tx }.
export const Route = createFileRoute("/api/v2/relay")({
  server: {
    handlers: {
      POST: ({ request }) =>
        handle(async () => {
          const limited = limit(request, "v2-relay", 10); // each request is simulated on the node
          if (limited) return limited;
          const raw = await request.text();
          if (raw.length > 200_000) return fail("request too large", 413);
          let body: { data?: unknown; to?: unknown; net?: unknown };
          try {
            body = JSON.parse(raw) as typeof body;
          } catch {
            return fail("a JSON body: { data, to?, net? }");
          }
          const { data, to, net = "elysium" } = body;
          if (typeof data !== "string" || !/^0x[0-9a-fA-F]+$/.test(data))
            return fail("data: the V2 call, hex");
          if (to !== undefined && (typeof to !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(to)))
            return fail("to: a contract address");
          if (net !== "elysium" && net !== "hyperevm") return fail('net: "elysium" or "hyperevm"');
          const d = relayFromEnv(net);
          if (!d) return fail("the relayer is not available here: send from your wallet", 503);
          const res = ok(await relayV2(d, data, to ?? d.pool));
          res.headers.set("Cache-Control", "no-store");
          return res;
        }),
    },
  },
});
