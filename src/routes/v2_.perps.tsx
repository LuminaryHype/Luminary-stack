import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

// /v2/perps: V2 private perps. Linked in the header and footer once open (VITE_PERPS_LIVE): on the site it says so;
// on the dev server it runs against the local chain.
export const Route = createFileRoute("/v2_/perps")({
  component: lazyRouteComponent(() => import("@/components/v2-perps")),
  ssr: false, // the page picks its desk from the address (?m=stocks) when it loads, in the browser
  head: () => ({
    meta: [
      { title: "Private perps · Luminary V2" },
      ...(import.meta.env.VITE_PERPS_LIVE?.trim() === "true"
        ? []
        : [{ name: "robots", content: "noindex" }]),
    ],
  }),
});
