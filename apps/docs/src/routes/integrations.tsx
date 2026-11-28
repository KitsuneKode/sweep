import { createFileRoute } from "@tanstack/react-router";
import { Integrations } from "../components/integrations";
import { pageHead } from "../lib/site";
import landingCss from "../landing.css?url";

export const Route = createFileRoute("/integrations")({
  head: () => {
    const head = pageHead(
      "Integrations for panels, agents, and CI",
      "Use Sweep's read-only widget and JSON contracts in Kuwai panels, coding agents, and CI without hiding review or cleanup approval.",
      "/integrations",
      __DOCS_SITE_URL__,
    );
    return { ...head, links: [...head.links, { rel: "stylesheet", href: landingCss }] };
  },
  component: Integrations,
});
