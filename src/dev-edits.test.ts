import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { HeapSample } from "./control-server.js";
import { formatDevEdits, runDevEdits, sourceFiles, summarizeEdits, type DevEditsDeps } from "./dev-edits.js";

const MB = 1024 * 1024;

const sample = (heapMb: number, rssMb = 600): HeapSample => ({
  gcExposed: true,
  heapUsed: heapMb * MB,
  rss: rssMb * MB,
  external: 4 * MB,
  arrayBuffers: 0,
});

/** An app with real source files and a dev server whose heap follows `heapAfterGc`. */
async function fake(files: Record<string, string>, heapAfterGc: number[], overrides: Partial<DevEditsDeps> = {}) {
  const appDir = await mkdtemp(path.join(tmpdir(), "next-leak-edits-"));
  const appPaths: Record<string, string> = {};
  for (const [key, relative] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(appDir, relative)), { recursive: true });
    await writeFile(path.join(appDir, relative), `export default 1; // ${key}\n`);
    appPaths[key] = relative.replace(/^src\//, "");
  }
  const requests: string[] = [];
  const launched: Array<Record<string, unknown>> = [];
  const seen: string[] = [];
  let closed = false;
  let reading = 0;
  const deps: DevEditsDeps = {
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
    gc: async () => sample(heapAfterGc[Math.min(reading++, heapAfterGc.length - 1)] ?? 0),
    freePort: async () => 4000,
    nextVersion: async () => "16.5.0-canary.17",
    request: async (url) => {
      requests.push(new URL(url).pathname);
      return 200;
    },
    // What the dev server would see when it looks at the files after an edit.
    wait: async () => {
      for (const relative of Object.values(files)) {
        const content = await readFile(path.join(appDir, relative), "utf8");
        const edit = /\/\/ next-leak edit \d+/.exec(content);
        if (edit !== null) seen.push(`${relative}: ${edit[0]}`);
      }
    },
    ...overrides,
  };
  const read = (relative: string): Promise<string> => readFile(path.join(appDir, relative), "utf8");
  return { appDir, deps, requests, launched, seen, read, closed: () => closed };
}

describe("sourceFiles", () => {
  it("finds the file of each measured route, under the app or its src/, and leaves .mdx alone", async () => {
    const f = await fake({ "/a/page": "src/app/a/page.tsx", "/(g)/b/page": "src/app/(g)/b/page.tsx", "/doc/page": "src/app/doc/page.mdx" }, []);
    const appPaths = { "/a/page": "app/a/page.tsx", "/(g)/b/page": "app/(g)/b/page.tsx", "/doc/page": "app/doc/page.mdx" };
    expect(await sourceFiles(f.appDir, appPaths, ["/a", "/b", "/doc"])).toEqual([
      path.join(f.appDir, "src/app/(g)/b/page.tsx"),
      path.join(f.appDir, "src/app/a/page.tsx"),
    ]);
    expect(await sourceFiles(f.appDir, appPaths, ["/a"])).toEqual([path.join(f.appDir, "src/app/a/page.tsx")]);
  });
});

describe("runDevEdits", () => {
  it("edits one file per round in one dev server, requests every route, and restores the files", async () => {
    const f = await fake({ "/a/page": "app/a/page.tsx", "/api/h/route": "app/api/h/route.ts" }, [90, 100, 110, 120]);
    const progress: string[] = [];
    const result = await runDevEdits(
      {
        appDir: f.appDir,
        bootstrapPath: "/b.js",
        edits: 3,
        devArgs: ["--no-server-fast-refresh"],
        onProgress: (line) => progress.push(line),
      },
      f.deps
    );

    expect(f.launched).toHaveLength(1);
    expect(f.launched[0]).toMatchObject({
      dev: { appDir: f.appDir, args: ["--no-server-fast-refresh"] },
      readyPath: "/__next-leak-ready",
    });
    // Twice before the baseline, once after each of the three edits.
    expect(f.requests).toEqual(Array.from({ length: 5 }, () => ["/a", "/api/h"]).flat());
    // A file keeps its last comment until the end; each edit changes one file.
    expect(f.seen).toEqual([
      "app/api/h/route.ts: // next-leak edit 1",
      "app/a/page.tsx: // next-leak edit 2",
      "app/api/h/route.ts: // next-leak edit 1",
      "app/a/page.tsx: // next-leak edit 2",
      "app/api/h/route.ts: // next-leak edit 3",
    ]);
    expect(result.baseline.heapUsed).toBe(90 * MB);
    expect(result.steps.map((step) => [step.file, step.sample.heapUsed / MB])).toEqual([
      ["app/api/h/route.ts", 100],
      ["app/a/page.tsx", 110],
      ["app/api/h/route.ts", 120],
    ]);
    expect(await f.read("app/a/page.tsx")).toBe("export default 1; // /a/page\n");
    expect(await f.read("app/api/h/route.ts")).toBe("export default 1; // /api/h/route\n");
    expect(f.closed()).toBe(true);
    expect(progress.some((line) => line.includes("[3/3] app/api/h/route.ts: heap 120.0 MB (+10.0 MB)"))).toBe(true);
    const saved = JSON.parse(await readFile(path.join(result.workDir, "edits.json"), "utf8")) as { steps: unknown[] };
    expect(saved.steps).toHaveLength(3);
  });

  it("records the routes that fail after an edit", async () => {
    const f = await fake({ "/a/page": "app/a/page.tsx", "/b/page": "app/b/page.tsx" }, [90, 91]);
    const deps: DevEditsDeps = { ...f.deps, request: async (url) => (url.endsWith("/b") ? 500 : 200) };
    const result = await runDevEdits({ appDir: f.appDir, bootstrapPath: "/b.js", edits: 1 }, deps);
    expect(result.steps[0]?.failed).toEqual(["/b"]);
    expect(formatDevEdits(result)).toContain("[failed: /b]");
  });

  it("refuses when no measured route has a file it can edit", async () => {
    const f = await fake({ "/doc/page": "app/doc/page.mdx" }, [90]);
    await expect(runDevEdits({ appDir: f.appDir, bootstrapPath: "/b.js", edits: 3 }, f.deps)).rejects.toThrow(
      "no App Router source file to edit"
    );
    expect(f.launched).toHaveLength(0);
  });

  it("restores the files and says so when the fork runs out of heap", async () => {
    const f = await fake({ "/a/page": "app/a/page.tsx" }, [90, 420]);
    let readings = 0;
    const deps: DevEditsDeps = {
      ...f.deps,
      gc: async () => {
        readings += 1;
        if (readings > 2) throw new Error("read ECONNRESET");
        return sample(readings === 1 ? 90 : 420);
      },
    };
    const result = await runDevEdits({ appDir: f.appDir, bootstrapPath: "/b.js", edits: 5 }, deps);
    expect(result.steps).toHaveLength(1);
    expect(result.stopped).toContain("stopped answering with its heap at 420.0 MB of the 512 MB limit");
    expect(await f.read("app/a/page.tsx")).toBe("export default 1; // /a/page\n");
    expect(f.closed()).toBe(true);
  });

  it("gives the plain failure when the heap was nowhere near the limit, and stops on a signal", async () => {
    const f = await fake({ "/a/page": "app/a/page.tsx" }, [90]);
    const failing: DevEditsDeps = {
      ...f.deps,
      wait: async () => {
        throw new Error("watcher gone");
      },
    };
    const failed = await runDevEdits({ appDir: f.appDir, bootstrapPath: "/b.js", edits: 2, maxOldSpaceMb: 2048 }, failing);
    expect(failed.stopped).toBe("watcher gone");

    const aborter = new AbortController();
    aborter.abort();
    const stopped = await runDevEdits({ appDir: f.appDir, bootstrapPath: "/b.js", edits: 2, signal: aborter.signal }, f.deps);
    expect(stopped.stopped).toBe("interrupted");
    expect(stopped.steps).toHaveLength(0);
  });
});

// Heap after each edit on the vercel/next.js#100367 reproduction
// (next 16.5.0-canary.17, Node 22.23): three pages that share 8 MB of ballast
// and one route handler, edited in turn.
describe("shape, on the #100367 reproduction", () => {
  const run = (deltas: number[], start: number) => {
    let heap = start;
    return {
      baseline: sample(start),
      steps: deltas.map((delta, index) => ({ file: `f${index % 4}`, failed: [], sample: sample((heap += delta)) })),
    };
  };
  // --no-server-fast-refresh: a page edit keeps ~27 MB, the handler's nothing.
  const RELOAD = Array.from({ length: 30 }, (_, index) => (index % 4 === 1 ? 0.4 : 26.9));
  // Server HMR, the default: flat after the first edit.
  const HMR = [1.5, 0.2, 0.3, 0.2, 0, 0.3, 0.1, 0.2, 0, 0, 0, 0.1, 0, 0, 0, 0.1, 0.1, -0.1, -0.1, 0.2, 0, 0.1, -0.1, 0.1, 0, 0, 0, -0.1, 0.2, 0];

  it("calls the reload path growth", () => {
    const summary = summarizeEdits(run(RELOAD, 67));
    expect(summary.shape).toBe("grows");
    expect(Math.round(summary.perEdit / MB)).toBe(20);
    expect(Math.round(summary.latePerEdit / MB)).toBe(20);
  });

  it("calls server HMR flat", () => {
    const summary = summarizeEdits(run(HMR, 93.7));
    expect(summary.shape).toBe("flat");
    expect(summary.totalHeap / MB).toBeCloseTo(3.3, 1);
  });

  it("calls growth that levels off flat, and too few edits nothing", () => {
    const levelsOff = [...Array.from({ length: 10 }, () => 20), ...Array.from({ length: 10 }, () => 0.2)];
    expect(summarizeEdits(run(levelsOff, 90)).shape).toBe("flat");
    expect(summarizeEdits(run([27, 27, 27], 90)).shape).toBe("too-few-edits");
    expect(summarizeEdits(run([], 90))).toMatchObject({ perEdit: 0, rssPerEdit: 0, shape: "too-few-edits" });
  });

  const report = (deltas: number[], devArgs: string[]) =>
    formatDevEdits({
      appDir: "/app",
      nextVersion: "16.5.0-canary.17",
      workDir: "/w",
      devArgs,
      routes: ["/", "/a", "/b", "/memory"],
      files: ["app/a/page.tsx"],
      skipped: [{ route: "/x/[id]", reason: "needs sample params" }],
      stopped: null,
      ...run(deltas, 90),
    });

  it("prints the flags, each edit and the shape", () => {
    const text = report(RELOAD, ["--no-server-fast-refresh"]);
    expect(text).toContain("next dev --no-server-fast-refresh · 4 routes requested after each edit");
    expect(text).toContain("  1. f0  heap +26.9 MB  external +0.0 MB  rss +0.0 MB");
    expect(text).toContain("✖ grows: every edit keeps memory and it does not level off — first half");
    expect(text).toContain("skipped /x/[id]: needs sample params");
    expect(report(HMR, [])).toContain("✔ flat: edits do not accumulate");
    expect(report([27, 27], [])).toContain("? +27.0 MB per edit — 2 edits, fewer than the 10 needed");
  });
});
