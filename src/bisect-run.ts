import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { bisect, measurementsFor, type BisectOutcome, type Judge, type Judgement } from "./bisect.js";
import {
  buildFailureReason,
  prepareWorkspace,
  type WorkspaceOptions,
  type WorkspaceResult,
} from "./bisect-workspace.js";
import { effectiveVerdict } from "./confidence.js";
import { candidatePullRequests, type CandidateList } from "./candidate-prs.js";
import {
  canariesBetween,
  compareUrl,
  fetchNextVersions,
  versionsBetween,
  type RegistryDocument,
  type VersionRange,
} from "./next-versions.js";
import { clearCompilerCache } from "./build-cache.js";
import { runBuildMeasurement, type BuildRunOptions, type BuildRunResult } from "./build-run.js";
import { runMeasurement } from "./runner.js";
import type { RouteReport, RunOptions, RunReport } from "./run-types.js";

export type BisectMode = "server" | "build" | "dev";

export type BisectRunOptions = {
  appDir: string;
  bootstrapPath: string;
  range: VersionRange;
  canary: boolean;
  /**
   * `server`: the route's verdict on a built server decides. `dev`: its
   * verdict on `next dev`. `build`: `next build`'s peak memory decides,
   * against the good end's. Default `server`.
   */
  mode?: BisectMode;
  /** The route a server or dev bisect measures; ignored by a build bisect. */
  route: string;
  /** Default `<appDir>/.next-leak/bisect-<good>-<bad>`. */
  outputDir?: string;
  /** How each version is loaded and judged: the same options as a run. */
  measurement: Partial<Omit<RunOptions, "appDir" | "bootstrapPath" | "routeFilter" | "outputDir">>;
  /**
   * List the pull requests in the range found from api.github.com. Default
   * true; `--no-github` turns it off and keeps the compare link.
   */
  listPullRequests?: boolean;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
};

export type BisectRunDeps = {
  versions: () => Promise<RegistryDocument>;
  prepare: (options: WorkspaceOptions) => Promise<WorkspaceResult>;
  measure: (options: RunOptions) => Promise<RunReport>;
  measureBuild: (options: BuildRunOptions) => Promise<BuildRunResult>;
  clearCompilerCache: (appDir: string) => Promise<void>;
  pullRequests: (good: string, bad: string) => Promise<CandidateList>;
};

const defaultDeps: BisectRunDeps = {
  versions: () => fetchNextVersions(),
  prepare: prepareWorkspace,
  measure: (options) => runMeasurement(options),
  measureBuild: (options) => runBuildMeasurement(options),
  clearCompilerCache,
  pullRequests: (good, bad) => candidatePullRequests(good, bad),
};

/** Pull requests printed in the terminal; bisect.json keeps them all. */
const PULL_REQUESTS_SHOWN = 20;

/**
 * How much more than the good end a build's peak has to reach to count as the
 * regression. vercel/next.js#100064 went from 1.72 GiB on 16.3.8 to 4.8–5.0
 * GiB on 16.4.0–16.4.2 (55–59 loader-pool processes instead of 2) and back to
 * 1.68 GiB on 16.4.3; run-to-run spread on one version was a few percent.
 */
export const BUILD_REGRESSION_FACTOR = 2;

/** The highest resident memory the build's process tree reached. */
export function peakTreeBytes(result: BuildRunResult): number {
  return result.treeSamples.reduce((peak, sample) => Math.max(peak, sample.rssBytes), 0);
}

const gib = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(2)} GiB`;

/** Why a build gave nothing to judge: the sampler's reason, Next's, or the end of its output. */
function unmeasuredReason(result: BuildRunResult): string {
  if (result.samplingFailure !== null) {
    return result.samplingFailure;
  }
  return buildFailureReason(result.output) || `exit ${result.exitCode ?? "unknown"}`;
}

/**
 * A build judge: the first build it sees (the good end, measured first) sets
 * the reference, and a version is bad when its peak reaches twice that, or
 * when the build runs out of heap.
 */
export function buildJudge(): (result: BuildRunResult) => { judgement: Judgement; detail: string } {
  let reference: number | null = null;
  return (result) => {
    if (result.heapExhausted) {
      return { judgement: "bad", detail: "the build ran out of heap" };
    }
    if (result.status !== "measured") {
      return { judgement: "skip", detail: `${result.status}: ${unmeasuredReason(result)}` };
    }
    const peak = peakTreeBytes(result);
    const pools = result.treeSamples.reduce((most, sample) => Math.max(most, sample.poolProcesses), 0);
    const described = `peak ${gib(peak)}, ${pools} loader-pool process(es)`;
    if (reference === null) {
      reference = peak;
      return { judgement: "good", detail: `${described} — the reference` };
    }
    return peak >= reference * BUILD_REGRESSION_FACTOR
      ? { judgement: "bad", detail: `${described}, ${(peak / reference).toFixed(1)}x the good end` }
      : { judgement: "good", detail: `${described}, ${(peak / reference).toFixed(1)}x the good end` };
  };
}

export type BisectReport = {
  /** What changes between versions: Next.js (default) or the Node.js the app runs on. */
  subject?: "next" | "node";
  mode: BisectMode;
  route: string;
  range: VersionRange;
  canary: boolean;
  candidates: string[];
  outcome: BisectOutcome;
  /**
   * The canaries between the stable answer's ends, searched when the bisect
   * was not asked for canaries and some were published in between.
   */
  canaryStage?: { candidates: string[]; outcome: BisectOutcome };
  /** The GitHub compare view of the narrowest range found or bounded. */
  compare?: string;
  /** The pull requests in that range, or why they could not be listed. */
  pullRequests?: CandidateList;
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
  if (route.status === "died-of-memory") {
    return { judgement: "bad", detail: `killed for memory: ${route.reason}` };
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

/**
 * What a run says about the route being bisected. `--routes /blog` measures
 * `/blog/[slug]` too, and its verdict says nothing about `/blog`, however
 * `/blog` itself came out.
 */
export function judgeRoute(routes: readonly RouteReport[], named: string): ReturnType<typeof judgementOf> {
  const route = `/${named.split("/").filter(Boolean).join("/")}`;
  const under = routes.filter((report) => report.route.startsWith(`${route}/`)).map((report) => report.route);
  const report = routes.find((entry) => entry.route === route);
  return report === undefined && under.length > 0
    ? { judgement: "skip", detail: `${route} is not a route; name one under it, e.g. --routes ${under[0]}` }
    : judgementOf(report);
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

  const github = options.listPullRequests ?? true;
  // Said before the first request: the security policy promises nothing
  // leaves the machine except where a command says so.
  progress(
    "network: registry.npmjs.org (Next.js versions; the app's package manager installs each one from its registry)" +
      (github ? ", api.github.com (pull requests in the range found)" : "; pull requests not listed (--no-github)")
  );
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

  const mode = options.mode ?? "server";
  const judgeBuild = buildJudge();
  const judge = async (version: string): Promise<{ judgement: Judgement; detail: string }> => {
    const workspace = await deps.prepare({
      appDir: options.appDir,
      version,
      root: path.join(workDir, "workspaces"),
      // A build bisect runs the build as what it measures; next dev needs none.
      build: mode === "server",
      onProgress: progress,
    });
    if (!workspace.ok) {
      progress(`next ${version}: ${workspace.stage} failed — skipping it`);
      return { judgement: "skip", detail: `${workspace.stage} failed: ${workspace.reason}` };
    }
    if (mode === "build") {
      progress(`next ${version}: measuring next build`);
      try {
        // A reused workspace keeps the last build's compiler cache: measured
        // warm, #100064's 16.3.8 peaked at 0.50 GiB with no loader pool
        // instead of 1.66 GiB with two.
        await deps.clearCompilerCache(workspace.dir);
        const result = judgeBuild(
          await deps.measureBuild({
            appDir: workspace.dir,
            ...(options.signal !== undefined && { signal: options.signal }),
            onProgress: (message) => progress(`next ${version}: ${message}`),
          })
        );
        progress(`next ${version}: ${result.judgement} — ${result.detail}`);
        return result;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        progress(`next ${version}: could not be measured (${message}) — skipping it`);
        return { judgement: "skip", detail: `not measured: ${message}` };
      }
    }
    progress(`next ${version}: measuring ${options.route}`);
    try {
      const report = await deps.measure({
        ...options.measurement,
        appDir: workspace.dir,
        bootstrapPath: options.bootstrapPath,
        routeFilter: [options.route],
        ...(mode === "dev" && { dev: true }),
        outputDir: path.join(workDir, "runs", `next-${version}`),
        ...(options.signal !== undefined && { signal: options.signal }),
        onProgress: (message) => progress(`next ${version}: ${message}`),
      });
      const result = judgeRoute(report.routes, options.route);
      progress(`next ${version}: ${result.judgement} — ${result.detail}`);
      return result;
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      progress(`next ${version}: could not be measured (${message}) — skipping it`);
      return { judgement: "skip", detail: `not measured: ${message}` };
    }
  };

  // Each version is measured once: the canary stage asks for its ends again.
  const judged = new Map<string, ReturnType<Judge>>();
  const judgeOnce: Judge = (version) => {
    const known = judged.get(version);
    if (known !== undefined) {
      return known;
    }
    const pending = judge(version);
    judged.set(version, pending);
    return pending;
  };
  const stopped = (): boolean => options.signal?.aborted === true;

  const outcome = await bisect(good, candidates, judgeOnce, stopped);
  const canaryStage = options.canary ? undefined : await narrowToCanaries(outcome);
  const narrowest = bounded(canaryStage?.outcome) ?? bounded(outcome);
  const report: BisectReport = {
    mode,
    route: options.route,
    range: options.range,
    canary: options.canary,
    candidates,
    outcome,
    ...(canaryStage !== undefined && { canaryStage }),
    ...(narrowest !== undefined && {
      compare: compareUrl(narrowest.lastGood, narrowest.firstBad),
      pullRequests: github
        ? await deps.pullRequests(narrowest.lastGood, narrowest.firstBad)
        : { ok: false as const, reason: "not requested (--no-github)" },
    }),
    workDir,
  };
  await writeFile(path.join(workDir, "bisect.json"), `${JSON.stringify(report, null, 2)}\n`);
  return report;

  /**
   * A stable answer across a minor release spans its whole development on
   * main (#97938: 16.2.12 to 16.3.0, 1728 commits); the canaries published in
   * between narrow it to a day's worth (canary.107 to 16.3.0, 16 commits).
   */
  async function narrowToCanaries(
    stable: BisectOutcome
  ): Promise<{ candidates: string[]; outcome: BisectOutcome } | undefined> {
    const range = bounded(stable);
    if (range === undefined || stopped()) {
      return undefined;
    }
    const canaries = canariesBetween(registry, range.lastGood, range.firstBad);
    if (canaries.length === 0) {
      return undefined;
    }
    progress(
      `${canariesCount(canaries.length)} between ${range.lastGood} and ` +
        `${range.firstBad}; narrowing the range: at most ${measurementsFor(canaries.length + 1) - 2} more builds and measurements`
    );
    return {
      candidates: canaries,
      outcome: await bisect(range.lastGood, [...canaries, range.firstBad], judgeOnce, stopped),
    };
  }
}

const canariesCount = (count: number): string => `${count} canar${count === 1 ? "y" : "ies"}`;

/** The range an outcome found or bounded, if it got that far. */
function bounded(outcome: BisectOutcome | undefined): { lastGood: string; firstBad: string } | undefined {
  return outcome !== undefined && (outcome.kind === "found" || outcome.kind === "ambiguous")
    ? { lastGood: outcome.lastGood, firstBad: outcome.firstBad }
    : undefined;
}

/** The candidate pull requests, or why there are none to show. */
function pullRequestLines(list: CandidateList | undefined): string[] {
  if (list === undefined) {
    return [];
  }
  if (!list.ok) {
    return [`candidate pull requests not listed: ${list.reason}`];
  }
  const commits =
    list.listedCommits < list.totalCommits
      ? `${list.totalCommits} commits, the first ${list.listedCommits} read`
      : `${list.totalCommits} commit(s)`;
  const lines = [`${list.prs.length} candidate pull request(s) in ${commits}:`];
  for (const pr of list.prs.slice(0, PULL_REQUESTS_SHOWN)) {
    lines.push(`  #${pr.number}  ${pr.title}`);
  }
  if (list.prs.length > PULL_REQUESTS_SHOWN) {
    lines.push(`  … ${list.prs.length - PULL_REQUESTS_SHOWN} more in bisect.json`);
  }
  return lines;
}

type Words = { does: string; doesNot: string; noun: string; product: string };

/** What an outcome says, in one line. */
function answerLine(outcome: BisectOutcome, words: Words): string {
  switch (outcome.kind) {
    case "found":
      return `first version that ${words.does}: ${words.product} ${outcome.firstBad} (last that does not: ${outcome.lastGood})`;
    case "ambiguous":
      return (
        `the ${words.noun} starts after ${words.product} ${outcome.lastGood} and by ${words.product} ${outcome.firstBad}; ` +
        `${outcome.skipped.join(", ")} could not be judged in between`
      );
    case "ends-disagree":
      return outcome.good.judgement !== "good"
        ? `the good end (${words.product} ${outcome.good.version}) ${words.does} too — the change is before this range`
        : `the bad end (${words.product} ${outcome.bad.version}) ${words.doesNot} here — nothing to search for in this range`;
    case "end-unjudged":
      return `${words.product} ${outcome.end.version} could not be judged (${outcome.end.detail ?? "no detail"}) — the search needs both ends`;
    case "interrupted":
      return "interrupted — the versions above are what was measured";
  }
}

function stepLine(product: string): (step: BisectOutcome["steps"][number]) => string {
  return (step) => {
    const detail = step.detail === undefined ? "" : `  ${step.detail}`;
    return `  ${step.judgement.padEnd(4)}  ${product} ${step.version}${detail}`;
  };
}

/** The bisect's answer, for the terminal. */
export function formatBisect(report: BisectReport): string {
  const { outcome, canaryStage } = report;
  const product = report.subject ?? "next";
  const words: Words =
    report.mode === "build"
      ? { does: "regresses", doesNot: "does not regress", noun: "regression", product }
      : { does: "leaks", doesNot: "does not leak", noun: "leak", product };
  const lines = [`next-leak bisect — ${report.route}, ${product} ${report.range.good}..${report.range.bad}`, ""];
  lines.push(...outcome.steps.map(stepLine(product)));
  let answer = answerLine(outcome, words);
  if (canaryStage !== undefined) {
    const range = bounded(outcome);
    const seen = new Set(outcome.steps.map((step) => step.version));
    lines.push(
      "",
      `  ${canariesCount(canaryStage.candidates.length)} between ${range?.lastGood ?? "?"} and ${range?.firstBad ?? "?"}:`,
      ...canaryStage.outcome.steps.filter((step) => !seen.has(step.version)).map(stepLine(product))
    );
    answer =
      bounded(canaryStage.outcome) === undefined
        ? `${answer}; narrowing it to canaries: ${answerLine(canaryStage.outcome, words)}`
        : answerLine(canaryStage.outcome, words);
  }
  lines.push("", answer);
  if (report.compare !== undefined) {
    lines.push(`changes in between: ${report.compare}`);
  }
  lines.push(
    ...pullRequestLines(report.pullRequests),
    `workspaces, runs and bisect.json: ${report.workDir}`
  );
  return lines.join("\n");
}
