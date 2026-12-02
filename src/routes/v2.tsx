import { createFileRoute, lazyRouteComponent } from "@tanstack/react-router";

// /v2 is V2's live spot page on Elysium. On the local dev server it is the V2 preview (every V2 feature on the local
// chain) unless ?live=1 asks for the live page.
const live = lazyRouteComponent(() => import("@/components/v2-live"));
const preview = import.meta.env.DEV ? lazyRouteComponent(() => import("@/components/v2-preview")) : live;

export const Route = createFileRoute("/v2")({
  validateSearch: (s: Record<string, unknown>) => ({ live: s.live === "1" || s.live === 1 ? 1 : undefined }),
  component: function V2Route() {
    const { live: wantLive } = Route.useSearch();
    const Page = import.meta.env.DEV && !wantLive ? preview : live;
    return <Page />;
  },
});
