import { createFileRoute } from "@tanstack/react-router";
import { handle, limit, ok, readJson } from "@/server/luminary/http";
import { relay, relayStatus } from "@/server/luminary/pool/relay";

// POST { kind: "transact" | "order", ... }: the operator submits a shielded transaction or order whose proof names it
// as relayer, for the fee the proof carries. GET ?id=: what became of the call sent with that id.
export const Route = createFileRoute("/api/pool_/relay")({
  server: {
    handlers: {
      POST: ({ request }) => handle(async () => limit(request, "relay", 10) ?? ok(await relay(await readJson(request)))), // each relay simulates on the node
      GET: ({ request }) => handle(async () => ok(await relayStatus(new URL(request.url).searchParams.get("id")))),
    },
  },
});
