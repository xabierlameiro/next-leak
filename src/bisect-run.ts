import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { bisect, measurementsFor, type BisectOutcome, type Judgement } from "./bisect.js";
import { prepareWorkspace, type WorkspaceOptions, type WorkspaceResult } from "./bisect-workspace.js";
import { effectiveVerdict } from "./confidence.js";
import {
  compareUrl,
  fetchNextVersions,
  versionsBetween,
  type RegistryDocument,
  type VersionRange,
} from "./next-versions.js";
import { runMeasurement } from "./runner.js";
import type { RouteReport, RunOptions, RunReport } from "./run-types.js";

export type BisectRunOptions = {
  appDir: string;
  bootstrapPath: string;
  range: VersionRange;
  canary: boolean;
  route: string;
  /** Default `<appDir>/.next-leak/bisect-<good>-<bad>`. */
  outputDir?: string;
  /** How each version is loaded and judged: the same options as a run. */
  measurement: Partial<Omit<RunOptions, "appDir" | "bootstrapPath" | "routeFilter" | "outputDir">>;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
};

export type BisectRunDeps = {
  versions: () => Promise<RegistryDocument>;
  prepare: (options: WorkspaceOptions) => Promise<WorkspaceResult>;
  measure: (options: RunOptions) => Promise<RunReport>;
};

const defaultDeps: BisectRunDeps = {
  versions: () => fetchNextVersions(),
  prepare: prepareWorkspace,
  measure: (options) => runMeasurement(options),
};

export type BisectReport = {
  route: string;
  range: VersionRange;
  canary: boolean;
  candidates: string[];
  outcome: BisectOutcome;
  /** The GitHub compare view, when a first bad version was found or bounded. */
  compare?: string;
  workDir: string;
};

/**
 * What one version's measurement of the route says about the regression.
 *
 * `leak` is bad. A route that settles (`stable`, `saturating`) or reaches a
 * ceiling it observed (`pressure`) is good. Undecided, failed or skipped
 * measurements are skipped, as `git bisect skip` does: they say nothing
 * either way, and guessing would send the search the wrong way half the time.
 */
export function judgementOf(route: RouteReport | undefined): { judgement: Judgement; detail: string } {
  if (route === undefined) {
    return { judgement: "skip", detail: "the route was not found in this version's build" };
  }
  if (route.status === "died-of-heap") {
    return { judgement: "bad", detail: `ran out of heap: ${route.reason}` };
  }
  if (route.status !== "measured") {
    return { judgement: "skip", detail: `${route.status}: ${route.reason}` };
  }
  const verdict = effectiveVerdict(route);
  const rate = `${(route.growthPer1000Requests / (1024 * 1024)).toFixed(2)} MB/1000 req`;
  if (verdict === "leak") {
    return { judgement: "bad", detail: `leak (${rate})` };
  }
  if (verdict === "inconclusive") {
    return { judgement: "skip", detail: `inconclusive (${rate})` };
  }
  return { judgement: "good", detail: `${verdict} (${rate})` };
}

/** Searches the range for the first Next.js version where the route leaks. */
export async function runBisect(
  options: BisectRunOptions,
  deps: BisectRunDeps = defaultDeps
): Promise<BisectReport> {
  const progress = options.onProgress ?? (() => {});
  const { good, bad } = options.range;
  const workDir =
    options.outputDir ?? path.join(options.appDir, ".next-leak", `bisect-${good}-${bad}`);
  await mkdir(workDir, { recursive: true });

  const registry = await deps.versions();
  const candidates = versionsBetween(registry, options.range, { canary: options.canary });
  if (candidates.at(-1) !== bad) {
    throw new Error(
      `next ${bad} is not a published ${options.canary ? "" : "stable "}release — ` +
        `pick a bad end the registry has${options.canary ? "" : ", or add --canary"}`
    );
  }
  if (!(good in registry.versions)) {
    throw new Error(`next ${good} is not a published release — pick a good end the registry has`);
  }
  progress(
    `${candidates.length} version(s) after ${good} up to ${bad}; at most ` +
      `${measurementsFor(candidates.length)} builds and measurements`
  );

  const judge = async (version: string): Promise<{ judgement: Judgement; detail: string }> => {
    const workspace = await deps.prepare({
      appDir: options.appDir,
      version,
      root: path.join(workDir, "workspaces"),
      onProgress: progress,
    });
    if (!workspace.ok) {
      progress(`next ${version}: ${workspace.stage} failed — skipping it`);
      return { judgement: "skip", detail: `${workspace.stage} failed: ${workspace.reason}` };
    }
    progress(`next ${version}: measuring ${options.route}`);
    try {
      const report = await deps.measure({
        ...options.measurement,
        appDir: workspace.dir,
        bootstrapPath: options.bootstrapPath,
        routeFilter: [options.route],
        outputDir: path.join(workDir, "runs", `next-${version}`),
        ...(options.signal !== undefined && { signal: options.signal }),
        onProgress: (message) => progress(`next ${version}: ${message}`),
      });
      const result = judgementOf(report.routes.find((route) => route.status !== "skipped") ?? report.routes[0]);
      progress(`next ${version}: ${result.judgement} — ${result.detail}`);
      return result;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      progress(`next ${version}: could not be measured (${message}) — skipping it`);
      return { judgement: "skip", detail: `not measured: ${message}` };
    }
  };

  const outcome = await bisect(good, candidates, judge, () => options.signal?.aborted === true);
  const report: BisectReport = {
    route: options.route,
    range: options.range,
    canary: options.canary,
    candidates,
    outcome,
    ...((outcome.kind === "found" || outcome.kind === "ambiguous") && {
      compare: compareUrl(outcome.lastGood, outcome.firstBad),
    }),
    workDir,
  };
  await writeFile(path.join(workDir, "bisect.json"), `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

/** The bisect's answer, for the terminal. */
export function formatBisect(report: BisectReport): string {
  const { outcome } = report;
  const lines = [`next-leak bisect — ${report.route}, next ${report.range.good}..${report.range.bad}`, ""];
  for (const step of outcome.steps) {
    const detail = step.detail === undefined ? "" : `  ${step.detail}`;
    lines.push(`  ${step.judgement.padEnd(4)}  next ${step.version}${detail}`);
  }
  lines.push("");
  switch (outcome.kind) {
    case "found":
      lines.push(
        `first version that leaks: next ${outcome.firstBad} (last that does not: ${outcome.lastGood})`
      );
      break;
    case "ambiguous":
      lines.push(
        `the leak starts after next ${outcome.lastGood} and by next ${outcome.firstBad}; ` +
          `${outcome.skipped.join(", ")} could not be judged in between`
      );
      break;
    case "ends-disagree":
      lines.push(
        outcome.good.judgement !== "good"
          ? `the good end (next ${outcome.good.version}) leaks too — the change is before this range`
          : `the bad end (next ${outcome.bad.version}) does not leak here — nothing to search for in this range`
      );
      break;
    case "end-unjudged":
      lines.push(`next ${outcome.end.version} could not be judged (${outcome.end.detail ?? "no detail"}) — the search needs both ends`);
      break;
    case "interrupted":
      lines.push("interrupted — the versions above are what was measured");
      break;
  }
  if (report.compare !== undefined) {
    lines.push(`changes in between: ${report.compare}`);
  }
  lines.push(`workspaces, runs and bisect.json: ${report.workDir}`);
  return lines.join("\n");
}
