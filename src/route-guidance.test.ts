import { describe, expect, it } from "vitest";
import {
  hasPlaceholders,
  prerenderedErrorStatus,
  prerenderedPathsFor,
  renderConfigSkeleton,
  sampleValuesFromManifest,
  varyingValueFrom,
  servedPath,
  withBasePath,
  withTrailingSlash,
  writtenConfigNote,
} from "./route-guidance.js";
import { prerenderManifestSchema } from "./manifests.js";

// The real shape of the vercel/next.js#96533 build: concrete paths pointing
// back at their template through srcRoute.
const MANIFEST = prerenderManifestSchema.parse({
  routes: {
    "/posts/post-0": { initialRevalidateSeconds: 3600, srcRoute: "/posts/[slug]" },
    "/posts/post-1": { initialRevalidateSeconds: 3600, srcRoute: "/posts/[slug]" },
    "/docs/a/b": { initialRevalidateSeconds: 60, srcRoute: "/docs/[...path]" },
  },
  preview: { previewModeId: "x" },
});

describe("prerenderedPathsFor", () => {
  it("lists the paths the build prerendered for a template, sorted", () => {
    expect(prerenderedPathsFor(MANIFEST, "/posts/[slug]")).toEqual(["/posts/post-0", "/posts/post-1"]);
    expect(prerenderedPathsFor(MANIFEST, "/docs/[...path]")).toEqual(["/docs/a/b"]);
  });

  it("stops at the limit", () => {
    expect(prerenderedPathsFor(MANIFEST, "/posts/[slug]", 1)).toEqual(["/posts/post-0"]);
  });

  it("encodes what a request line cannot carry", () => {
    const manifest = prerenderManifestSchema.parse({
      routes: { "/blog/año nuevo": { srcRoute: "/blog/[slug]" } },
    });
    expect(prerenderedPathsFor(manifest, "/blog/[slug]")).toEqual(["/blog/a%C3%B1o%20nuevo"]);
  });

  // As Next 16.5.3 listed the slugs `c#`, `100%` and `ñu`.
  it("does not encode twice what the manifest lists encoded", () => {
    const manifest = prerenderManifestSchema.parse({
      routes: Object.fromEntries(["/blog/c%23", "/blog/c%2523", "/blog/100%", "/blog/a%20b", "/blog/ñu"].map((path) => [path, { srcRoute: "/blog/[slug]" }])),
    });
    expect(prerenderedPathsFor(manifest, "/blog/[slug]").sort()).toEqual([
      "/blog/%C3%B1u",
      "/blog/100%25",
      "/blog/a%2520b",
      "/blog/c%23",
      "/blog/c%2523",
    ]);
  });

  it("has nothing for a static route, an unknown template or a missing manifest", () => {
    expect(prerenderedPathsFor(MANIFEST, "/posts/post-0")).toEqual([]);
    expect(prerenderedPathsFor(MANIFEST, "/other/[id]")).toEqual([]);
    expect(prerenderedPathsFor(undefined, "/posts/[slug]")).toEqual([]);
  });
});

describe("paths the build prerendered as error pages", () => {
  const manifest = prerenderManifestSchema.parse({
    routes: {
      "/blog/a": { srcRoute: "/blog/[slug]", buildStatus: 404 },
      "/blog/b": { srcRoute: "/blog/[slug]", buildStatus: 404 },
      "/docs/a": { srcRoute: "/docs/[slug]", buildStatus: 404 },
      "/docs/b": { srcRoute: "/docs/[slug]" },
    },
  });

  it("are left out of the paths to request", () => {
    expect(prerenderedPathsFor(manifest, "/blog/[slug]")).toEqual([]);
    expect(prerenderedPathsFor(manifest, "/docs/[slug]")).toEqual(["/docs/b"]);
  });

  it("give their status only when the route has nothing else", () => {
    expect(prerenderedErrorStatus(manifest, "/blog/[slug]")).toBe(404);
    expect(prerenderedErrorStatus(manifest, "/docs/[slug]")).toBeNull();
    expect(prerenderedErrorStatus(manifest, "/none/[slug]")).toBeNull();
  });
});

describe("withTrailingSlash", () => {
  it("leaves paths alone unless the app sets trailingSlash", () => {
    expect(withTrailingSlash("/about", undefined)).toBe("/about");
    expect(withTrailingSlash("/about", false)).toBe("/about");
  });

  it("adds the slash Next would redirect to", () => {
    expect(withTrailingSlash("/about", true)).toBe("/about/");
    expect(withTrailingSlash("/tags/book/page/1", true)).toBe("/tags/book/page/1/");
    expect(withTrailingSlash("/posts/post-{n}", true)).toBe("/posts/post-{n}/");
    expect(withTrailingSlash("/search?q=a.b", true)).toBe("/search/?q=a.b");
  });

  it("leaves the root, slashed paths and file-like paths as they are", () => {
    expect(withTrailingSlash("/", true)).toBe("/");
    expect(withTrailingSlash("/about/", true)).toBe("/about/");
    expect(withTrailingSlash("/robots.txt", true)).toBe("/robots.txt");
    expect(withTrailingSlash("/feeds/atom.xml", true)).toBe("/feeds/atom.xml");
  });
});

describe("withBasePath", () => {
  it("leaves paths alone when the app has no base path", () => {
    expect(withBasePath("/about", "")).toBe("/about");
    expect(withBasePath("/about", undefined)).toBe("/about");
  });

  it("puts routes under the base path, and the root at the base path itself", () => {
    expect(withBasePath("/about", "/docs")).toBe("/docs/about");
    expect(withBasePath("/api/items/{n}", "/docs")).toBe("/docs/api/items/{n}");
    expect(withBasePath("/", "/docs")).toBe("/docs");
    expect(withBasePath("/?page=2", "/docs")).toBe("/docs?page=2");
  });

  it("combines with trailingSlash the way Next serves it", () => {
    const target = { routes: { basePath: "/docs" }, trailingSlash: true };
    expect(servedPath("/", target)).toBe("/docs/");
    expect(servedPath("/about", target)).toBe("/docs/about/");
    expect(servedPath("/robots.txt", target)).toBe("/docs/robots.txt");
    expect(servedPath("/about", {})).toBe("/about");
  });
});

describe("sampleValuesFromManifest", () => {
  it("lifts a real value the build already prerendered", () => {
    expect(sampleValuesFromManifest(MANIFEST, "/posts/[slug]")).toEqual({ slug: "post-0" });
  });

  it("gives a catch-all every remaining segment", () => {
    expect(sampleValuesFromManifest(MANIFEST, "/docs/[...path]")).toEqual({ path: "a/b" });
  });

  it("returns nothing for a template the build did not prerender", () => {
    expect(sampleValuesFromManifest(MANIFEST, "/users/[id]")).toBeNull();
  });

  it("returns nothing without a manifest", () => {
    expect(sampleValuesFromManifest(undefined, "/posts/[slug]")).toBeNull();
  });
});

describe("renderConfigSkeleton", () => {
  // The prerendered value gives the shape; it must not give the value, or
  // every request serves the same warm cache entry and the route reads flat.
  it("writes a config whose value moves, keeping the shape the build knows", () => {
    const skeleton = renderConfigSkeleton(["/posts/[slug]"], MANIFEST);
    if (skeleton === null) throw new Error("expected a skeleton");

    expect(JSON.parse(skeleton)).toEqual({ routes: { "/posts/[slug]": { slug: "post-{n}" } } });
    expect(hasPlaceholders(skeleton)).toBe(false);
  });

  it("never proposes a value the build already prerendered", () => {
    const skeleton = renderConfigSkeleton(["/posts/[slug]", "/docs/[...path]"], MANIFEST);
    if (skeleton === null) throw new Error("expected a skeleton");

    const { routes } = JSON.parse(skeleton) as { routes: Record<string, Record<string, string>> };
    for (const values of Object.values(routes)) {
      for (const value of Object.values(values)) {
        expect(Object.keys(MANIFEST.routes ?? {})).not.toContain(`/posts/${value}`);
        expect(value).toContain("{n}");
      }
    }
  });

  it("marks what the user has to fill in when the build knows nothing", () => {
    const skeleton = renderConfigSkeleton(["/users/[id]"], MANIFEST);
    if (skeleton === null) throw new Error("expected a skeleton");

    expect(JSON.parse(skeleton).routes["/users/[id]"].id).toBe("REPLACE-ME-{n}");
    expect(hasPlaceholders(skeleton)).toBe(true);
  });

  it("makes the placeholder move, so filling it in does not pin one key", () => {
    // vercel/next.js#99335: the build prerendered nothing, the skeleton said
    // `REPLACE-ME`, and a fixed slug measures a single cache entry.
    const skeleton = renderConfigSkeleton(["/blog/[slug]", "/[lang]/docs/[...path]"]);
    if (skeleton === null) throw new Error("expected a skeleton");

    const { routes } = JSON.parse(skeleton) as { routes: Record<string, Record<string, string>> };
    expect(routes).toEqual({
      "/blog/[slug]": { slug: "REPLACE-ME-{n}" },
      "/[lang]/docs/[...path]": { lang: "REPLACE-ME-{n}", path: "REPLACE-ME-{n}" },
    });
  });

  it("tells whoever fills a placeholder in to keep it moving", () => {
    const skeleton = renderConfigSkeleton(["/blog/[slug]"]);
    if (skeleton === null) throw new Error("expected a skeleton");
    const note = writtenConfigNote(skeleton);

    expect(note).toContain("replace each REPLACE-ME");
    expect(note).toContain("keep the `-{n}` after it");
  });

  it("explains the marker when every value came from the build", () => {
    const skeleton = renderConfigSkeleton(["/posts/[slug]"], MANIFEST);
    if (skeleton === null) throw new Error("expected a skeleton");
    const note = writtenConfigNote(skeleton);

    expect(note).toContain("`{n}` gives every request a different value");
    expect(note).not.toContain("REPLACE-ME");
  });

  it("names every segment of a multi-parameter route", () => {
    const skeleton = renderConfigSkeleton(["/[lang]/candidate/[candidateId]"]);
    if (skeleton === null) throw new Error("expected a skeleton");

    expect(Object.keys(JSON.parse(skeleton).routes["/[lang]/candidate/[candidateId]"])).toEqual([
      "lang",
      "candidateId",
    ]);
  });

  it("covers several skipped routes in one file", () => {
    const skeleton = renderConfigSkeleton(["/posts/[slug]", "/users/[id]"], MANIFEST);
    if (skeleton === null) throw new Error("expected a skeleton");

    expect(Object.keys(JSON.parse(skeleton).routes)).toHaveLength(2);
  });

  it("returns nothing when no route needs configuring", () => {
    expect(renderConfigSkeleton(["/about"], MANIFEST)).toBeNull();
    expect(renderConfigSkeleton([])).toBeNull();
  });

  it("is valid JSON the user can paste unchanged", () => {
    const skeleton = renderConfigSkeleton(["/posts/[slug]"], MANIFEST);
    expect(() => JSON.parse(skeleton ?? "")).not.toThrow();
  });
});

describe("varyingValueFrom", () => {
  // The whole point: a prerendered value measures the cache, not the route.
  it("replaces a trailing number so the prefix the app routes on survives", () => {
    expect(varyingValueFrom("post-0")).toBe("post-{n}");
    expect(varyingValueFrom("item-42")).toBe("item-{n}");
  });

  it("appends a moving tail when there is no trailing number", () => {
    expect(varyingValueFrom("seed")).toBe("seed-{n}");
  });

  it("keeps a catch-all's remaining segments addressable", () => {
    expect(varyingValueFrom("a/b")).toBe("a/b-{n}");
  });

  // A value that is nothing but digits has no prefix to preserve, so keeping
  // it whole is the only way the app still recognises the shape.
  it("does not strip a value that is only digits", () => {
    expect(varyingValueFrom("42")).toBe("42-{n}");
  });

  it("always produces a value that varies", () => {
    for (const prerendered of ["post-0", "seed", "a/b", "42", "x-1-2"]) {
      expect(varyingValueFrom(prerendered)).toContain("{n}");
    }
  });
});
