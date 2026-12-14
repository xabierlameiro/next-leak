import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseSource } from "./ast.js";
import { parseJsonc } from "./jsonc.js";
import { aliasCandidates } from "./aliases.js";
import { appRoute, confirmation, coveredStaticRoute, pagesRoute, patternCovers, rankRoutes, readMatcher } from "./routes.js";

const app = path.resolve("/x/app");
const pages = path.resolve("/x/pages");

describe("route inference", () => {
  it("maps app files, dropping groups and parallel slots and keeping params", () => {
    expect(appRoute(app, path.join(app, "page.tsx"))).toBe("/");
    expect(appRoute(app, path.join(app, "(shop)", "cart", "page.jsx"))).toBe("/cart");
    expect(appRoute(app, path.join(app, "@modal", "photo", "page.tsx"))).toBe("/photo");
    expect(appRoute(app, path.join(app, "blog", "[slug]", "page.ts"))).toBe("/blog/[slug]");
    expect(appRoute(app, path.join(app, "docs", "[...p]", "page.js"))).toBe("/docs/[...p]");
    expect(appRoute(app, path.join(app, "docs", "[[...p]]", "route.ts"))).toBe("/docs/[[...p]]");
    expect(appRoute(app, path.join(app, "layout.tsx"))).toBeNull();
    expect(appRoute(app, path.join(app, "lib", "x.ts"))).toBeNull();
  });

  it("maps pages files", () => {
    expect(pagesRoute(pages, path.join(pages, "index.tsx"))).toBe("/");
    expect(pagesRoute(pages, path.join(pages, "blog", "index.tsx"))).toBe("/blog");
    expect(pagesRoute(pages, path.join(pages, "api", "ping.ts"))).toBe("/api/ping");
    expect(pagesRoute(pages, path.join(pages, "p", "[id].tsx"))).toBe("/p/[id]");
    for (const name of ["_app.tsx", "_document.tsx", "_error.tsx"]) {
      expect(pagesRoute(pages, path.join(pages, name))).toBeNull();
    }
  });

  it("prefers static, short routes", () => {
    expect(rankRoutes(["/b/[id]", "/zz", "/a", "/a"])).toEqual(["/a", "/zz", "/b/[id]"]);
  });
});

describe("confirmation", () => {
  it("joins up to three routes", () => {
    expect(confirmation(".", ["/d", "/c", "/b", "/a"]).command).toBe("npx next-leak . --routes /a,/b,/c");
  });
  it("notes sample params for a dynamic route only", () => {
    expect(confirmation(".", ["/a"]).note).toBeUndefined();
    expect(confirmation(".", ["/a/[id]"]).note).toContain("sample params");
  });
  it("drops --routes when no route reaches the file", () => {
    expect(confirmation("apps/web", [])).toEqual({
      command: "npx next-leak apps/web",
      note: "no route was found that imports this file",
    });
  });
  it("quotes a path with spaces", () => {
    expect(confirmation("my app", []).command).toBe("npx next-leak 'my app'");
  });
});

describe("middleware matcher", () => {
  const matcherOf = (source: string) => {
    const parsed = parseSource(source, "proxy.ts");
    if (!parsed.ok) throw new Error("fixture does not parse");
    return readMatcher(parsed.program);
  };

  it("reads a string, an array of strings, none, and gives up on the rest", () => {
    expect(matcherOf("export const config = { matcher: '/a/:path*' }")).toEqual({ kind: "patterns", patterns: ["/a/:path*"] });
    expect(matcherOf("export const config = { matcher: ['/a', '/b'] }")).toEqual({ kind: "patterns", patterns: ["/a", "/b"] });
    expect(matcherOf("export const config = {}")).toEqual({ kind: "all" });
    expect(matcherOf("export function proxy() {}")).toEqual({ kind: "all" });
    expect(matcherOf("const m = ['/a']; export const config = { matcher: m }")).toEqual({ kind: "unreadable" });
    expect(matcherOf("export const config = { matcher: [{ source: '/a' }] }")).toEqual({ kind: "unreadable" });
  });

  it("matches by prefix after stripping parameters", () => {
    expect(patternCovers("/dashboard/:path*", "/dashboard")).toBe(true);
    expect(patternCovers("/dashboard/:path*", "/dashboard/x")).toBe(true);
    expect(patternCovers("/dashboard/:path*", "/dashboards")).toBe(false);
    expect(patternCovers("/about", "/about")).toBe(true);
    expect(patternCovers("/about", "/about/x")).toBe(false);
    expect(patternCovers("/", "/a")).toBe(false);
    expect(patternCovers("/:path*", "/a")).toBe(true);
    expect(patternCovers("/((?!api).*)", "/a")).toBeNull();
  });

  it("names a static covered route", () => {
    const routes = ["/", "/a/[id]", "/dashboard", "/dashboard/x"];
    expect(coveredStaticRoute({ kind: "patterns", patterns: ["/dashboard/:path*"] }, routes)).toBe("/dashboard");
    expect(coveredStaticRoute({ kind: "patterns", patterns: ["/nope"] }, routes)).toBeNull();
    expect(coveredStaticRoute({ kind: "unreadable" }, routes)).toBeNull();
    expect(coveredStaticRoute({ kind: "all" }, routes)).toBe("/");
  });
});

describe("tsconfig text", () => {
  it("reads comments and trailing commas without touching strings", () => {
    expect(parseJsonc('{ // c\n "a": "http://x/*y*/", /* b */ "b": [1,], }')).toEqual({ a: "http://x/*y*/", b: [1] });
    expect(parseJsonc("not json")).toBeNull();
  });

  it("expands path patterns and baseUrl", () => {
    const aliases = { paths: [{ pattern: "@/*", targets: [path.resolve("/r/src/*")] }], baseUrl: path.resolve("/r") };
    expect(aliasCandidates("@/lib/a", aliases)).toEqual([path.resolve("/r/src/lib/a"), path.resolve("/r/@/lib/a")]);
  });
});
