import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { HeapSample } from "./control-server.js";
import {
  compileOrder,
  defaultDeps,
  formatDevCompile,
  runDevCompile,
  summarizeCompile,
  type DevCompileDeps,
} from "./dev-compile.js";

const MB = 1024 * 1024;

const sample = (rssMb: number, heapMb = 70): HeapSample => ({
  gcExposed: true,
  heapUsed: heapMb * MB,
  rss: rssMb * MB,
  external: 0,
  arrayBuffers: 0,
});

type Fake = {
  deps: DevCompileDeps;
  requests: string[];
  launched: Array<Record<string, unknown>>;
  closed: () => boolean;
};

/** A dev server whose rss after each collection follows `rssAfterGc`. */
async function fake(
  appPaths: Record<string, string>,
  rssAfterGc: number[],
  overrides: Partial<DevCompileDeps> = {}
): Promise<Fake & { appDir: string }> {
  const appDir = await mkdtemp(path.join(tmpdir(), "next-leak-compile-"));
  const requests: string[] = [];
  const launched: Array<Record<string, unknown>> = [];
  let closed = false;
  let reading = 0;
  const deps: DevCompileDeps = {
    target: async () => ({ appDir, nextBin: "/app/node_modules/next/dist/bin/next", appPaths, pages: {} }),
    launch: async (options) => {
      launched.push(options as unknown as Record<string, unknown>);
      return {
        pid: 1,
        appPort: 4000,
        controlPort: 4001,
        controlToken: "t",
        explainExit: async () => null,
        close: async () => {
          closed = true;
        },
      };
    },
    gc: async () => sample(rssAfterGc[Math.min(reading++, rssAfterGc.length - 1)] ?? 0),
    freePort: async () => 4000,
    nextVersion: async () => "16.3.5",
    request: async (url) => {
      requests.push(new URL(url).pathname);
      return 200;
    },
    ...overrides,
  };
  return { appDir, deps, requests, launched, closed: () => closed };
}

describe("compileOrder", () => {
  it("takes pages and route handlers in turn, each by path", () => {
    const routes = [
      { path: "/api/b", kind: "route-handler" as const, dynamic: false },
      { path: "/z", kind: "page" as const, dynamic: false },
      { path: "/api/a", kind: "route-handler" as const, dynamic: false },
      { path: "/a", kind: "page" as const, dynamic: false },
      { path: "/api/c", kind: "route-handler" as const, dynamic: false },
    ];
    expect(compileOrder(routes).map((route) => route.path)).toEqual(["/a", "/api/a", "/z", "/api/b", "/api/c"]);
  });
});

describe("runDevCompile", () => {
  it("requests the routes under the app's base path", async () => {
    const { appDir, deps, requests } = await fake({ "/page": "app/page.js", "/a/page": "app/a/page.js" }, [100]);
    const target = await deps.target(appDir);
    await runDevCompile(
      { appDir, bootstrapPath: "/b.js" },
      { ...deps, target: async () => ({ ...target, basePath: "/docs", trailingSlash: true }) }
    );
    expect(new Set(requests)).toEqual(new Set(["/docs/", "/docs/a/"]));
  });

  it("compiles each route once in one dev server, reads after each, then asks for all again", async () => {
    const f = await fake(
      { "/a/page": "app/a/page.js", "/api/h/route": "app/api/h/route.js" },
      [400, 430, 520, 515]
    );
    const progress: string[] = [];
    const result = await runDevCompile(
      { appDir: f.appDir, bootstrapPath: "/b.js", maxOldSpaceMb: 2048, onProgress: (line) => progress.push(line) },
      f.deps
    );

    expect(f.launched).toHaveLength(1);
    expect(f.launched[0]).toMatchObject({
      dev: { appDir: f.appDir },
      readyPath: "/__next-leak-ready",
      maxOldSpaceMb: 2048,
    });
    // First request compiles, two settle; the last two are the second pass.
    expect(f.requests).toEqual(["/a", "/a", "/a", "/api/h", "/api/h", "/api/h", "/a", "/api/h"]);
    expect(result.baseline.rss).toBe(400 * MB);
    expect(result.steps.map((step) => [step.route, step.kind, step.sample.rss / MB])).toEqual([
      ["/a", "page", 430],
      ["/api/h", "route-handler", 520],
    ]);
    expect(result.rerequest?.rss).toBe(515 * MB);
    expect(result.stopped).toBeNull();
    expect(f.closed()).toBe(true);
    expect(progress.some((line) => line.includes("[2/2] /api/h: rss 520.0 MB (+90.0 MB)"))).toBe(true);
    const saved = JSON.parse(await readFile(path.join(result.workDir, "compile.json"), "utf8")) as { steps: unknown[] };
    expect(saved.steps).toHaveLength(2);
  });

  it("skips a dynamic route without sample params and uses them when given", async () => {
    const f = await fake({ "/blog/[slug]/page": "x", "/page": "y" }, [400, 410, 420, 420]);
    const first = await runDevCompile({ appDir: f.appDir, bootstrapPath: "/b.js" }, f.deps);
    expect(first.steps.map((step) => step.route)).toEqual(["/"]);
    expect(first.skipped).toEqual([{ route: "/blog/[slug]", reason: expect.stringContaining("sample params") }]);

    await writeFile(path.join(f.appDir, "next-leak.config.json"), JSON.stringify({ params: { slug: "post-{n}" } }));
    const second = await runDevCompile({ appDir: f.appDir, bootstrapPath: "/b.js" }, f.deps);
    expect(second.steps.map((step) => step.requestPath)).toEqual(["/", "/blog/post-0"]);
  });

  // The route compiles whatever the method, but the requests after the first
  // run a handler, and it should be the one the config says the app is sent.
  it("requests a route with the method and body its config names, and the rest with a plain GET", async () => {
    const sent: unknown[][] = [];
    const f = await fake({ "/a/page": "x", "/api/h/route": "y" }, [400, 410, 420, 420], {
      request: async (...args) => {
        sent.push([new URL(args[0]).pathname, ...args.slice(1)]);
        return 200;
      },
    });
    await writeFile(
      path.join(f.appDir, "next-leak.config.json"),
      JSON.stringify({
        headers: { cookie: "s=1" },
        requests: { "/api/h": { method: "POST", body: '{"name":"x-{n}"}' } },
      })
    );

    await runDevCompile({ appDir: f.appDir, bootstrapPath: "/b.js" }, f.deps);

    const page = ["/a", { cookie: "s=1" }];
    const handler = [
      "/api/h",
      { cookie: "s=1", "content-type": "application/json" },
      { method: "POST", body: '{"name":"x-{n}"}' },
    ];
    // Compile and two settle requests each, then the second pass over both.
    expect(sent).toEqual([page, page, page, handler, handler, handler, page, handler]);
  });

  it("sends the body with its markers resolved, so no literal marker reaches the app", async () => {
    const seen: RequestInit[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      seen.push(init ?? {});
      return new Response("ok");
    }) as typeof fetch;
    try {
      await defaultDeps.request("http://127.0.0.1:1/api/h", { cookie: "s=1" }, { method: "PUT", body: "k-{n%4}" });
      await defaultDeps.request("http://127.0.0.1:1/a", undefined);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(seen[0]).toMatchObject({ method: "PUT", body: "k-0", headers: { cookie: "s=1" } });
    expect(seen[1]).not.toHaveProperty("method");
    expect(seen[1]).not.toHaveProperty("body");
  });

  it("narrows with --routes", async () => {
    const f = await fake({ "/a/page": "x", "/b/page": "y" }, [400, 410, 410]);
    const result = await runDevCompile({ appDir: f.appDir, bootstrapPath: "/b.js", routeFilter: ["/b"] }, f.deps);
    expect(result.steps.map((step) => step.route)).toEqual(["/b"]);
  });

  it("keeps what it measured when the dev server dies, and says why", async () => {
    let count = 0;
    const f = await fake({ "/a/page": "x", "/b/page": "y" }, [400, 900]);
    const deps: DevCompileDeps = {
      ...f.deps,
      request: async () => {
        count += 1;
        if (count > 3) throw new Error("fetch failed");
        return 200;
      },
      launch: async (options) => ({
        ...(await f.deps.launch(options)),
        explainExit: async () => ({ reason: "ran out of heap at 512 MB", heapExhausted: true, memoryExhausted: false }),
      }),
    };
    const result = await runDevCompile({ appDir: f.appDir, bootstrapPath: "/b.js" }, deps);
    expect(result.steps.map((step) => step.route)).toEqual(["/a"]);
    expect(result.stopped).toBe("ran out of heap at 512 MB");
    expect(result.rerequest).toBeNull();
    expect(formatDevCompile(result)).toContain("stopped early: ran out of heap at 512 MB");
  });

  it("stops between routes when interrupted", async () => {
    const aborter = new AbortController();
    const f = await fake({ "/a/page": "x", "/b/page": "y" }, [400, 410]);
    const deps: DevCompileDeps = {
      ...f.deps,
      gc: async (control) => {
        const reading = await f.deps.gc(control);
        if (reading.rss === 410 * MB) aborter.abort();
        return reading;
      },
    };
    const result = await runDevCompile({ appDir: f.appDir, bootstrapPath: "/b.js", signal: aborter.signal }, deps);
    expect(result.steps).toHaveLength(1);
    expect(result.stopped).toBe("interrupted");
  });

  it("stops next dev when the first reading fails, and says why it died when it did", async () => {
    const run = async (reason: string | null) => {
      const f = await fake({ "/a/page": "x" }, []);
      const deps: DevCompileDeps = {
        ...f.deps,
        gc: async () => Promise.reject(new Error("fetch failed")),
        launch: async (options) => ({
          ...(await f.deps.launch(options)),
          explainExit: async () => (reason === null ? null : { reason, heapExhausted: true, memoryExhausted: false }),
        }),
      };
      const failure = await runDevCompile({ appDir: f.appDir, bootstrapPath: "/b.js" }, deps).catch((cause: Error) => cause.message);
      return { failure, closed: f.closed() };
    };
    expect(await run(null)).toEqual({ failure: "fetch failed", closed: true });
    expect(await run("ran out of heap")).toEqual({ failure: "ran out of heap", closed: true });
  });
});

describe("summarizeCompile and formatDevCompile", () => {
  const stepsFrom = (rss: number[]) =>
    rss.map((value, index) => ({
      route: `/r${index}`,
      kind: "page" as const,
      requestPath: `/r${index}`,
      status: index === 1 ? 500 : 200,
      compileMs: 100,
      sample: sample(value, 70 + index),
    }));

  it("reports what each route added and the totals", () => {
    const summary = summarizeCompile({ baseline: sample(400), steps: stepsFrom([420, 450]), rerequest: sample(448) });
    expect(summary.rssDeltas.map((bytes) => bytes / MB)).toEqual([20, 30]);
    expect(summary.totalRss / MB).toBe(50);
    expect(summary.meanRssPerRoute / MB).toBe(25);
    expect(summary.rerequestRss).toBe(-2 * MB);
    expect(summary.shape).toBe("too-few-routes");
  });

  it("prints the table, a failed status and where the record is", () => {
    const text = formatDevCompile({
      appDir: "/app",
      nextVersion: "16.3.5",
      workDir: "/app/.next-leak/compile-x",
      baseline: sample(400),
      steps: stepsFrom([420, 450]),
      skipped: [{ route: "/blog/[slug]", reason: "needs sample params" }],
      rerequest: sample(448),
      stopped: null,
    });
    expect(text).toContain("baseline (no route compiled): rss 400.0 MB");
    expect(text).toContain("1. page    /r0  rss +20.0 MB");
    expect(text).toContain("[HTTP 500]");
    expect(text).toContain("2 routes compiled: rss +50.0 MB (+25.0 MB per route)");
    expect(text).toContain("nothing left to compile: rss −2.0 MB");
    expect(text).toContain("skipped /blog/[slug]: needs sample params");
    expect(text).toContain("/app/.next-leak/compile-x/compile.json");
  });
});

// RSS each route added on the vercel/next.js#98707 reproduction (10 pages, 34
// route handlers, Node 22.23), in the order this mode compiles them.
describe("shape, on the #98707 reproduction", () => {
  const HANDLERS_16_3_5 = [
    27.8, 31.4, 45.4, 63.4, 77.3, 93.2, 109.9, 127.8, 142.1, 156.6, 161.4, 162.2, 162.3, 161.9, 161.6, 162.2, 162.1,
    162.1, 162.7, 162.9, 153.0, 171.0, 163.0, 158.3, 155.1, 175.7, 163.2, 163.3, 163.4, 162.9, 163.4, 163.9, 167.2, 166.2,
  ];
  const HANDLERS_CANARY_100 = [
    24.8, 4.4, 4.3, 5.3, 5.3, 4.6, 4.7, 5.2, 4.6, 4.8, 5.6, 4.4, 5.9, 4.6, 7.2, 4.4, 7.1, 6.5, 4.6, 7.1, 6.0, 6.4, 7.3,
    5.1, 6.9, 6.1, 6.7, 6.4, 6.1, 6.2, 5.8, 6.8, 7.3, 5.8,
  ];
  const PAGES = [14.2, 9.6, 12.0, 12.0, 13.9, 9.9, 11.0, 12.3, 9.6, 10.5];

  function run(handlers: number[]) {
    let rss = 400;
    const steps = [];
    for (let index = 0; index < handlers.length; index += 1) {
      for (const [kind, delta] of [["page", PAGES[index]], ["route-handler", handlers[index]]] as const) {
        if (delta === undefined) continue;
        rss += delta;
        steps.push({ route: `/${kind}${index}`, kind, requestPath: "/x", status: 200, compileMs: 100, sample: sample(rss) });
      }
    }
    return { baseline: sample(400), steps, rerequest: null };
  }

  it("calls 16.3.5 accelerating: a handler costs more for every page before it", () => {
    const summary = summarizeCompile(run(HANDLERS_16_3_5));
    const handlers = summary.kinds.find((kind) => kind.kind === "route-handler");
    expect(handlers?.shape).toBe("accelerating");
    expect(Math.round((handlers?.earlyRss ?? 0) / MB)).toBe(86);
    expect(Math.round((handlers?.lateRss ?? 0) / MB)).toBe(164);
    expect(summary.kinds.find((kind) => kind.kind === "page")?.shape).toBe("proportional");
    expect(summary.shape).toBe("accelerating");
  });

  it("calls canary.100 proportional, its first handler and its drift included", () => {
    const summary = summarizeCompile(run(HANDLERS_CANARY_100));
    expect(summary.kinds.map((kind) => kind.shape)).toEqual(["proportional", "proportional"]);
    expect(summary.shape).toBe("proportional");
  });

  it("prints one line per kind and what accelerating means", () => {
    const text = formatDevCompile({
      appDir: "/app",
      nextVersion: "16.3.5",
      workDir: "/w",
      skipped: [],
      stopped: null,
      ...run(HANDLERS_16_3_5),
    });
    expect(text).toContain("✔ 10 pages: proportional");
    expect(text).toContain("✖ 34 route handlers: accelerating — the early ones +86.3 MB each, the late ones +164.2 MB each");
    expect(text).toContain("a route costs more the more routes were compiled before it");
  });
});
