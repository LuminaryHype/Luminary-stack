import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

// /v2/outcomes: V2 private outcomes (HIP-4). Not linked yet: on the site it says so until VITE_OUTCOMES_LIVE and the
// desk's address are set; on the dev server it runs against the local chain.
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
