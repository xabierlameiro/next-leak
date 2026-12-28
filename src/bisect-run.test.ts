import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { buildJudge, formatBisect, judgementOf, judgeRoute, peakTreeBytes, runBisect, type BisectRunDeps } from "./bisect-run.js";
import type { BuildRunResult } from "./build-run.js";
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
    expect(
      judgementOf({
        route: "/x",
        status: "died-of-memory",
        requestPath: "/x",
        reason: "killed by the out-of-memory killer",
        memorySamples: [],
        peaks: [],
        cyclesCompleted: 1,
        cyclesRequested: 4,
        requestsPerCycle: 300,
      })
    ).toEqual({ judgement: "bad", detail: "killed for memory: killed by the out-of-memory killer" });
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
    measureBuild: async () => {
      throw new Error("not a build bisect");
    },
    clearCompilerCache: async () => {},
    pullRequests: async (good, bad) => ({
      ok: true,
      prs: [{ number: 100438, title: `between ${good} and ${bad}`, url: "https://github.com/vercel/next.js/pull/100438" }],
      totalCommits: 9,
      listedCommits: 9,
    }),
  };
  return { value, prepared, measuredWith, signals };
}

describe("judgeRoute", () => {
  // `--routes /blog` measures everything under it as well.
  it("takes the route named, never one under it", () => {
    const skipped: RouteReport = { route: "/blog", status: "skipped", reason: "answers 401" };
    expect(judgeRoute([measured("leak"), skipped], "/blog")).toEqual({
      judgement: "skip",
      detail: "skipped: answers 401",
    });
    expect(judgeRoute([{ ...skipped, route: "/about" }, measured("leak")], "/blog")).toEqual({
      judgement: "skip",
      detail: "/blog is not a route; name one under it, e.g. --routes /blog/[slug]",
    });
    expect(judgeRoute([], "/blog").detail).toBe("the route was not found in this version's build");
    for (const named of ["/blog/[slug]", "/blog/[slug]/", "/blog/[slug]//"]) {
      expect(judgeRoute([skipped, measured("leak")], named).judgement).toBe("bad");
    }
    expect(judgeRoute([{ ...skipped, route: "/" }], "/").detail).toBe("skipped: answers 401");
  });
});

describe("runBisect", () => {
  it("does not judge a version by a route under the one named", async () => {
    const { value } = deps({ "16.4.0": measured("stable"), "16.4.1": measured("leak") });
    const report = await runBisect(
      {
        appDir: "/apps/blog",
        bootstrapPath: "/fake/bootstrap.js",
        range: { good: "16.4.0", bad: "16.4.1" },
        canary: false,
        route: "/blog",
        outputDir: await mkdtemp(path.join(tmpdir(), "next-leak-bisect-run-")),
        measurement: {},
      },
      value
    );
    expect(report.outcome.kind).not.toBe("found");
  });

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
    expect(report.pullRequests).toMatchObject({ ok: true, prs: [{ title: "between 16.4.2 and 16.4.3" }] });
    expect(report.candidates).toEqual(["16.4.1", "16.4.2", "16.4.3", "16.4.4"]);
    // Each version measured from its own workspace, on the one route, into its own run directory.
    expect(measuredWith[0]).toEqual({
      appDir: path.join(outputDir, "workspaces", "next-16.4.0"),
      routeFilter: ["/blog/[slug]"],
      outputDir: path.join(outputDir, "runs", "next-16.4.0"),
      loadRequests: 300,
    });
    expect(progress.slice(0, 5)).toEqual([
      "network: registry.npmjs.org (Next.js versions; the app's package manager installs each one from its registry), api.github.com (pull requests in the range found)",
      "4 version(s) after 16.4.0 up to 16.4.4; at most 4 builds and measurements",
      "next 16.4.0: measuring /blog/[slug]",
      "next 16.4.0: discovering routes",
      "next 16.4.0: good — stable (0.10 MB/1000 req)",
    ]);
    const saved = JSON.parse(await readFile(path.join(outputDir, "bisect.json"), "utf8")) as { outcome: { firstBad: string } };
    expect(saved.outcome.firstBad).toBe("16.4.3");
  });

  it("names no GitHub host and asks it nothing with --no-github", async () => {
    const outputDir = await mkdtemp(path.join(tmpdir(), "next-leak-bisect-run-"));
    const { value } = deps({
      "16.4.0": measured("stable"),
      "16.4.1": measured("stable"),
      "16.4.2": measured("stable"),
      "16.4.3": measured("leak"),
      "16.4.4": measured("leak"),
    });
    value.pullRequests = async () => {
      throw new Error("api.github.com must not be asked");
    };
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
        listPullRequests: false,
        onProgress: (line) => progress.push(line),
      },
      value
    );
    expect(progress[0]).not.toContain("api.github.com");
    expect(progress[0]).toContain("pull requests not listed (--no-github)");
    expect(report.compare).toBe("https://github.com/vercel/next.js/compare/v16.4.2...v16.4.3");
    expect(report.pullRequests).toEqual({ ok: false, reason: "not requested (--no-github)" });
    expect(formatBisect(report)).toContain("candidate pull requests not listed: not requested (--no-github)");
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
    expect(report.pullRequests).toBeUndefined();
  });

  it("measures next dev on an installed, unbuilt workspace with --dev", async () => {
    const { value } = deps({
      "16.4.0": measured("stable"),
      "16.4.1": measured("stable"),
      "16.4.2": measured("leak"),
      "16.4.3": measured("leak"),
      "16.4.4": measured("leak"),
    });
    const prepare = value.prepare;
    const builds: Array<boolean | undefined> = [];
    value.prepare = async (workspace) => {
      builds.push(workspace.build);
      return prepare(workspace);
    };
    const devs: Array<boolean | undefined> = [];
    const measure = value.measure;
    value.measure = async (runOptions) => {
      devs.push(runOptions.dev);
      return measure(runOptions);
    };
    const report = await runBisect(
      {
        appDir: "/apps/blog",
        bootstrapPath: "/fake/bootstrap.js",
        range: { good: "16.4.0", bad: "16.4.4" },
        canary: false,
        mode: "dev",
        route: "/blog/[slug]",
        outputDir: await mkdtemp(path.join(tmpdir(), "next-leak-bisect-run-")),
        measurement: {},
      },
      value
    );
    expect(report.mode).toBe("dev");
    expect(builds.every((build) => build === false)).toBe(true);
    expect(devs.every((dev) => dev === true)).toBe(true);
    expect(formatBisect(report)).toContain("first version that leaks: next 16.4.2 (last that does not: 16.4.1)");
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

// vercel/next.js#97938's shape: a stable answer across a minor release, then its canaries.
const MINOR_REGISTRY = {
  versions: Object.fromEntries(
    ["16.3.0", "16.4.0-canary.0", "16.4.0-canary.1", "16.4.0-canary.2", "16.4.0-canary.3", "16.4.0", "16.4.1"].map(
      (v) => [v, {}]
    )
  ),
};

describe("runBisect narrowing to canaries", () => {
  const verdicts = {
    "16.3.0": measured("stable"),
    "16.4.0-canary.0": measured("stable"),
    "16.4.0-canary.1": measured("stable"),
    "16.4.0-canary.2": measured("leak"),
    "16.4.0-canary.3": measured("leak"),
    "16.4.0": measured("leak"),
    "16.4.1": measured("leak"),
  };
  const options = async (canary: boolean) => ({
    appDir: "/apps/blog",
    bootstrapPath: "/fake/bootstrap.js",
    range: { good: "16.3.0", bad: "16.4.1" },
    canary,
    route: "/blog/[slug]",
    outputDir: await mkdtemp(path.join(tmpdir(), "next-leak-bisect-run-")),
    measurement: {},
  });

  it("searches the canaries between a stable answer's ends, measuring each version once", async () => {
    const { value, prepared } = deps(verdicts);
    value.versions = async () => MINOR_REGISTRY;
    const progress: string[] = [];
    const report = await runBisect({ ...(await options(false)), onProgress: (line) => progress.push(line) }, value);

    expect(report.outcome).toMatchObject({ kind: "found", lastGood: "16.3.0", firstBad: "16.4.0" });
    expect(report.canaryStage?.candidates).toEqual([
      "16.4.0-canary.0",
      "16.4.0-canary.1",
      "16.4.0-canary.2",
      "16.4.0-canary.3",
    ]);
    expect(report.canaryStage?.outcome).toMatchObject({
      kind: "found",
      lastGood: "16.4.0-canary.1",
      firstBad: "16.4.0-canary.2",
    });
    expect(report.compare).toBe("https://github.com/vercel/next.js/compare/v16.4.0-canary.1...v16.4.0-canary.2");
    expect(report.pullRequests).toMatchObject({ prs: [{ title: "between 16.4.0-canary.1 and 16.4.0-canary.2" }] });
    expect(new Set(prepared).size).toBe(prepared.length);
    expect(progress).toContain(
      "4 canaries between 16.3.0 and 16.4.0; narrowing the range: at most 3 more builds and measurements"
    );
  });

  it("leaves the canaries alone when they were searched already", async () => {
    const { value } = deps(verdicts);
    value.versions = async () => MINOR_REGISTRY;
    const report = await runBisect(await options(true), value);
    expect(report.canaryStage).toBeUndefined();
    expect(report.outcome).toMatchObject({ kind: "found", lastGood: "16.4.0-canary.1", firstBad: "16.4.0-canary.2" });
  });

  it("keeps the stable range when the canary search is interrupted", async () => {
    const controller = new AbortController();
    const { value } = deps(verdicts);
    value.versions = async () => MINOR_REGISTRY;
    const measure = value.measure;
    value.measure = async (runOptions) => {
      const report = await measure(runOptions);
      if (runOptions.appDir.includes("canary")) controller.abort();
      return report;
    };
    const report = await runBisect({ ...(await options(false)), signal: controller.signal }, value);
    expect(report.canaryStage?.outcome.kind).toBe("interrupted");
    expect(report.compare).toBe("https://github.com/vercel/next.js/compare/v16.3.0...v16.4.0");
    expect(formatBisect(report)).toContain(
      "first version that leaks: next 16.4.0 (last that does not: 16.3.0); narrowing it to canaries: interrupted"
    );
  });
});

describe("formatBisect", () => {
  const base = {
    mode: "server" as const,
    route: "/x",
    range: { good: "16.4.0", bad: "16.4.4" },
    canary: false,
    candidates: [],
    workDir: "/out",
  };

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

  // vercel/next.js#100064, bisected live: a build peak, not a leak.
  it("speaks of a regression on a build bisect", () => {
    const build = { ...base, mode: "build" as const, route: "next build" };
    expect(
      formatBisect({ ...build, outcome: { kind: "found", lastGood: "16.3.8", firstBad: "16.4.0", steps: [] } })
    ).toContain("first version that regresses: next 16.4.0 (last that does not: 16.3.8)");
    expect(
      formatBisect({
        ...build,
        outcome: { kind: "ends-disagree", good: { version: "16.3.8", judgement: "good" }, bad: { version: "16.4.0", judgement: "good" }, steps: [] },
      })
    ).toContain("the bad end (next 16.4.0) does not regress here");
    expect(
      formatBisect({
        ...build,
        outcome: { kind: "ambiguous", lastGood: "16.3.8", firstBad: "16.4.1", skipped: ["16.4.0"], steps: [] },
      })
    ).toContain("the regression starts after next 16.3.8");
  });

  it("lists the candidate pull requests, at most twenty, or why there are none", () => {
    const found = { kind: "found" as const, lastGood: "16.4.2", firstBad: "16.4.3", steps: [] };
    const prs = Array.from({ length: 22 }, (_, i) => ({
      number: 100_000 + i,
      title: `change ${i}`,
      url: `https://github.com/vercel/next.js/pull/${100_000 + i}`,
    }));
    const text = formatBisect({
      ...base,
      outcome: found,
      pullRequests: { ok: true, prs, totalCommits: 300, listedCommits: 250 },
    });
    expect(text).toContain("22 candidate pull request(s) in 300 commits, the first 250 read:");
    expect(text).toContain("  #100000  change 0");
    expect(text).toContain("  #100019  change 19");
    expect(text).not.toContain("#100020");
    expect(text).toContain("  … 2 more in bisect.json");

    const few = formatBisect({
      ...base,
      outcome: found,
      pullRequests: { ok: true, prs: prs.slice(0, 1), totalCommits: 9, listedCommits: 9 },
    });
    expect(few).toContain("1 candidate pull request(s) in 9 commit(s):");
    expect(few).not.toContain("more in bisect.json");

    expect(
      formatBisect({ ...base, outcome: found, pullRequests: { ok: false, reason: "could not reach GitHub: offline" } })
    ).toContain("candidate pull requests not listed: could not reach GitHub: offline");
  });

  it("prints the canary stage after the stable one, without repeating its ends", () => {
    const text = formatBisect({
      ...base,
      outcome: {
        kind: "found",
        lastGood: "16.4.0",
        firstBad: "16.4.1",
        steps: [
          { version: "16.4.0", judgement: "good" },
          { version: "16.4.1", judgement: "bad" },
        ],
      },
      canaryStage: {
        candidates: ["16.4.1-canary.0", "16.4.1-canary.1"],
        outcome: {
          kind: "found",
          lastGood: "16.4.1-canary.1",
          firstBad: "16.4.1",
          steps: [
            { version: "16.4.0", judgement: "good" },
            { version: "16.4.1", judgement: "bad" },
            { version: "16.4.1-canary.1", judgement: "good" },
          ],
        },
      },
    });
    expect(text.split("\n").slice(2, 8)).toEqual([
      "  good  next 16.4.0",
      "  bad   next 16.4.1",
      "",
      "  2 canaries between 16.4.0 and 16.4.1:",
      "  good  next 16.4.1-canary.1",
      "",
    ]);
    expect(text).toContain("first version that leaks: next 16.4.1 (last that does not: 16.4.1-canary.1)");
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

const GIB = 1024 ** 3;

function buildResult(peakGib: number, pools: number, overrides: Partial<BuildRunResult> = {}): BuildRunResult {
  return {
    appDir: "/w",
    status: "measured",
    samplingFailure: null,
    verdict: null,
    trend: null,
    levels: [],
    workers: [],
    parentSamples: [],
    treeSamples: [
      { atMs: 0, rssBytes: 0.5 * GIB, processes: 3, poolProcesses: 1, poolRssBytes: 0 },
      { atMs: 1000, rssBytes: peakGib * GIB, processes: pools + 3, poolProcesses: pools, poolRssBytes: 0 },
    ],
    peakWorkerRssBytes: 0,
    netGrowthBytes: 0,
    pagesGenerated: null,
    retentionPerPageBytes: null,
    heapExhausted: false,
    capture: null,
    captureRequested: false,
    captureFailure: null,
    strippedCapWarning: null,
    warmCacheWarning: null,
    exitCode: 0,
    output: "",
    ...overrides,
  };
}

// vercel/next.js#100064: 1.72 GiB with 2 pool processes on 16.3.8, 4.8-5.0
// GiB with 55-59 on 16.4.0-16.4.2, 1.68 GiB on 16.4.3.
describe("buildJudge", () => {
  it("takes the first build as the reference and calls twice its peak bad", () => {
    const judge = buildJudge();
    expect(judge(buildResult(1.72, 2))).toEqual({
      judgement: "good",
      detail: "peak 1.72 GiB, 2 loader-pool process(es) — the reference",
    });
    expect(judge(buildResult(4.9, 57))).toEqual({
      judgement: "bad",
      detail: "peak 4.90 GiB, 57 loader-pool process(es), 2.8x the good end",
    });
    expect(judge(buildResult(1.68, 2)).judgement).toBe("good");
    expect(judge(buildResult(3.44, 2)).judgement).toBe("bad");
    expect(judge(buildResult(3.43, 2)).judgement).toBe("good");
  });

  it("calls a build that ran out of heap bad, and skips one that did not measure", () => {
    const judge = buildJudge();
    expect(judge(buildResult(1, 2, { status: "build-failed", heapExhausted: true }))).toEqual({
      judgement: "bad",
      detail: "the build ran out of heap",
    });
    expect(judge(buildResult(1, 2, { status: "cannot-sample", samplingFailure: "no ps" }))).toEqual({
      judgement: "skip",
      detail: "cannot-sample: no ps",
    });
    expect(judge(buildResult(1, 2, { status: "build-failed", exitCode: 1 }))).toEqual({
      judgement: "skip",
      detail: "build-failed: exit 1",
    });
    expect(
      judge(buildResult(1, 2, { status: "build-failed", output: "compiling\nType error: x is not assignable" }))
    ).toEqual({ judgement: "skip", detail: "build-failed: compiling\nType error: x is not assignable" });
    // vercel/next.js 16.4 stops a clean build once when it detects an AI agent.
    expect(
      judge(buildResult(1, 2, { status: "build-failed", output: "> Build error occurred\nError [SecurityFatalError]: ..." }))
    ).toEqual({
      judgement: "skip",
      detail:
        "build-failed: Next stopped the build to recommend a security upgrade (once per clean build when it " +
        "detects an AI agent); run the bisect again to let it through — the workspace keeps .next/cache",
    });
    // Neither set the reference: the first measured build still does.
    expect(judge(buildResult(1.7, 2)).detail).toMatch(/the reference$/);
  });
});

describe("peakTreeBytes", () => {
  it("is the highest tree RSS sampled, 0 without samples", () => {
    expect(peakTreeBytes(buildResult(2, 1))).toBe(2 * GIB);
    expect(peakTreeBytes(buildResult(2, 1, { treeSamples: [] }))).toBe(0);
  });
});

describe("runBisect on next build", () => {
  it("installs without building, measures the build and finds the version whose peak doubled", async () => {
    const outputDir = await mkdtemp(path.join(tmpdir(), "next-leak-bisect-build-"));
    const peaks: Record<string, number> = { "16.4.0": 1.72, "16.4.1": 1.7, "16.4.2": 1.75, "16.4.3": 4.9, "16.4.4": 5 };
    const builds: Array<{ build: boolean | undefined }> = [];
    const measuredBuilds: string[] = [];
    const events: string[] = [];
    const { value } = deps({});
    value.clearCompilerCache = async (dir) => {
      events.push(`clear ${path.basename(dir)}`);
    };
    value.prepare = async ({ version, root, build }) => {
      builds.push({ build });
      return { ok: true, dir: path.join(root, `next-${version}`), reused: false };
    };
    value.measureBuild = async ({ appDir }) => {
      const version = path.basename(appDir).replace("next-", "");
      measuredBuilds.push(version);
      events.push(`build ${path.basename(appDir)}`);
      return buildResult(peaks[version] ?? 0, 2);
    };
    const report = await runBisect(
      {
        appDir: "/apps/site",
        bootstrapPath: "/fake/bootstrap.js",
        range: { good: "16.4.0", bad: "16.4.4" },
        canary: false,
        mode: "build",
        route: "next build",
        outputDir,
        measurement: {},
      },
      value
    );
    expect(report.outcome).toMatchObject({ kind: "found", lastGood: "16.4.2", firstBad: "16.4.3" });
    expect(measuredBuilds[0]).toBe("16.4.0");
    expect(builds.every((entry) => entry.build === false)).toBe(true);
    // Every build measured cold.
    expect(events.slice(0, 4)).toEqual(["clear next-16.4.0", "build next-16.4.0", "clear next-16.4.4", "build next-16.4.4"]);
  });

  it("skips a build that throws", async () => {
    const outputDir = await mkdtemp(path.join(tmpdir(), "next-leak-bisect-build-"));
    const { value } = deps({});
    value.prepare = async ({ version, root }) => ({ ok: true, dir: path.join(root, `next-${version}`), reused: false });
    value.measureBuild = async ({ appDir }) => {
      if (appDir.endsWith("16.4.4")) throw new Error("no next.config");
      return buildResult(1.7, 2);
    };
    const progress: string[] = [];
    const report = await runBisect(
      {
        appDir: "/apps/site",
        bootstrapPath: "/fake/bootstrap.js",
        range: { good: "16.4.0", bad: "16.4.4" },
        canary: false,
        mode: "build",
        route: "next build",
        outputDir,
        measurement: {},
        onProgress: (line) => progress.push(line),
      },
      value
    );
    expect(report.outcome).toMatchObject({ kind: "end-unjudged", end: { version: "16.4.4" } });
    expect(progress).toContain("next 16.4.4: could not be measured (no next.config) — skipping it");
    expect(progress).toContain("next 16.4.0: measuring next build");
  });
});
