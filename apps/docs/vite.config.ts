import { readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve, relative } from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { tanstackStart } from "@tanstack/react-start/plugin/vite";
import { fumadocsMdx } from "fumadocs-mdx/vite";
import { nitro } from "nitro/vite";
import { parseSiteUrl } from "./src/lib/site.ts";
const contentDir = fileURLToPath(new URL("../../docs", import.meta.url));
function contentPaths(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = resolve(dir, entry.name);
    if (entry.isDirectory()) return contentPaths(path);
    if (!entry.isFile() || !/\.mdx?$/.test(entry.name)) return [];
    const slug = relative(contentDir, path)
      .replaceAll("\\", "/")
      .replace(/\.mdx?$/, "")
      .replace(/(?:^|\/)index$/, "");
    return [`/docs${slug ? `/${slug}` : ""}`];
  });
}
const day = 86_400;
const cache = (maxAge: number) => ({
  headers: { "cache-control": `public, max-age=${maxAge}, stale-while-revalidate=${7 * day}` },
});
const publicFileCache = {
  "/fonts/**": cache(30 * day),
  "/og.png": cache(day),
  "/tui-full-dark.webp": cache(day),
  "/tui-full-light.webp": cache(day),
  "/favicon.svg": cache(7 * day),
  "/apple-touch-icon.png": cache(7 * day),
};
export default defineConfig({
  resolve: { tsconfigPaths: true },
  define: {
    __DOCS_SITE_URL__: JSON.stringify(parseSiteUrl(process.env.DOCS_SITE_URL)) ?? "undefined",
  },
  plugins: [
    fumadocsMdx(),
    tailwindcss(),
    tanstackStart({
      prerender: {
        enabled: true,
        concurrency: 2,
        crawlLinks: false,
        autoStaticPathsDiscovery: false,
        failOnError: true,
      },
      pages: ["/", "/integrations", ...contentPaths(contentDir)].map((path) => ({
        path,
        prerender: { enabled: true },
      })),
    }),
    // Vercel builds set VERCEL; Nitro then emits .vercel/output. Local builds,
    // preview and smoke keep the plain dist/ server output. Hashed /assets are
    // already immutable; these files keep stable names, so they get a bounded
    // cache that revalidates in the background instead of every visit.
    ...(process.env.VERCEL ? [nitro({ routeRules: publicFileCache })] : []),
    react(),
  ],
});
