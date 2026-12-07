import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

// /v2/outcomes: V2 private outcomes (HIP-4). Linked in the header and footer once open (VITE_OUTCOMES_LIVE, set 7 Dec
// 2026); without it the site says so. On the dev server it runs against the local chain.
export const Route = createFileRoute("/v2_/outcomes")({
  component: lazyRouteComponent(() => import("@/components/v2-outcomes")),
  ssr: false,
  head: () => ({
    meta: [
      { title: "Private outcomes · Luminary V2" },
      ...(import.meta.env.VITE_OUTCOMES_LIVE?.trim() === "true" ? [] : [{ name: "robots", content: "noindex" }]),
    ],
  }),
});
