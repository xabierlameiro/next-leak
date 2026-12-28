import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readAliases } from "./aliases.js";
import { parseJsonc } from "./jsonc.js";
import { appRoute, patternCovers } from "./routes.js";
import { scanApp, type Finding } from "./scan.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function app(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "nl-precision-"));
  dirs.push(dir);
  for (const [name, text] of Object.entries({ "package.json": "{}", ...files })) {
    const file = path.join(dir, name);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
  }
  return dir;
}

const scan = (files: Record<string, string>) => scanApp({ appDir: app(files), appPath: ".", candidates: true });

async function candidates(rule: string, files: Record<string, string>): Promise<Finding[]> {
  return ((await scan(files)).candidates ?? []).filter((finding) => finding.rule === rule);
}

const LEAK = "export const f = () => { performance.mark('m'); };";
const PAGE = "export default () => null;";

describe("routes a finding is reached by", () => {
  it("does not attach a layout to route handlers, which render none", async () => {
    const report = await scan({
      "app/layout.tsx": LEAK,
      "app/blog/page.tsx": PAGE,
      "app/api/health/route.ts": "export const GET = () => new Response();",
    });
    expect(report.findings[0]?.routes).toEqual(["/blog"]);
  });

  it("gives /api-docs its _app, and no /api route one", async () => {
    const report = await scan({
      "pages/_app.tsx": LEAK,
      "pages/api-docs.tsx": PAGE,
      "pages/api/index.ts": PAGE,
      "pages/api/ping.ts": PAGE,
    });
    expect(report.findings[0]?.routes).toEqual(["/api-docs"]);
  });

  it("does not follow an import the compiler erases", async () => {
    const report = await scan({
      "lib/perf.ts": `export type T = 1;\n${LEAK}`,
      "app/types/page.tsx": `import type { T } from "../../lib/perf";\n${PAGE}`,
      "app/inline/page.tsx": `import { type T } from "../../lib/perf";\n${PAGE}`,
      "app/reexport/page.tsx": `export type { T } from "../../lib/perf";\n${PAGE}`,
      "app/mixed/page.tsx": `import { type T, f } from "../../lib/perf";\n${PAGE}`,
      "app/effect/page.tsx": `import "../../lib/perf";\n${PAGE}`,
    });
    expect(report.findings[0]?.routes).toEqual(["/mixed", "/effect"].sort((a, b) => a.length - b.length));
  });

  it("names no route for a private folder or an intercepting one", () => {
    const root = path.resolve("/x/app");
    const route = (...parts: string[]) => appRoute(root, path.join(root, ...parts));
    expect(route("_lib", "page.tsx")).toBeNull();
    expect(route("shop", "_parts", "deep", "page.tsx")).toBeNull();
    expect(route("feed", "(.)photo", "page.tsx")).toBeNull();
    expect(route("feed", "(..)(..)photo", "page.tsx")).toBeNull();
    expect(route("(...)photo", "[id]", "page.tsx")).toBeNull();
    expect(route("(shop)", "my_cart", "page.tsx")).toBe("/my_cart");
  });

  it("resolves `.`, `..` and a trailing slash to the directory's index, not to a file beside it", async () => {
    for (const specifier of [".", "./", "../lib", "../lib/"]) {
      const report = await scan({
        "app/page.tsx": 'import "../lib/a";\nexport default () => null;',
        "lib/a.ts": `import "${specifier}";`,
        "lib/index.ts": LEAK,
        ...(specifier === "../lib" ? {} : { "lib.ts": "export {};" }),
      });
      expect(report.findings.map((finding) => finding.file), specifier).toEqual(["lib/index.ts"]);
    }
  });
});

describe("the proxy", () => {
  it("is named for a file only it imports", async () => {
    const report = await scan({
      "proxy.ts": 'import "./lib/s";\nexport const config = { matcher: "/dash/:path*" };\nexport function proxy() {}',
      "lib/s.ts": LEAK,
      "app/dash/page.tsx": PAGE,
    });
    expect(report.findings[0]).toMatchObject({
      routes: [],
      command: "npx next-leak . --routes /dash",
      note: "proxy.ts imports this file, and every route its matcher covers goes through it; /dash is one of them",
    });
  });

  it("keeps the routes of a file a page imports too", async () => {
    const report = await scan({
      "proxy.ts": 'import "./lib/s";\nexport function proxy() {}',
      "lib/s.ts": LEAK,
      "app/dash/page.tsx": `import "../../lib/s";\n${PAGE}`,
    });
    expect(report.findings[0]?.routes).toEqual(["/dash"]);
    expect(report.findings[0]?.note).toBeUndefined();
  });

  it("says a matcher it cannot evaluate was not read, not that it covers nothing", async () => {
    const withMatcher = async (matcher: string) =>
      (
        await scan({
          "proxy.ts": `export const config = { matcher: ${matcher} };\nexport function proxy() { performance.mark("m"); }`,
          "app/about/page.tsx": PAGE,
        })
      ).findings[0]?.note;
    expect(await withMatcher('"/((?!api|_next/static).*)"')).toContain("the matcher could not be read");
    expect(await withMatcher('["/nope", "/:lang/x"]')).toContain("the matcher could not be read");
    expect(await withMatcher('"/nope"')).toContain("no static route of the app is covered by its matcher");
    expect(await withMatcher('["/((?!api).*)", "/about"]')).toContain("/about is one of them");
  });

  it("counts the segments a parameter stands for", () => {
    const covered = (pattern: string) =>
      ["/a", "/a/b", "/a/b/c", "/ab"].filter((route) => patternCovers(pattern, route) === true);
    expect(covered("/a/:id")).toEqual(["/a/b"]);
    expect(covered("/a/:id?")).toEqual(["/a", "/a/b"]);
    expect(covered("/a/:id+")).toEqual(["/a/b", "/a/b/c"]);
    expect(covered("/a/:id*")).toEqual(["/a", "/a/b", "/a/b/c"]);
    expect(patternCovers("/:id", "/")).toBe(false);
    expect(patternCovers("/:path*", "/")).toBe(true);
    expect(patternCovers("/a-:id", "/a-b")).toBeNull();
    expect(patternCovers("/a{/:id}?", "/a")).toBeNull();
  });
});

describe("next.config", () => {
  const AXIOS = {
    "proxy.ts": 'import axios from "axios";\nexport async function proxy(r) { await axios.get("/", { signal: r.signal }); }',
    "app/page.tsx": PAGE,
  };

  it("does not take a commented-out setting for a set one", async () => {
    const off = await scan({
      ...AXIOS,
      "next.config.ts": "export default {\n  experimental: {\n    // turbopackScopeHoisting: false,\n  } };",
    });
    expect(off.skipped).toEqual([]);
    expect(off.findings.map((finding) => finding.rule)).toEqual(["axios-signal-in-proxy"]);
    const cast = await scan({ ...AXIOS, "next.config.ts": "export default { experimental: { turbopackScopeHoisting: false as const } };" });
    const on = await scan({ ...AXIOS, "next.config.ts": 'export default { experimental: { "turbopackScopeHoisting": false } };' });
    for (const report of [cast, on]) expect(report.skipped.map((entry) => entry.rule)).toEqual(["axios-signal-in-proxy"]);
    const enabled = await scan({ ...AXIOS, "next.config.ts": "export default { experimental: { turbopackScopeHoisting: true } };" });
    expect(enabled.skipped).toEqual([]);
  });
});

describe("generated files", () => {
  const scanned = async (comment: string) =>
    (await scan({ "app/page.tsx": `${comment}\n${LEAK}\nexport default f;` })).findings.length === 1;

  it("reads a handwritten file whose first comment mentions auto-generated things", async () => {
    expect(await scanned("// Serves the auto-generated social preview images.")).toBe(true);
    expect(await scanned("/** Lists every auto-generated slug. */")).toBe(true);
    expect(await scanned("// Serves the social images,\n// auto-generated ones included.")).toBe(true);
    expect(await scanned("// Auto-generated slugs are listed here")).toBe(true);
  });

  it("skips one that says it was generated", async () => {
    for (const comment of [
      "// @generated",
      "/* This file is generated by protoc */",
      "// This file is auto-generated, do not edit",
      "/** This is an auto-generated file. */",
      "// auto-generated",
      "// @ts-nocheck\n// Auto-generated by openapi-typescript",
      "/**\n * API client.\n * Auto-generated by openapi.\n */",
      "/**\n * Auto-generated by graphql-codegen\n */",
      "/* eslint-disable -- auto-generated client. DO NOT EDIT. */",
      "// Do not modify: auto-generated types",
    ]) {
      expect(await scanned(comment), comment).toBe(false);
    }
  });
});

describe("tsconfig", () => {
  it("reads every entry of an extends array, the last one winning", () => {
    const dir = app({
      "tsconfig.json": '{ "extends": ["@tsconfig/next", "./a.json", "./b"] }',
      "a.json": '{ "compilerOptions": { "baseUrl": "./from-a", "paths": { "@/*": ["a/*"] } } }',
      "b.json": '{ "compilerOptions": { "paths": { "@/*": ["b/*"] } } }',
    });
    expect(readAliases(dir)).toEqual({
      baseUrl: path.join(dir, "from-a"),
      paths: [{ pattern: "@/*", targets: [path.join(dir, "from-a", "b/*")] }],
    });
  });

  it("prefers the config's own options, follows a chain and survives a cycle", () => {
    const dir = app({
      "tsconfig.json": '{ "extends": "./cfg/base.json", "compilerOptions": { "paths": { "~/*": ["./src/*"] } } }',
      "cfg/base.json": '{ "extends": "../tsconfig.json", "compilerOptions": { "paths": { "@/*": ["./*"] } } }',
    });
    expect(readAliases(dir)).toEqual({
      baseUrl: null,
      paths: [{ pattern: "~/*", targets: [path.join(dir, "src/*")] }],
    });
  });

  it("drops trailing commas and leaves the ones inside strings", () => {
    expect(parseJsonc('{ "a": ["x,]", "y,}", ], "b": { "c": 1 /* x */ , // y\n }, }')).toEqual({ a: ["x,]", "y,}"], b: { c: 1 } });
  });
});

describe("matchers", () => {
  it("leaves marks and intervals of a React effect out, which never run on the server", async () => {
    const source = (body: string) => ({ "app/page.tsx": `"use client";\nexport default function P() { ${body} return null; }` });
    expect((await scan(source('useEffect(() => { performance.mark("m"); });'))).findings).toEqual([]);
    expect((await scan(source('performance.mark("m");'))).findings).toHaveLength(1);
    expect(await candidates("interval-never-cleared", source("useEffect(() => { setInterval(f, 1); }, []);"))).toEqual([]);
    expect(await candidates("interval-never-cleared", source("setInterval(f, 1);"))).toHaveLength(1);
  });

  it("tells a module collection from a local of the same name", async () => {
    const flagged = async (body: string) =>
      (await candidates("module-collection-only-added", { "app/page.tsx": `const rows = [];\n${body}\nexport default f;` })).length === 1;
    expect(await flagged("function f() { rows.push(1); }")).toBe(true);
    expect(await flagged("function f() { const rows = []; rows.push(1); }")).toBe(false);
    expect(await flagged("function f(rows) { rows.push(1); }")).toBe(false);
    expect(await flagged("function f({ a: [rows] }) { rows.push(1); }")).toBe(false);
    expect(await flagged("function f(k) { switch (k) { case 1: const rows = []; rows.push(1); } }")).toBe(false);
    expect(await flagged("function f() { for (const rows of [[]]) rows.push(1); }")).toBe(false);
    // Emptying a local does not bound the module's own.
    expect(await flagged("function f() { rows.push(1); }\nfunction g() { const rows = []; rows.pop(); }")).toBe(true);
    expect(await flagged("function f() { rows?.push(1); }")).toBe(true);
    expect(await flagged("function f() { rows.push(1); rows?.splice(0); }")).toBe(false);
  });

  it("does not call a write to one fixed slot an addition", async () => {
    const flagged = async (body: string) =>
      (await candidates("module-collection-only-added", { "app/page.tsx": `const hits = [0, 0];\n${body}\nexport default f;` })).length === 1;
    expect(await flagged("function f() { hits[0] += 1; }")).toBe(false);
    expect(await flagged("function f(id) { hits[id] = 1; }")).toBe(true);
  });

  it("counts a controller an axios call takes its signal from as axios's", async () => {
    const found = async (body: string) =>
      (
        await candidates("abort-signal-per-request-proxy", {
          "proxy.ts": `import axios from "axios";\n${body}`,
          "app/page.tsx": PAGE,
        })
      ).length;
    expect(await found("export async function proxy() { const c = new AbortController(); await axios.get('/', { signal: c.signal }); }")).toBe(0);
    expect(await found("export async function proxy() { const signal = AbortSignal.timeout(5); await axios.get('/', { signal }); }")).toBe(0);
    expect(await found("export async function proxy() { const c = new AbortController(); await fetch('/', { signal: c.signal }); }")).toBe(1);
    expect(
      await found(
        "export async function proxy() { const c = new AbortController(); await axios.get('/', { signal: c.signal }); await fetch('/', { signal: c.signal }); }"
      )
    ).toBe(1);
    // The same name in another function is another controller.
    expect(
      await found(
        "async function a() { const c = new AbortController(); await axios.get('/', { signal: c.signal }); }\n" +
          "export async function proxy() { const c = new AbortController(); await fetch('/', { signal: c.signal }); }"
      )
    ).toBe(1);
  });
});
