import { describe, expect, it } from "vitest";
import type { PrerenderManifest, RoutesManifest } from "./manifests.js";
import { discoverPaths, DISCOVERY_REQUESTS_PER_TEMPLATE, type DiscoveryInput, type PreflightAnswer } from "./preflight.js";
import type { Probe } from "./load.js";

const routes = (dynamic: [string, string][]): RoutesManifest => ({
  version: 3,
  basePath: "",
  staticRoutes: [{ page: "/sitemap.xml", regex: "^/sitemap\\.xml(?:/)?$" }],
  dynamicRoutes: dynamic.map(([page, regex]) => ({ page, regex })),
});
const prerender = (entries: [string, string][]): PrerenderManifest => ({
  routes: Object.fromEntries(entries.map(([path, srcRoute]) => [path, { srcRoute }])),
});
const html = (...hrefs: string[]): string => hrefs.map((href) => `<a href="${href}">x</a>`).join("");
const answer = (path: string, status: number, extra: Partial<Probe> = {}): PreflightAnswer => ({
  route: path,
  requestPath: path,
  url: `http://127.0.0.1:3000${path}`,
  request: undefined,
  probe: { status, body: "", location: null, ...extra },
  logged: "",
});

// vercel/turborepo apps/docs, Next 16.4.5.
const turbo = {
  routesManifest: routes([
    ["/[lang]/og/[...slug]", "^/([^/]+?)/og/(.+?)(?:/)?$"],
    ["/[lang]/llms.txt", "^/([^/]+?)/llms\\.txt(?:/)?$"],
    ["/[lang]/rss.xml", "^/([^/]+?)/rss\\.xml(?:/)?$"],
    ["/[lang]", "^/([^/]+?)(?:/)?$"],
  ]),
  prerenderManifest: prerender([
    ["/cn", "/[lang]"],
    ["/en", "/[lang]"],
  ]),
};
// nodejs/nodejs.org apps/site, Next 16.4.6.
const node: Pick<DiscoveryInput, "routesManifest" | "prerenderManifest"> = {
  prerenderManifest: undefined,
  routesManifest: routes([
    ["/[locale]/feed/[feed]", "^/([^/]+?)/feed/([^/]+?)(?:/)?$"],
    ["/[locale]", "^/([^/]+?)(?:/)?$"],
    ["/[locale]/[...path]", "^/([^/]+?)/(.+?)(?:/)?$"],
  ]),
};

function setup(
  base: Pick<DiscoveryInput, "routesManifest" | "prerenderManifest">,
  templates: string[],
  status: Record<string, Partial<Probe> & { status: number }>
) {
  const asked: string[] = [];
  const input: DiscoveryInput = {
    ...base,
    routes: templates.map((route) => ({ route, headers: undefined, request: undefined })),
    headers: undefined,
    serve: (path) => path,
  };
  const ask = async (path: string): Promise<Probe | null> => {
    asked.push(path);
    const given = status[path];
    return { status: 404, body: "", location: null, ...given };
  };
  return { input, asked, ask };
}

describe("discoverPaths", () => {
  it("measures /[lang]/llms.txt at /cn/llms.txt: the donor value answers 200, /en answers 307", async () => {
    const { input, asked, ask } = setup(turbo, ["/[lang]/llms.txt"], {
      "/cn/llms.txt": { status: 200 },
      "/en/llms.txt": { status: 307, location: "/llms.txt" },
    });
    const found = await discoverPaths(input, [], 3000, ask);
    expect(found.get("/[lang]/llms.txt")).toEqual({ paths: ["/cn/llms.txt"], note: 'param "lang" from /[lang]' });
    expect(asked).toEqual(["/cn/llms.txt", "/en/llms.txt"]);
  });

  it("leaves the route skipped when every donor value answers 307 or 401, and asks no catch-all donor", async () => {
    const { input, asked, ask } = setup(turbo, ["/[lang]/rss.xml", "/[lang]/og/[...slug]"], {
      "/cn/rss.xml": { status: 401 },
      "/en/rss.xml": { status: 307 },
    });
    const found = await discoverPaths(input, [], 3000, ask);
    expect(found.size).toBe(0);
    // The og catch-all gets no value from a single-segment donor; only the
    // sitemap is asked for it, and the sitemap is not there.
    expect(asked).not.toContain("/cn/og/x");
    expect(asked.filter((path) => path.includes("/og/"))).toEqual([]);
  });

  it("finds /en for /[locale] from the Location of /, on a template with no donor", async () => {
    const { input, ask } = setup(node, ["/[locale]"], { "/en": { status: 200 } });
    const found = await discoverPaths(input, [answer("/", 307, { location: "/en" })], 3000, ask);
    expect(found.get("/[locale]")).toEqual({ paths: ["/en"], note: "redirect from /" });
  });

  it("finds /en/about for /[locale]/[...path] from a link in a page that answered, never a link off the host", async () => {
    const { input, asked, ask } = setup(node, ["/[locale]/[...path]"], { "/en/about": { status: 200 } });
    const page = answer("/en", 200, { body: html("/en/about", "https://example.org/en/other", "mailto:a@b.c", "/en/feed/blog.xml") });
    const found = await discoverPaths(input, [page], 3000, ask);
    expect(found.get("/[locale]/[...path]")).toEqual({ paths: ["/en/about"], note: "linked from /en" });
    // /en/feed/blog.xml belongs to the more specific feed route.
    expect(asked).toEqual(["/en/about"]);
  });

  // Next writes the regexes of an app under `/docs` without the prefix, and
  // everything the app shows carries it.
  it("matches links, redirects and the sitemap of an app with a base path", async () => {
    const underDocs = { ...node, routesManifest: { ...(node.routesManifest as RoutesManifest), basePath: "/docs" } };
    const run = async (page: PreflightAnswer[], sitemap = "") => {
      const { input, asked, ask } = setup(underDocs, ["/[locale]/[...path]"], {
        "/docs/en/about": { status: 200 },
        "/docs/sitemap.xml": { status: 200, body: sitemap },
      });
      const found = await discoverPaths({ ...input, serve: (path) => `/docs${path}` }, page, 3000, ask);
      return { found: found.get("/[locale]/[...path]"), asked };
    };
    // Outside the base path is another app: `/en/other`, and `/docsearch/x`, are not asked.
    const linked = await run([answer("/docs/en", 200, { body: html("/docs/en/about", "/en/other", "/docsearch/x") })]);
    expect(linked).toEqual({ found: { paths: ["/docs/en/about"], note: "linked from /docs/en" }, asked: ["/docs/en/about"] });
    expect((await run([answer("/docs", 307, { location: "/docs/en/about" })])).found?.note).toBe("redirect from /docs");
    const mapped = await run([], "<urlset><url><loc>https://x.dev/docs/en/about</loc></url></urlset>");
    expect(mapped).toEqual({ found: { paths: ["/docs/en/about"], note: "from sitemap.xml" }, asked: ["/docs/sitemap.xml", "/docs/en/about"] });
  });

  it("leaves out what another app serves beside the base path, and keeps the base path itself", async () => {
    const found = async (href: string) => {
      const { input, asked, ask } = setup(
        { routesManifest: { ...routes([["/[[...slug]]", "^(?:/(.+?))?(?:/)?$"]]), basePath: "/docs" }, prerenderManifest: undefined },
        ["/[[...slug]]"],
        { "/docs": { status: 200 } }
      );
      await discoverPaths({ ...input, serve: (path) => `/docs${path}` }, [answer("/docs/x", 200, { body: html(href) })], 3000, ask);
      return asked.filter((path) => path !== "/docs/sitemap.xml");
    };
    expect(await found("/docs")).toEqual(["/docs"]);
    // As long as the base path, so cutting its length off would leave a path.
    expect(await found("/blog/en/about")).toEqual([]);
    expect(await found("https://example.org/docs/en")).toEqual([]);
  });

  it("asks a prerendered path of an app with a base path once under it", async () => {
    const { input, asked, ask } = setup(
      {
        routesManifest: { ...routes([["/[locale]/[...path]", "^/([^/]+?)/(.+?)(?:/)?$"]]), basePath: "/docs" },
        prerenderManifest: prerender([["/en/about", "/[a]/[b]"]]),
      },
      ["/[locale]/[...path]"],
      { "/docs/en/about": { status: 200 } }
    );
    const found = await discoverPaths({ ...input, serve: (path) => `/docs${path}` }, [], 3000, ask);
    expect(found.get("/[locale]/[...path]")).toEqual({ paths: ["/docs/en/about"], note: "prerendered for /[a]/[b]" });
    expect(asked).toEqual(["/docs/en/about"]);
  });

  it("reads sitemap.xml once, compares by path and ignores the host", async () => {
    const xml = "<urlset><url><loc>https://nodejs.org/en/about</loc></url><url><loc>https://nodejs.org/en/blog</loc></url></urlset>";
    const { input, asked, ask } = setup(node, ["/[locale]/[...path]", "/[locale]"], {
      "/sitemap.xml": { status: 200, body: xml },
      "/en/about": { status: 200 },
    });
    const found = await discoverPaths(input, [], 3000, ask);
    expect(found.get("/[locale]/[...path]")).toEqual({ paths: ["/en/about"], note: "from sitemap.xml" });
    expect(asked.filter((path) => path === "/sitemap.xml")).toHaveLength(1);
    expect(found.has("/[locale]")).toBe(false);
  });

  it("does not fill a catch-all from a single-segment donor", async () => {
    const { input, asked, ask } = setup(
      { ...node, prerenderManifest: prerender([["/en/feed/blog.xml", "/[locale]/feed/[feed]"]]) },
      ["/[locale]/[...path]"],
      {}
    );
    const found = await discoverPaths(input, [], 3000, ask);
    expect(found.size).toBe(0);
    expect(asked).toEqual(["/sitemap.xml"]);
  });

  it("asks at most 50 paths per template", async () => {
    const locs = Array.from({ length: 80 }, (_, i) => `<loc>https://x.test/en/p${i}</loc>`).join("");
    const { input, asked, ask } = setup(node, ["/[locale]/[...path]"], { "/sitemap.xml": { status: 200, body: locs } });
    const found = await discoverPaths(input, [], 3000, ask);
    expect(found.size).toBe(0);
    expect(asked.filter((path) => path !== "/sitemap.xml")).toHaveLength(DISCOVERY_REQUESTS_PER_TEMPLATE);
  });

  it("invents nothing when no source matches (supabase www /blog/categories/[category])", async () => {
    const { input, asked, ask } = setup(
      {
        routesManifest: routes([["/blog/categories/[category]", "^/blog/categories/([^/]+?)(?:/)?$"]]),
        prerenderManifest: prerender([["/blog/a", "/blog/[slug]"]]),
      },
      ["/blog/categories/[category]"],
      {}
    );
    const found = await discoverPaths(
      input,
      [answer("/", 200, { body: html("/blog", "/pricing") })],
      3000,
      ask
    );
    expect(found.size).toBe(0);
    expect(asked).toEqual(["/sitemap.xml"]);
  });
});
