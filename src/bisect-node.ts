import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { bisect, measurementsFor, type Judgement } from "./bisect.js";
import { judgementOf, type BisectReport } from "./bisect-run.js";
import {
  fetchNodeReleases,
  hasNodeRelease,
  installNode,
  nodeArchiveFor,
  nodeCacheDir,
  nodeVersionsBetween,
  type NodeRelease,
} from "./node-dist.js";
import { resolveNodeBinaries, type NodeBinary } from "./node-binaries.js";
import type { VersionRange } from "./next-versions.js";
import { runMeasurement } from "./runner.js";
import type { RunOptions, RunReport } from "./run-types.js";

/**
 * Searches Node.js releases for the first one on which a route leaks, with the
 * app's build held fixed: the app is built once, by the user, and each
 * release runs the same standalone server.
 */

export type NodeBisectOptions = {
  appDir: string;
  bootstrapPath: string;
  range: VersionRange;
  route: string;
  /** Default `<appDir>/.next-leak/bisect-node-<good>-<bad>`. */
  outputDir?: string;
  /** Default `~/.cache/next-leak/node`, shared by every bisect. */
  cacheDir?: string;
  measurement: Partial<Omit<RunOptions, "appDir" | "bootstrapPath" | "routeFilter" | "outputDir" | "nodeBinaries">>;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
};

export type NodeBisectDeps = {
  releases: () => Promise<NodeRelease[]>;
  /** Downloads (or reuses) one release; the path of its `node`. */
  install: (version: string, archive: string, cacheDir: string) => Promise<string>;
  /** Checks a binary as `--node` does. */
  resolve: (binary: string) => Promise<NodeBinary>;
  measure: (options: RunOptions) => Promise<RunReport>;
  platform: NodeJS.Platform;
  arch: string;
};

const defaultDeps: NodeBisectDeps = {
  releases: () => fetchNodeReleases(),
  install: (version, archive, cacheDir) => installNode({ version, archive, cacheDir }),
  resolve: async (binary) => {
    const [resolved] = await resolveNodeBinaries([binary]);
    if (resolved === undefined) throw new Error(`${binary} could not be checked`);
    return resolved;
  },
  measure: (options) => runMeasurement(options),
  platform: process.platform,
  arch: process.arch,
};

export async function runNodeBisect(
  options: NodeBisectOptions,
  deps: NodeBisectDeps = defaultDeps
): Promise<BisectReport> {
  const progress = options.onProgress ?? (() => {});
  const { good, bad } = options.range;
  const target = nodeArchiveFor(deps.platform, deps.arch);
  if (target === null) {
    throw new Error(`nodejs.org has no archive a bisect can unpack for ${deps.platform}-${deps.arch}`);
  }
  const workDir =
    options.outputDir ?? path.join(options.appDir, ".next-leak", `bisect-node-${good}-${bad}`);
  const cacheDir = options.cacheDir ?? nodeCacheDir();
  await mkdir(workDir, { recursive: true });

  progress("network: nodejs.org (release list, each release's archive and its SHASUMS256.txt)");
  const releases = await deps.releases();
  for (const end of [good, bad]) {
    if (!hasNodeRelease(releases, end, target.indexFile)) {
      throw new Error(`Node ${end} is not a release nodejs.org publishes for ${target.indexFile}`);
    }
  }
  const candidates = nodeVersionsBetween(releases, options.range, target.indexFile);
  progress(
    `${candidates.length} Node release(s) after ${good} up to ${bad}; at most ` +
      `${measurementsFor(candidates.length)} downloads and measurements`
  );

  const judge = async (version: string): Promise<{ judgement: Judgement; detail: string }> => {
    try {
      progress(`node ${version}: installing`);
      const binary = await deps.resolve(await deps.install(version, target.archive(version), cacheDir));
      progress(`node ${version}: measuring ${options.route}`);
      const report = await deps.measure({
        ...options.measurement,
        appDir: options.appDir,
        bootstrapPath: options.bootstrapPath,
        routeFilter: [options.route],
        nodeBinaries: [binary],
        outputDir: path.join(workDir, "runs", `node-${version}`),
        ...(options.signal !== undefined && { signal: options.signal }),
        onProgress: (message) => progress(`node ${version}: ${message}`),
      });
      const result = judgementOf(report.routes.find((route) => route.status !== "skipped") ?? report.routes[0]);
      progress(`node ${version}: ${result.judgement} — ${result.detail}`);
      return result;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      progress(`node ${version}: could not be measured (${message}) — skipping it`);
      return { judgement: "skip", detail: `not measured: ${message}` };
    }
  };

  const outcome = await bisect(good, candidates, judge, () => options.signal?.aborted === true);
  const report: BisectReport = {
    subject: "node",
    mode: "server",
    route: options.route,
    range: options.range,
    canary: false,
    candidates,
    outcome,
    ...((outcome.kind === "found" || outcome.kind === "ambiguous") && {
      compare: `https://github.com/nodejs/node/compare/v${outcome.lastGood}...v${outcome.firstBad}`,
    }),
    workDir,
  };
  await writeFile(path.join(workDir, "bisect.json"), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}
