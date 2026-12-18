import {
  createRootRoute,
  HeadContent,
  Outlet,
  Scripts,
  useRouterState,
} from "@tanstack/react-router";
import { Analytics } from "@vercel/analytics/react";
import { SpeedInsights } from "@vercel/speed-insights/react";
import { LoadError, NotFound } from "../components/not-found";
import css from "../styles.css?url";

export const Route = createRootRoute({
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { name: "theme-color", media: "(prefers-color-scheme: dark)", content: "#0a0b0c" },
      { name: "theme-color", media: "(prefers-color-scheme: light)", content: "#fafafa" },
    ],
    links: [
      { rel: "stylesheet", href: css },
      {
        rel: "preload",
        href: "/fonts/Geist-Variable.woff2",
        as: "font",
        type: "font/woff2",
        crossOrigin: "anonymous",
      },
      {
        rel: "preload",
        href: "/fonts/GeistMono-Variable.woff2",
        as: "font",
        type: "font/woff2",
        crossOrigin: "anonymous",
      },
      { rel: "alternate", type: "text/plain", href: "/llms.txt", title: "llms.txt" },
      { rel: "icon", href: "/favicon.svg", type: "image/svg+xml" },
      { rel: "apple-touch-icon", href: "/apple-touch-icon.png" },
    ],
  }),
  component: Root,
  notFoundComponent: NotFound,
  errorComponent: LoadError,
});
function SkipLink() {
  const docsPage = useRouterState({
    select: (state) => state.location.pathname.startsWith("/docs"),
  });
  if (docsPage) return null;
  return (
    <a href="#main-content" className="sr-only focus:not-sr-only">
      Skip to content
    </a>
  );
}

function Root() {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script
          dangerouslySetInnerHTML={{
            __html:
              'try{var t=localStorage.getItem("sweep-theme");var d=t?t==="dark":matchMedia("(prefers-color-scheme: dark)").matches;document.documentElement.classList.toggle("dark",d);document.documentElement.classList.toggle("light",!d);document.documentElement.style.colorScheme=d?"dark":"light"}catch(e){var cd=matchMedia("(prefers-color-scheme: dark)").matches;document.documentElement.classList.toggle("dark",cd);document.documentElement.classList.toggle("light",!cd)}',
          }}
        />
        <HeadContent />
      </head>
      <body className="flex min-h-screen flex-col">
        <SkipLink />
        <Outlet />
        <Insights />
        <Scripts />
      </body>
    </html>
  );
}

/**
 * Vercel Web Analytics and Speed Insights: cookieless, served from the site's
 * own origin, and inert outside a Vercel deployment. Pageviews carry the path
 * and the matched route pattern (`/docs/$`), never query strings.
 */
function Insights() {
  const { path, route } = useRouterState({
    select: (state) => ({
      path: state.location.pathname,
      route: state.matches.at(-1)?.routeId ?? null,
    }),
    structuralSharing: true,
  });
  return (
    <>
      <Analytics path={path} route={route} />
      <SpeedInsights route={route ?? undefined} />
    </>
  );
}
