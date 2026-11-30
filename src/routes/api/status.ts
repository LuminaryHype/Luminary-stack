import { createFileRoute } from "@tanstack/react-router";
import { formatEther } from "ethers";
import { provider, relayProvider } from "@/server/luminary/chain";
import { rpc } from "@/server/luminary/db";
import { handle, ok } from "@/server/luminary/http";
import { operator } from "@/server/luminary/pool/contract";

// Worker health: each cron step's last run and stall streak, the operator wallet's gas balance, and the build's source
// commit (each public mirror commit names the source commit it was published from).
export const Route = createFileRoute("/api/status")({
  server: {
    handlers: {
      GET: () =>
        handle(async () => {
          const [cron, wei, relayWei] = await Promise.all([rpc<unknown>("lum_cron_status", {}), provider().getBalance(operator().address), relayProvider().getBalance(operator().address)]);
          // worker errors are public here: keep their shape, drop any long number they quote (amounts, keys, salts)
          const scrub = (v: unknown, inError: boolean): unknown =>
            typeof v === "string"
              ? inError ? v.replace(/\d{7,}/g, "#") : v
              : Array.isArray(v)
                ? v.map((x) => scrub(x, inError))
                : v && typeof v === "object"
                  ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrub(x, inError || k === "error" || k === "errors")]))
                  : v;
          const redacted = scrub(cron, false);
          return ok({ build: { commit: process.env.VERCEL_GIT_COMMIT_SHA ?? null }, cron: redacted, operator: { address: operator().address, hype: formatEther(wei), hyperEvmHype: formatEther(relayWei) } });
        }),
    },
  },
});
