import { describe, expect, it } from "vitest";
import type { PrerenderManifest, RoutesManifest } from "./manifests.js";
import { candidatePaths, donorPaths, donorSources, linksIn, locsIn, pathsMatching, redirectTarget } from "./sample-paths.js";

const routes = (staticRoutes: string[], dynamic: [string, string][]): RoutesManifest => ({
  version: 3,
  basePath: "",
  staticRoutes: staticRoutes.map((page) => ({ page, regex: `^${page}(?:/)?$` })),
  dynamicRoutes: dynamic.map(([page, regex]) => ({ page, regex })),
});

const prerender = (entries: [string, string][]): PrerenderManifest => ({
  routes: Object.fromEntries(entries.map(([path, srcRoute]) => [path, { srcRoute }])),
});

// vercel/turborepo apps/docs, Next 16.4.5.
const turboRoutes = routes(
  [],
  [
    ["/[lang]/og/[...slug]", "^/([^/]+?)/og/(.+?)(?:/)?$"],
    ["/[lang]/agents.md", "^/([^/]+?)/agents\\.md(?:/)?$"],
    ["/[lang]", "^/([^/]+?)(?:/)?$"],
  ]
);
const turboPrerender = prerender([
  ["/cn", "/[lang]"],
  ["/en", "/[lang]"],
]);

// nodejs/nodejs.org apps/site, Next 16.4.6. Next lists the more specific first.
const nodeRoutes = routes(
  ["/sitemap.xml"],
  [
    ["/[locale]/feed/[feed]", "^/([^/]+?)/feed/([^/]+?)(?:/)?$"],
    ["/[locale]", "^/([^/]+?)(?:/)?$"],
    ["/[locale]/[...path]", "^/([^/]+?)/(.+?)(?:/)?$"],
  ]
);
const nodePrerender = prerender([["/en/feed/blog.xml", "/[locale]/feed/[feed]"]]);

describe("donorPaths", () => {
  it("borrows the value of the same-named segment", () => {
    expect(donorPaths("/[lang]/agents.md", turboRoutes, turboPrerender)).toEqual(["/cn/agents.md", "/en/agents.md"]);
  });

  it("returns nothing when a segment is a catch-all", () => {
    expect(donorPaths("/[lang]/og/[...slug]", turboRoutes, turboPrerender)).toEqual([]);
  });

  it("returns nothing when the template has its own prerendered entry", () => {
    expect(donorPaths("/[lang]", turboRoutes, turboPrerender)).toEqual([]);
  });

  it("returns nothing when a segment name is shared by no other template", () => {
    expect(donorPaths("/[other]/x", turboRoutes, turboPrerender)).toEqual([]);
  });

  it("reads /en from the feed paths of another template", () => {
    expect(donorPaths("/[locale]", nodeRoutes, nodePrerender)).toEqual(["/en"]);
  });

  it("orders values by how many paths carry them, then localeCompare, and caps at 50", () => {
    const entries: [string, string][] = [
      ["/b/1", "/[lang]/[n]"],
      ["/b/2", "/[lang]/[n]"],
      ["/a/1", "/[lang]/[n]"],
      ["/c/1", "/[lang]/[n]"],
    ];
    expect(donorPaths("/[lang]/x", undefined, prerender(entries))).toEqual(["/b/x", "/a/x", "/c/x"]);
    const many = prerender(Array.from({ length: 80 }, (_, i) => [`/l${i}/1`, "/[lang]/[n]"] as [string, string]));
    expect(donorPaths("/[lang]/x", undefined, many)).toHaveLength(50);
  });
});

describe("pathsMatching", () => {
  it("matches /en for /[locale] from links, any host, ignoring query and hash", () => {
    expect(pathsMatching("/[locale]", nodeRoutes, ["/en", "https://nodejs.org/en?x=1#top", "/en/about"])).toEqual(["/en"]);
  });

  it("keeps /en/about but not the feed path that a more specific route owns", () => {
    expect(
      pathsMatching("/[locale]/[...path]", nodeRoutes, ["/en/feed/blog.xml", "/en/about", "https://nodejs.org/en/blog"])
    ).toEqual(["/en/about", "/en/blog"]);
  });

  it("excludes paths of a static route", () => {
    const manifest = routes(["/en/about"], [["/[locale]/[...path]", "^/([^/]+?)/(.+?)(?:/)?$"]]);
    expect(pathsMatching("/[locale]/[...path]", manifest, ["/en/about", "/en/blog"])).toEqual(["/en/blog"]);
  });

  it("ignores garbage references", () => {
    expect(
      pathsMatching("/[locale]", nodeRoutes, ["mailto:a@b.c", "#", "javascript:void(0)", "//cdn.example.com/x", "ftp://h/en", "about", ""])
    ).toEqual([]);
  });

  it("returns nothing for an unknown template and dedupes", () => {
    expect(pathsMatching("/nope", nodeRoutes, ["/en"])).toEqual([]);
    expect(pathsMatching("/[locale]", nodeRoutes, ["/en", "https://h/en", "/en/"])).toEqual(["/en", "/en/"]);
  });

  it("caps at 50", () => {
    const many = Array.from({ length: 80 }, (_, i) => `/l${i}`);
    expect(pathsMatching("/[locale]", nodeRoutes, many)).toHaveLength(50);
  });
});

describe("linksIn / locsIn / redirectTarget", () => {
  it("reads href values of anchors with both quote styles", () => {
    const html = `<a href="/en/about" class=x>A</a><A CLASS="y" href='/en/blog?a=1&amp;b=2'>B</A>
      <a data-href="/no">C</a><link href="/css"><a href=/en/download>D</a>`;
    expect(linksIn(html)).toEqual(["/en/about", "/en/blog?a=1&b=2", "/en/download"]);
  });

  it("reads loc text, entities and sitemap index entries", () => {
    const xml = `<urlset><url><loc>https://nodejs.org/en/a?x=1&amp;y=2</loc></url>
      <url><loc> https://nodejs.org/en/b </loc></url></urlset><sitemapindex><sitemap><loc>https://nodejs.org/s1.xml</loc></sitemap></sitemapindex>`;
    expect(locsIn(xml)).toEqual(["https://nodejs.org/en/a?x=1&y=2", "https://nodejs.org/en/b", "https://nodejs.org/s1.xml"]);
  });

  it("extracts the path of a Location value", () => {
    expect(redirectTarget("/en")).toBe("/en");
    expect(redirectTarget("https://nodejs.org/en?a=1")).toBe("/en");
    expect(redirectTarget("//other.example/en")).toBeNull();
    expect(redirectTarget("mailto:x@y.z")).toBeNull();
    expect(redirectTarget("en")).toBeNull();
  });
});

describe("candidatePaths", () => {
  it("orders by source and dedupes for /[locale]", () => {
    const result = candidatePaths("/[locale]", {
      routesManifest: nodeRoutes,
      prerenderManifest: nodePrerender,
      redirectLocations: ["/en", "/xx"],
      linkSources: [`<a href="/en">home</a><a href="/de">de</a>`],
      sitemapXml: "<loc>https://nodejs.org/en</loc><loc>https://nodejs.org/fr</loc>",
    });
    expect(result).toEqual([
      { path: "/en", source: "prerendered-by-segment" },
      { path: "/xx", source: "redirect" },
      { path: "/de", source: "link" },
      { path: "/fr", source: "sitemap" },
    ]);
  });

  it("finds /en/about etc. for the catch-all from links and sitemap, not the feed", () => {
    const result = candidatePaths("/[locale]/[...path]", {
      routesManifest: nodeRoutes,
      prerenderManifest: nodePrerender,
      linkSources: [`<a href="/en/about">a</a><a href="/en/blog">b</a><a href="/en/feed/blog.xml">f</a>`],
      sitemapXml: "<loc>https://nodejs.org/en/download</loc><loc>https://nodejs.org/en/feed/blog.xml</loc>",
    });
    expect(result).toEqual([
      { path: "/en/about", source: "link" },
      { path: "/en/blog", source: "link" },
      { path: "/en/download", source: "sitemap" },
    ]);
  });

  it("gives /cn and /en by segment for the turborepo handler", () => {
    expect(candidatePaths("/[lang]/agents.md", { routesManifest: turboRoutes, prerenderManifest: turboPrerender })).toEqual([
      { path: "/cn/agents.md", source: "prerendered-by-segment" },
      { path: "/en/agents.md", source: "prerendered-by-segment" },
    ]);
  });

  it("gives nothing by segment for the catch-all handler", () => {
    expect(candidatePaths("/[lang]/og/[...slug]", { routesManifest: turboRoutes, prerenderManifest: turboPrerender })).toEqual([]);
  });

  it("caps the total at 50", () => {
    const sitemapXml = Array.from({ length: 80 }, (_, i) => `<loc>https://h/l${i}</loc>`).join("");
    expect(candidatePaths("/[locale]", { routesManifest: nodeRoutes, prerenderManifest: undefined, sitemapXml })).toHaveLength(50);
  });
});

describe("donorSources", () => {
  it("names the template that gave a segment its value", () => {
    expect(donorSources("/[lang]/agents.md", "/cn/agents.md", turboPrerender)).toEqual([{ name: "lang", from: "/[lang]" }]);
    expect(donorSources("/[lang]/agents.md", "/xx/agents.md", turboPrerender)).toEqual([]);
  });
});
