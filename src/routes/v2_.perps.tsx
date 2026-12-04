import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

// /v2/perps: V2 private perps. Not linked anywhere and not open until launch (VITE_PERPS_LIVE): on the site it says so;
// on the dev server it runs against the local chain.
export const Route = createFileRoute("/v2_/perps")({
  component: lazyRouteComponent(() => import("@/components/v2-perps")),
  head: () => ({
    meta: [
      { title: "Private perps · Luminary V2" },
      ...(import.meta.env.VITE_PERPS_LIVE?.trim() === "true"
        ? []
        : [{ name: "robots", content: "noindex" }]),
    ],
  }),
});
