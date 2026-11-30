import { createFileRoute } from "@tanstack/react-router";
import Home from "@/pages/Home";

export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "Luminary — The call auction for crypto" },
      {
        name: "description",
        content:
          "Private orders. One clearing price. A public record. Luminary is a sealed call auction for crypto on Elysium.",
      },
      { property: "og:title", content: "Luminary — The call auction for crypto" },
      {
        property: "og:description",
        content: "Private orders. One clearing price. A public record.",
      },
    ],
  }),
  component: Home,
});
