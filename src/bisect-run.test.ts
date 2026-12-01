import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { formatBisect, judgementOf, runBisect, type BisectRunDeps } from "./bisect-run.js";
import { makeRunReport } from "./run-report.fixture.js";
import type { RouteReport, RunReport } from "./run-types.js";

const MB = 1024 * 1024;

function measured(verdict: "leak" | "stable" | "inconclusive" | "saturating" | "pressure"): RouteReport {
  const base = makeRunReport().routes.find((route) => route.status === "measured");
  if (base?.status !== "measured") throw new Error("fixture has no measured route");
  return {
    ...base,
    route: "/blog/[slug]",
    trend: { ...base.trend, verdict },
    confidence: { level: "high", warnings: [] },
    growthPer1000Requests: verdict === "leak" ? 1.5 * MB : 0.1 * MB,
  };
}

describe("judgementOf", () => {
  it("calls a leak bad and anything that settles good", () => {
    expect(judgementOf(measured("leak"))).toEqual({ judgement: "bad", detail: "leak (1.50 MB/1000 req)" });
    for (const verdict of ["stable", "saturating", "pressure"] as const) {
      expect(judgementOf(measured(verdict)).judgement).toBe("good");
    }
    expect(judgementOf(measured("stable")).detail).toBe("stable (0.10 MB/1000 req)");
  });

  it("calls a route that ran out of heap bad", () => {
    expect(
      judgementOf({
        route: "/x",
        status: "died-of-heap",
        requestPath: "/x",
        reason: "out of heap at cycle 3",
        memorySamples: [],
        peaks: [],
        cyclesCompleted: 2,
        cyclesRequested: 4,
        requestsPerCycle: 300,
      })
    ).toEqual({ judgement: "bad", detail: "ran out of heap: out of heap at cycle 3" });
  });

  it("skips what does not decide", () => {
    expect(judgementOf(measured("inconclusive")).judgement).toBe("skip");
    const withdrawn = measured("leak");
    if (withdrawn.status !== "measured") throw new Error("expected measured");
    withdrawn.confidence = { level: "low", warnings: [], supersededVerdict: "inconclusive" };
    expect(judgementOf(withdrawn).judgement).toBe("skip");
    expect(judgementOf({ route: "/x", status: "failed", reason: "port taken" })).toEqual({
      judgement: "skip",
      detail: "failed: port taken",
    });
    expect(judgementOf(undefined)).toEqual({
      judgement: "skip",
      detail: "the route was not found in this version's build",
    });
  });
});

const REGISTRY = { versions: Object.fromEntries(["16.4.0", "16.4.1", "16.4.2", "16.4.3", "16.4.4"].map((v) => [v, {}])) };

function deps(verdicts: Record<string, RouteReport | "install-fails" | "throws">) {
  const prepared: string[] = [];
  const signals: Array<AbortSignal | undefined> = [];
  const measuredWith: Array<{ appDir: string; routeFilter?: string[]; outputDir?: string; loadRequests?: number }> = [];
  const value: BisectRunDeps = {
    versions: async () => REGISTRY,
    prepare: async ({ version, root }) => {
      prepared.push(version);
      const dir = path.join(root, `next-${version}`);
      return verdicts[version] === "install-fails"
        ? { ok: false, dir, stage: "install", reason: "ERR_PNPM_NO_MATCHING_VERSION" }
        : { ok: true, dir, reused: false };
    },
    measure: async (options) => {
      measuredWith.push({
        appDir: options.appDir,
        ...(options.routeFilter !== undefined && { routeFilter: options.routeFilter }),
        ...(options.outputDir !== undefined && { outputDir: options.outputDir }),
        ...(options.loadRequests !== undefined && { loadRequests: options.loadRequests }),
      });
      signals.push(options.signal);
      options.onProgress?.("discovering routes");
      const version = path.basename(options.appDir).replace("next-", "");
      const route = verdicts[version];
      if (route === "throws") throw new Error("no standalone server.js");
      // A skipped sibling ahead of the route, as a build with other routes reports it.
      const routes: RouteReport[] =
        route === undefined || route === "install-fails"
          ? []
          : [{ route: "/other", status: "skipped", reason: "not selected" }, route];
      const report: RunReport = { ...makeRunReport(), routes };
      return report;
    },
  };
  return { value, prepared, measuredWith, signals };
}

describe("runBisect", () => {
  it("finds the first version that leaks and writes bisect.json", async () => {
    const outputDir = await mkdtemp(path.join(tmpdir(), "next-leak-bisect-run-"));
    const { value, measuredWith } = deps({
      "16.4.0": measured("stable"),
      "16.4.1": measured("stable"),
      "16.4.2": measured("stable"),
      "16.4.3": measured("leak"),
      "16.4.4": measured("leak"),
    });
    const progress: string[] = [];
    const report = await runBisect(
      {
        appDir: "/apps/blog",
        bootstrapPath: "/fake/bootstrap.js",
        range: { good: "16.4.0", bad: "16.4.4" },
        canary: false,
        route: "/blog/[slug]",
        outputDir,
        measurement: { loadRequests: 300 },
        onProgress: (line) => progress.push(line),
      },
      value
    );

    expect(report.outcome).toMatchObject({ kind: "found", lastGood: "16.4.2", firstBad: "16.4.3" });
    expect(report.compare).toBe("https://github.com/vercel/next.js/compare/v16.4.2...v16.4.3");
    expect(report.candidates).toEqual(["16.4.1", "16.4.2", "16.4.3", "16.4.4"]);
    // Each version measured from its own workspace, on the one route, into its own run directory.
    expect(measuredWith[0]).toEqual({
      appDir: path.join(outputDir, "workspaces", "next-16.4.0"),
      routeFilter: ["/blog/[slug]"],
      outputDir: path.join(outputDir, "runs", "next-16.4.0"),
      loadRequests: 300,
    });
    expect(progress.slice(0, 4)).toEqual([
      "4 version(s) after 16.4.0 up to 16.4.4; at most 4 builds and measurements",
      "next 16.4.0: measuring /blog/[slug]",
      "next 16.4.0: discovering routes",
      "next 16.4.0: good — stable (0.10 MB/1000 req)",
    ]);
    const saved = JSON.parse(await readFile(path.join(outputDir, "bisect.json"), "utf8")) as { outcome: { firstBad: string } };
    expect(saved.outcome.firstBad).toBe("16.4.3");
  });

  it("skips a version that does not install or cannot be measured", async () => {
    const outputDir = await mkdtemp(path.join(tmpdir(), "next-leak-bisect-run-"));
    const { value } = deps({
      "16.4.0": measured("stable"),
      "16.4.1": "install-fails",
      "16.4.2": "throws",
      "16.4.3": measured("leak"),
      "16.4.4": measured("leak"),
    });
    const progress: string[] = [];
    const report = await runBisect(
      {
        appDir: "/apps/blog",
        bootstrapPath: "/fake/bootstrap.js",
        range: { good: "16.4.0", bad: "16.4.4" },
        canary: false,
        route: "/blog/[slug]",
        outputDir,
        measurement: {},
        onProgress: (line) => progress.push(line),
      },
      value
    );
    expect(report.outcome).toMatchObject({
      kind: "ambiguous",
      lastGood: "16.4.0",
      firstBad: "16.4.3",
      skipped: ["16.4.1", "16.4.2"],
    });
    expect(report.compare).toBe("https://github.com/vercel/next.js/compare/v16.4.0...v16.4.3");
    expect(progress).toContain("next 16.4.1: install failed — skipping it");
    expect(progress).toContain("next 16.4.2: could not be measured (no standalone server.js) — skipping it");
  });

  it("passes the run's signal to each measurement and stops between versions on it", async () => {
    const outputDir = await mkdtemp(path.join(tmpdir(), "next-leak-bisect-run-"));
    const controller = new AbortController();
    const { value, signals, prepared } = deps({ "16.4.0": measured("stable"), "16.4.4": measured("leak") });
    const measure = value.measure;
    value.measure = async (options) => {
      const report = await measure(options);
      controller.abort();
      return report;
    };
    const report = await runBisect(
      {
        appDir: "/apps/blog",
        bootstrapPath: "/fake/bootstrap.js",
        range: { good: "16.4.0", bad: "16.4.4" },
        canary: false,
        route: "/blog/[slug]",
        outputDir,
        measurement: {},
        signal: controller.signal,
      },
      value
    );
    expect(signals[0]).toBe(controller.signal);
    expect(report.outcome.kind).toBe("interrupted");
    expect(prepared).toEqual(["16.4.0"]);
    expect(report.compare).toBeUndefined();
  });

  it("refuses ends the registry does not have", async () => {
    const outputDir = await mkdtemp(path.join(tmpdir(), "next-leak-bisect-run-"));
    const base = {
      appDir: "/apps/blog",
      bootstrapPath: "/fake/bootstrap.js",
      canary: false,
      route: "/x",
      outputDir,
      measurement: {},
    };
    await expect(
      runBisect({ ...base, range: { good: "16.4.0", bad: "16.4.9" } }, deps({}).value)
    ).rejects.toThrow("next 16.4.9 is not a published stable release — pick a bad end the registry has, or add --canary");
    await expect(
      runBisect({ ...base, canary: true, range: { good: "16.4.0", bad: "16.4.9" } }, deps({}).value)
    ).rejects.toThrow("next 16.4.9 is not a published release — pick a bad end the registry has");
    await expect(
      runBisect({ ...base, range: { good: "16.3.9", bad: "16.4.4" } }, deps({}).value)
    ).rejects.toThrow("next 16.3.9 is not a published release");
  });
});

describe("formatBisect", () => {
  const base = { route: "/x", range: { good: "16.4.0", bad: "16.4.4" }, canary: false, candidates: [], workDir: "/out" };

  it("names the first bad version, every step and the compare link", () => {
    const text = formatBisect({
      ...base,
      outcome: {
        kind: "found",
        lastGood: "16.4.2",
        firstBad: "16.4.3",
        steps: [
          { version: "16.4.0", judgement: "good", detail: "stable (0.10 MB/1000 req)" },
          { version: "16.4.4", judgement: "bad", detail: "leak (1.50 MB/1000 req)" },
        ],
      },
      compare: "https://github.com/vercel/next.js/compare/v16.4.2...v16.4.3",
    });
    expect(text.split("\n").slice(0, 2)).toEqual(["next-leak bisect — /x, next 16.4.0..16.4.4", ""]);
    expect(text).toContain("  good  next 16.4.0  stable (0.10 MB/1000 req)");
    expect(text).toContain("  bad   next 16.4.4  leak (1.50 MB/1000 req)");
    expect(text).toContain("first version that leaks: next 16.4.3 (last that does not: 16.4.2)");
    expect(text).toContain("changes in between: https://github.com/vercel/next.js/compare/v16.4.2...v16.4.3");
    expect(text).toContain("workspaces, runs and bisect.json: /out");
  });

  it("prints a step without detail as just the version", () => {
    const text = formatBisect({
      ...base,
      outcome: { kind: "interrupted", steps: [{ version: "16.4.0", judgement: "good" }] },
    });
    expect(text.split("\n")).toContain("  good  next 16.4.0");
    expect(text).not.toContain("changes in between");
  });

  it("says why there is no answer", () => {
    const good = { version: "16.4.0", judgement: "bad" as const };
    const bad = { version: "16.4.4", judgement: "bad" as const };
    expect(formatBisect({ ...base, outcome: { kind: "ends-disagree", good, bad, steps: [] } })).toContain(
      "the good end (next 16.4.0) leaks too — the change is before this range"
    );
    expect(
      formatBisect({
        ...base,
        outcome: { kind: "ends-disagree", good: { version: "16.4.0", judgement: "good" }, bad: { version: "16.4.4", judgement: "good" }, steps: [] },
      })
    ).toContain("the bad end (next 16.4.4) does not leak here");
    expect(
      formatBisect({ ...base, outcome: { kind: "end-unjudged", end: { version: "16.4.0", judgement: "skip", detail: "build failed" }, steps: [] } })
    ).toContain("next 16.4.0 could not be judged (build failed) — the search needs both ends");
    expect(formatBisect({ ...base, outcome: { kind: "interrupted", steps: [] } })).toContain("interrupted");
    expect(
      formatBisect({ ...base, outcome: { kind: "ambiguous", lastGood: "16.4.0", firstBad: "16.4.3", skipped: ["16.4.1", "16.4.2"], steps: [] } })
    ).toContain("the leak starts after next 16.4.0 and by next 16.4.3; 16.4.1, 16.4.2 could not be judged in between");
  });
});
