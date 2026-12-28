import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { runNodeBisect, type NodeBisectDeps } from "./bisect-node.js";
import { formatBisect } from "./bisect-run.js";
import { makeRunReport } from "./run-report.fixture.js";
import type { RouteReport, RunOptions } from "./run-types.js";

const MB = 1024 * 1024;

function measured(verdict: "leak" | "stable"): RouteReport {
  const base = makeRunReport().routes.find((route) => route.status === "measured");
  if (base?.status !== "measured") throw new Error("fixture has no measured route");
  return {
    ...base,
    route: "/[slug]",
    trend: { ...base.trend, verdict },
    confidence: { level: "high", warnings: [] },
    growthPer1000Requests: verdict === "leak" ? 650 * MB : 0.1 * MB,
  };
}

const RELEASES = ["22.12.0", "22.13.0", "22.14.0", "22.15.0", "22.16.0"].map((version) => ({
  version: `v${version}`,
  files: ["linux-x64"],
}));

function deps(verdicts: Record<string, "leak" | "stable" | "install-fails">) {
  const measuredWith: RunOptions[] = [];
  const value: NodeBisectDeps = {
    releases: async () => RELEASES,
    install: async (version, archive, cacheDir) => {
      if (verdicts[version] === "install-fails") throw new Error("nodejs.org answered 404");
      expect(archive).toBe(`node-v${version}-linux-x64.tar.xz`);
      return path.join(cacheDir, `v${version}`, "bin", "node");
    },
    resolve: async (binary) => ({ path: binary, version: `v${path.basename(path.dirname(path.dirname(binary))).slice(1)}` }),
    measure: async (options) => {
      measuredWith.push(options);
      const version = options.nodeBinaries?.[0]?.version.slice(1) ?? "";
      const verdict = verdicts[version];
      return { ...makeRunReport(), routes: verdict === "leak" || verdict === "stable" ? [measured(verdict)] : [] };
    },
    platform: "linux",
    arch: "x64",
  };
  return { value, measuredWith };
}

describe("runNodeBisect", () => {
  const options = async () => ({
    appDir: "/apps/blog",
    bootstrapPath: "/fake/bootstrap.js",
    range: { good: "22.12.0", bad: "22.16.0" },
    route: "/[slug]",
    outputDir: await mkdtemp(path.join(tmpdir(), "next-leak-bisect-node-")),
    cacheDir: "/cache/node",
    measurement: { loadRequests: 300 },
  });

  it("runs the same build on each release and finds the first that leaks", async () => {
    const { value, measuredWith } = deps({
      "22.12.0": "stable",
      "22.13.0": "stable",
      "22.14.0": "leak",
      "22.15.0": "leak",
      "22.16.0": "leak",
    });
    const opts = await options();
    const report = await runNodeBisect(opts, value);

    expect(report.subject).toBe("node");
    expect(report.outcome).toMatchObject({ kind: "found", lastGood: "22.13.0", firstBad: "22.14.0" });
    expect(report.compare).toBe("https://github.com/nodejs/node/compare/v22.13.0...v22.14.0");
    expect(measuredWith[0]).toMatchObject({
      appDir: "/apps/blog",
      routeFilter: ["/[slug]"],
      loadRequests: 300,
      outputDir: path.join(opts.outputDir, "runs", "node-22.12.0"),
      nodeBinaries: [{ path: path.join("/cache/node", "v22.12.0", "bin", "node"), version: "v22.12.0" }],
    });
    expect(new Set(measuredWith.map((run) => run.appDir))).toEqual(new Set(["/apps/blog"]));
    const text = formatBisect(report);
    expect(text).toContain("next-leak bisect — /[slug], node 22.12.0..22.16.0");
    expect(text).toContain("  good  node 22.12.0");
    expect(text).toContain("first version that leaks: node 22.14.0 (last that does not: 22.13.0)");
    const saved = JSON.parse(await readFile(path.join(opts.outputDir, "bisect.json"), "utf8")) as { subject: string };
    expect(saved.subject).toBe("node");
  });

  it("does not judge a release by a route under the one named", async () => {
    const { value } = deps({ "22.12.0": "stable", "22.16.0": "leak" });
    const report = await runNodeBisect({ ...(await options()), route: "/" }, value);
    expect(report.outcome.kind).not.toBe("found");
  });

  it("skips a release that cannot be installed", async () => {
    const { value } = deps({
      "22.12.0": "stable",
      "22.13.0": "stable",
      "22.14.0": "install-fails",
      "22.15.0": "leak",
      "22.16.0": "leak",
    });
    const report = await runNodeBisect(await options(), value);
    expect(report.outcome).toMatchObject({ kind: "ambiguous", lastGood: "22.13.0", firstBad: "22.15.0", skipped: ["22.14.0"] });
  });

  it("refuses ends nodejs.org does not publish, and platforms it has no archive for", async () => {
    const { value } = deps({});
    await expect(runNodeBisect({ ...(await options()), range: { good: "22.12.0", bad: "22.17.0" } }, value)).rejects.toThrow(
      "Node 22.17.0 is not a release nodejs.org publishes for linux-x64"
    );
    await expect(runNodeBisect(await options(), { ...value, platform: "win32" })).rejects.toThrow(
      "nodejs.org has no archive a bisect can unpack for win32-x64"
    );
  });
});
