import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { discoverPagesRoutes, discoverRoutes, type DiscoveredRoute } from "./manifests.js";
import { renderModeOf, type RenderMode, type RenderModeBuild } from "./render-mode.js";

// Trimmed copies of what `next build` (output: "standalone") wrote for a small
// app with one route of each kind, so the rules are checked against the real
// manifest shapes and not against what the code expects them to be.
const load = (name: string): RenderModeBuild =>
  JSON.parse(readFileSync(new URL(`./__fixtures__/render-mode/${name}.json`, import.meta.url), "utf8")) as RenderModeBuild;

const routesOf = (build: RenderModeBuild): Map<string, DiscoveredRoute> =>
  new Map([...discoverRoutes(build.appPaths), ...discoverPagesRoutes(build.pages)].map((r) => [r.path, r]));

describe("renderModeOf on a Next 16.5.0 build", () => {
  const build = load("next-16.5.0");
  const routes = routesOf(build);
  const modeOf = (path: string): RenderMode => {
    const route = routes.get(path);
    if (route === undefined) {
      throw new Error(`fixture has no route ${path}`);
    }
    return renderModeOf(route, build);
  };

  it.each([
    ["/static", "static"],
    ["/revalidated", "revalidated"],
    ["/forced", "per-request"],
    ["/dyn-false/[id]", "static"],
    ["/dyn-true/[id]", "per-request"],
    ["/api/forcestatic", "static"],
    ["/api/revalidated", "revalidated"],
    // A plain GET handler is not prerendered since Next 15.
    ["/api/static", "per-request"],
    ["/api/dynamic", "per-request"],
    ["/plain", "static"],
    ["/gsp", "static"],
    ["/gsp-rev", "revalidated"],
    ["/gspaths/[id]", "static"],
    ["/blocking/[id]", "per-request"],
    ["/ssr", "per-request"],
  ] as const)("%s is %s", (path, expected) => {
    expect(modeOf(path)).toBe(expected);
  });

  it("is per-request for a rewrite and for a build with no prerender manifest", () => {
    expect(renderModeOf({ path: "/x", kind: "rewrite", dynamic: false }, build)).toBe("per-request");
    expect(renderModeOf(routes.get("/static") as DiscoveredRoute, { ...build, prerender: undefined })).toBe(
      "per-request"
    );
  });

  it("is per-request for a path no manifest lists", () => {
    expect(renderModeOf({ path: "/nope", kind: "page", dynamic: false }, build)).toBe("per-request");
  });

  it("is per-request for a template whose manifest entry is missing", () => {
    const trimmed = { ...build, prerender: { ...build.prerender, dynamicRoutes: {} } };
    expect(renderModeOf(routes.get("/dyn-false/[id]") as DiscoveredRoute, trimmed)).toBe("per-request");
  });

  it("is per-request for a closed template with nothing prerendered", () => {
    const empty = { ...build, prerender: { ...build.prerender, routes: {} } };
    expect(renderModeOf(routes.get("/dyn-false/[id]") as DiscoveredRoute, empty)).toBe("per-request");
  });

  it("is revalidated when only one concrete path carries a period", () => {
    const first = build.prerender?.routes?.["/dyn-false/a"];
    const mixed = {
      ...build,
      prerender: {
        ...build.prerender,
        routes: { ...build.prerender?.routes, "/dyn-false/a": { ...first, initialRevalidateSeconds: 10 } },
      },
    };
    expect(renderModeOf(routes.get("/dyn-false/[id]") as DiscoveredRoute, mixed)).toBe("revalidated");
  });

  it("finds a Pages Router page listed under each locale", () => {
    const i18n = {
      ...build,
      pages: { "/en/plain": "pages/en/plain.html", "/es/plain": "pages/es/plain.html" },
      appPaths: {},
      routes: { version: 3, basePath: "", staticRoutes: [], dynamicRoutes: [], i18n: { locales: ["en", "es"] } },
    };
    expect(renderModeOf({ path: "/plain", kind: "page", dynamic: false }, i18n)).toBe("static");
  });
});

describe("renderModeOf on a Next 16.5.0 build with cacheComponents", () => {
  const build = load("next-16.5.0-cache-components");
  const routes = routesOf(build);

  it("treats a page with a dynamic hole as per-request although it never revalidates", () => {
    // `/ppr` is prerendered with initialRevalidateSeconds false, compute
    // "resuming": the shell is static and the rest runs on every request.
    expect(renderModeOf(routes.get("/ppr") as DiscoveredRoute, build)).toBe("per-request");
  });

  it("keeps a fully static page static", () => {
    expect(renderModeOf(routes.get("/static") as DiscoveredRoute, build)).toBe("static");
  });

  it("keeps a template that renders other params on demand per-request", () => {
    expect(renderModeOf(routes.get("/dyn-true/[id]") as DiscoveredRoute, build)).toBe("per-request");
  });
});
