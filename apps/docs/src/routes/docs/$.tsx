import { use, useEffect } from "react";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { RootProvider } from "fumadocs-ui/provider/tanstack";
import { DocsLayout } from "fumadocs-ui/layouts/docs";
import { DocsBody, DocsDescription, DocsPage, DocsTitle } from "fumadocs-ui/layouts/docs/page";
import { docs, source } from "../../lib/source";
import { layoutOptions } from "../../lib/layout";
import { docJsonLd, pageHead } from "../../lib/site";
import { mdxComponents } from "../../components/mdx";

// Fumadocs types frontmatter titles as optional; every page in docs/ sets one.
const DEFAULT_TITLE = "sweep documentation";

export const Route = createFileRoute("/docs/$")({
  loader: async ({ params }) => {
    const page = source.getPage(params._splat?.split("/").filter(Boolean) ?? []);
    if (!page) throw notFound();
    const content = docs.getPage(page.path);
    if (!content) throw notFound();
    await content.preload();
    // Docs > section > page, using each level's own title.
    const segments = params._splat?.split("/").filter(Boolean) ?? [];
    const crumbs = [{ name: "Docs", path: "/docs" }];
    for (let depth = 1; depth < segments.length; depth++) {
      const parent = source.getPage(segments.slice(0, depth));
      if (parent) crumbs.push({ name: parent.data.title ?? DEFAULT_TITLE, path: parent.url });
    }
    if (segments.length) crumbs.push({ name: page.data.title ?? DEFAULT_TITLE, path: page.url });
    return {
      path: page.path,
      url: page.url,
      title: page.data.title ?? DEFAULT_TITLE,
      seoTitle: (page.data as { seoTitle?: string }).seoTitle,
      description: page.data.description ?? "sweep documentation",
      collection: segments.length <= 1,
      crumbs,
    };
  },
  head: ({ loaderData }) =>
    loaderData
      ? pageHead(
          loaderData.seoTitle ?? loaderData.title,
          loaderData.description,
          loaderData.url,
          __DOCS_SITE_URL__,
          {
            type: "article",
            jsonLd: docJsonLd(
              loaderData.title,
              loaderData.description,
              loaderData.crumbs,
              loaderData.collection,
            ),
          },
        )
      : pageHead("Page not found", "This documentation page does not exist.", "/docs", undefined),
  component: Page,
});
function Page() {
  const data = Route.useLoaderData();
  const content = docs.getPage(data.path)!;
  const { toc } = use(content.load());
  const Body = content.body;
  useEffect(() => {
    const panel = document.getElementById("nd-toc");
    if (!panel) return;
    panel.setAttribute("role", "navigation");
    panel.setAttribute("aria-label", "On this page");
  }, [data.path]);
  return (
    <RootProvider theme={{ storageKey: "sweep-theme" }}>
      <DocsLayout {...layoutOptions} tree={source.getPageTree()}>
        <DocsPage id="main-content" tabIndex={-1} toc={toc}>
          <DocsTitle>{data.title}</DocsTitle>
          <DocsDescription>{data.description}</DocsDescription>
          <DocsBody>
            <Body components={mdxComponents(data.path)} />
          </DocsBody>
        </DocsPage>
      </DocsLayout>
    </RootProvider>
  );
}
