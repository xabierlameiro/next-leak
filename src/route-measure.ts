import { constants as bufferConstants } from "node:buffer";
import { createHash } from "node:crypto";
import path from "node:path";
import { attributeDiff, type AttributedDiff } from "./attribution.js";
import { resolveCodeLocations } from "./code-locations.js";
import type { HeapSample } from "./control-server.js";
import { SnapshotError, type HeapDiff } from "./heap-diff.js";
import { cacheRoots, cacheRootsIn, listCache, removeNewEntries, type CacheListing } from "./isr-cleanup.js";
import { auditMeasurement } from "./judge.js";
import { DEFAULT_MAX_OLD_SPACE_MB, PORT_TAKEN } from "./launcher.js";
import type { DiscoveredRoute } from "./manifests.js";
import { boundedMarkerOf, requestFor, requestHeaders, resolveRoutePath } from "./route-config.js";
import { prerenderedPathsFor, servedPath } from "./route-guidance.js";
import { RITUAL_DEFAULTS } from "./ritual.js";
import { pressureClassOf, reassessPressure, retainedAfterLoad, type PressureVerdictInput } from "./peak-pressure.js";
import { matchSignatures } from "./signatures.js";
import { planRevalidation, revalidateSecondsFor, revalidates } from "./isr.js";
import type { MeasuredRoute, MeasurementContext, RouteReport, RunOptions } from "./run-types.js";

/**
 * Filesystem-safe label for a route. Distinct routes MUST get distinct slugs:
 * `/a/b` and `/a_b` used to collapse onto the same `ISSUE-a_b.md`, and any
 * all-non-ASCII path (`/ñ`) became "root", colliding with `/`. A short digest
 * disambiguates whenever the sanitized form loses information.
 */
/**
 * Mean RSS growth per cycle, excluding the warm-up cycle exactly like the
 * heap verdict does. Reported alongside the heap so a flat heap with growing
 * RSS is visible instead of invisible.
 */
function rssTrend(memorySamples: readonly HeapSample[]): number {
  if (memorySamples.length < 3) {
    return 0;
  }
  const deltas: number[] = [];
  for (let index = 2; index < memorySamples.length; index += 1) {
    const current = memorySamples[index]?.rss;
    const previous = memorySamples[index - 1]?.rss;
    if (current === undefined || previous === undefined) {
      return 0;
    }
    deltas.push(current - previous);
  }
  return deltas.reduce((sum, delta) => sum + delta, 0) / deltas.length;
}

export function routeSlug(route: string): string {
  const sanitized = route.replaceAll(/[^a-zA-Z0-9-]+/g, "_").replace(/^_/, "").replace(/_$/, "");
  if (route === "/") {
    return "root";
  }
  // Only routes made of slashes and slug-safe characters map back one-to-one
  // ("/a/b" → "a_b"). Anything else (a literal "_", "[params]", non-ASCII)
  // could alias another route, so it carries a digest of the full path.
  // `/root` would alias too: "root" is the slug of "/".
  if (/^\/[a-zA-Z0-9\-/]+$/.test(route) && sanitized !== "root") {
    return sanitized;
  }
  const digest = createHash("sha1").update(route).digest("hex").slice(0, 6);
  return sanitized === "" ? `route-${digest}` : `${sanitized}-${digest}`;
}

/** The binary a pass runs on: its own, else the run's first, else next-leak's. */
function nodePathOption(
  options: RunOptions,
  passNodePath: string | undefined
): { nodePath?: string } {
  const nodePath = passNodePath ?? options.nodeBinaries?.[0]?.path;
  return nodePath === undefined ? {} : { nodePath };
}

type RitualOptions = Parameters<MeasurementContext["deps"]["ritual"]>[0];

type Pass =
  | { cycles?: number; dirSuffix: string; nodePath?: string; connections?: number; maxOldSpaceMb?: number; afterWarmup?: RitualOptions["afterWarmup"]; snapshots?: false }
  | undefined;

/**
 * How the load reaches a route's cache. An ISR route whose keys repeat serves
 * its cache unless the request carries the build's own revalidation header;
 * without it the load measures the static cache and nothing else. A route asked
 * for a new key every time has no cache to bypass, and the header would only
 * move the measurement onto Next's revalidation path — see planRevalidation.
 */
/** The prerendered paths a route with no sample params is requested at; empty when it has params. */
function listedPaths(context: MeasurementContext, route: DiscoveredRoute): string[] {
  if (resolveRoutePath(route.path, context.routeConfig) !== null) {
    return [];
  }
  const prerendered = prerenderedPathsFor(context.target.prerender, route.path).map((listed) =>
    servedPath(listed, context.target)
  );
  // Paths the preflight found are already as the build serves them.
  return prerendered.length > 0 ? prerendered : (context.found?.get(route.path)?.paths ?? []);
}

/** Where the request path came from, when the running app showed it. */
function pathFrom(context: MeasurementContext, route: DiscoveredRoute): string | undefined {
  return resolveRoutePath(route.path, context.routeConfig) === null &&
    prerenderedPathsFor(context.target.prerender, route.path).length === 0
    ? context.found?.get(route.path)?.note
    : undefined;
}

function pathFromField(context: MeasurementContext, route: DiscoveredRoute): { requestPathFrom?: string } {
  const from = pathFrom(context, route);
  return from === undefined ? {} : { requestPathFrom: from };
}

function cachePlan(context: MeasurementContext, route: DiscoveredRoute, requestPath: string) {
  const { target, routeConfig } = context;
  const plan = planRevalidation(target.prerender, route.path, routeConfig.headers, requestPath);
  const bounded = boundedMarkerOf(requestPath);
  const driven = plan.kind === "drive" ? plan.headers : undefined;
  const request = requestFor(route.path, routeConfig);
  // The content type a body needs travels with the headers from here on, so
  // every sender labels the body the same way without knowing there is a rule.
  const merged = { ...driven, ...requestHeaders(routeConfig.headers, request) };
  return {
    plan,
    request,
    bounded,
    revalidateSeconds: revalidateSecondsFor(target.prerender, route.path),
    servedFromIsrCache: revalidates(target.prerender, route.path),
    // Serving a cached route keys it has never held fills its store as a side
    // effect of measuring. With `{n%N}` the key set is bounded and the store
    // settles; with `{n}` it never repeats, so growth is expected and the
    // verdict has to say so. True whether or not the load drives revalidation.
    cacheDriven: plan.kind === "no-cache-to-drive" || (plan.kind === "drive" && bounded === null),
    headers: Object.keys(merged).length === 0 ? undefined : merged,
  };
}

/** Whether the load of this route carries the revalidation header. */
export function isRevalidationDriven(
  context: MeasurementContext,
  route: DiscoveredRoute,
  requestPath: string
): boolean {
  return cachePlan(context, route, requestPath).plan.kind === "drive";
}

function connectionsOption(options: RunOptions, passConnections: number | undefined) {
  const connections = passConnections ?? options.connections;
  return connections === undefined ? {} : { connections };
}

function heapLimitOption(options: RunOptions, passLimitMb: number | undefined) {
  const maxOldSpaceMb = passLimitMb ?? options.maxOldSpaceMb;
  return maxOldSpaceMb === undefined ? {} : { maxOldSpaceMb };
}

/** The ritual's options for one pass: the run's settings, the pass's overrides, the route's load shape. */
async function ritualOptionsFor(
  context: MeasurementContext,
  route: DiscoveredRoute,
  requestPath: string,
  index: number,
  pass: Pass,
  cache: ReturnType<typeof cachePlan>
) {
  const { deps, options, target, workDir, routeConfig } = context;
  const cycles = pass?.cycles ?? options.cycles;
  const paths = listedPaths(context, route);
  return {
    serverPath: target.standaloneServer,
    ...(options.dev === true && {
      dev: { appDir: target.appDir, ...(options.devArgs !== undefined && { args: options.devArgs }) },
    }),
    ...(target.serverCwd !== undefined && { serverCwd: target.serverCwd }),
    route: requestPath,
    ...(paths.length > 0 && { paths }),
    workDir: path.join(
      workDir,
      `${String(index + 1).padStart(2, "0")}-${routeSlug(route.path)}${pass?.dirSuffix ?? ""}`
    ),
    bootstrapPath: options.bootstrapPath,
    appPort: await deps.freePort(),
    ...nodePathOption(options, pass?.nodePath),
    ...(cache.cacheDriven && { cacheDriven: true }),
    ...(cache.plan.kind === "drive" && { revalidationDriven: true }),
    progress: context.progress,
    ...(options.warmupRequests !== undefined && { warmupRequests: options.warmupRequests }),
    ...(options.loadRequests !== undefined && { loadRequests: options.loadRequests }),
    ...connectionsOption(options, pass?.connections),
    ...(pass?.afterWarmup !== undefined && { afterWarmup: pass.afterWarmup }),
    ...(pass?.snapshots === false && { snapshots: false as const }),
    ...(cycles !== undefined && { cycles }),
    ...(options.idleMs !== undefined && { idleMs: options.idleMs }),
    ...heapLimitOption(options, pass?.maxOldSpaceMb),
    ...(options.readyTimeoutMs !== undefined && { readyTimeoutMs: options.readyTimeoutMs }),
    ...(cache.headers !== undefined && { headers: cache.headers }),
    ...(cache.request !== undefined && { request: cache.request }),
    ...abandonOptions(routeConfig),
  };
}

function abandonOptions(routeConfig: MeasurementContext["routeConfig"]) {
  return {
    ...(routeConfig.abandonAfterMs !== undefined && { abandonAfterMs: routeConfig.abandonAfterMs }),
    ...(routeConfig.abandonFrom !== undefined && { abandonFrom: routeConfig.abandonFrom }),
  };
}

type RitualOutput = Awaited<ReturnType<MeasurementContext["deps"]["ritual"]>>;

/**
 * The snapshot diff behind a verdict, or why there is none. The diff names the
 * retaining object; the verdict does not depend on it, so losing it never
 * costs the measurement.
 */
async function diffFor(
  context: MeasurementContext,
  route: DiscoveredRoute,
  result: Pick<RitualOutput, "snapshotFailure" | "baselineSnapshot" | "afterSnapshot" | "requestsPerCycle">,
  verdict: string
): Promise<{ diff: HeapDiff | null; attributionGap?: MeasuredRoute["attributionGap"] }> {
  const { deps, options, progress } = context;
  if (result.snapshotFailure !== undefined) {
    // The measurement finished; only its last snapshot did not. Say so and
    // keep the verdict, rather than reporting the route as a failure and
    // throwing away every cycle that did complete.
    progress(`no snapshot to attribute for ${route.path}: ${result.snapshotFailure}`);
    return {
      diff: null,
      attributionGap: { reason: "snapshot-unavailable", detail: result.snapshotFailure },
    };
  }
  // `pressure` is excluded alongside `stable`: both describe a process that
  // retained nothing between cycles, so a baseline-to-after diff has nothing
  // to name, and the step is not cheap — a 1.7 GB snapshot took a whole run
  // down on the #97424 reproduction. `--diff-all` still forces it.
  if ((verdict === "stable" || verdict === "pressure") && options.diffAll !== true) {
    return { diff: null };
  }
  // A diff of hundreds of MB is minutes of CPU nothing can interrupt. After a
  // Ctrl+C, or a supervisor's SIGTERM that turns into SIGKILL seconds later,
  // the run's job is to write what it has: the snapshots stay on disk.
  if (options.signal?.aborted === true) {
    return {
      diff: null,
      attributionGap: {
        reason: "interrupted",
        detail: `baseline ${result.baselineSnapshot}, after ${result.afterSnapshot}`,
      },
    };
  }
  progress(`diffing snapshots for ${route.path}`);
  try {
    return { diff: await deps.diff(result.baselineSnapshot, result.afterSnapshot) };
  } catch (cause) {
    // Losing a finished measurement because the extra step failed is the worse
    // outcome by far — measured on the #97424 reproduction, where a 1.7 GB
    // snapshot took the whole run down with it.
    const message = cause instanceof Error ? cause.message : String(cause);
    const advice = smallerRunAdvice(cause, {
      requestsPerCycle: result.requestsPerCycle,
      baselineSnapshot: result.baselineSnapshot,
      warmupRequests: options.warmupRequests ?? RITUAL_DEFAULTS.warmupRequests,
    });
    progress(`snapshot diff unavailable for ${route.path}: ${message}${advice}`);
    return {
      diff: null,
      attributionGap: { reason: "snapshot-unreadable", detail: `${message}${advice}` },
    };
  }
}

/**
 * Runs one measured process and removes the cache entries it wrote.
 *
 * Under `next dev` nothing is persisted next to the build, so there is nothing
 * to remove. The cleanup runs however the process ended: a run that died of
 * heap wrote its renders too.
 */
async function withCacheCleanup<T>(context: MeasurementContext, run: () => Promise<T>): Promise<T> {
  if (context.options.dev === true) {
    return run();
  }
  const { serverCwd, standaloneServer } = context.target;
  const roots = serverCwd === undefined ? cacheRoots(standaloneServer) : cacheRootsIn(serverCwd);
  let before: CacheListing;
  try {
    before = await listCache(roots);
  } catch (cause) {
    // The measurement does not depend on it; a full disk later is the cost.
    context.progress(`cannot list the build's cache, so it will not be cleaned: ${messageOf(cause)}`);
    return run();
  }
  try {
    return await run();
  } finally {
    await reportCleanup(context, before);
  }
}

/** Never throws: a cleanup that fails must not replace the measurement's own outcome. */
async function reportCleanup(context: MeasurementContext, before: CacheListing): Promise<void> {
  try {
    const removed = await removeNewEntries(before);
    if (removed.files > 0) {
      context.progress(
        `removed ${removed.files} cache entr${removed.files === 1 ? "y" : "ies"} ` +
          `(${(removed.bytes / (1024 * 1024)).toFixed(1)} MB) the server wrote next to the build`
      );
    }
  } catch (cause) {
    context.progress(`could not remove the cache entries the server wrote: ${messageOf(cause)}`);
  }
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}


/**
 * The ritual, started once more on another port when the first one was taken.
 *
 * A port is picked by binding to 0 and closing, and the server binds it a
 * moment later: anything else on the machine can take it in between. It did
 * on a CI runner, and the run reported the route as failed. That is an
 * accident of the machine, not something about the app.
 */
async function ritualOnFreePort(context: MeasurementContext, ritualOptions: RitualOptions) {
  const { deps, progress } = context;
  try {
    return await deps.ritual(ritualOptions);
  } catch (cause) {
    if (!messageOf(cause).includes(PORT_TAKEN)) {
      throw cause;
    }
    progress(`port ${ritualOptions.appPort} was taken while the server started: starting again on another`);
    return deps.ritual({ ...ritualOptions, appPort: await deps.freePort() });
  }
}

/** Ritual, audit, diff and attribution for one route in a fresh process. */
export async function measureRoute(
  context: MeasurementContext,
  route: DiscoveredRoute,
  requestPath: string,
  index: number,
  pass: Pass = undefined,
  onMeasured?: (provisional: MeasuredRoute) => Promise<void>
): Promise<RouteReport> {
  const { routeConfig, progress } = context;
  const cache = cachePlan(context, route, requestPath);
  const ritualOptions = await ritualOptionsFor(context, route, requestPath, index, pass, cache);
  const result = await withCacheCleanup(context, () => ritualOnFreePort(context, ritualOptions));

  // Audited before anything is derived from the verdict: a measurement that
  // did not observe what it claims must not drive a diff, an attribution, or
  // a headline.
  const confidence = audit(context, cache.servedFromIsrCache, result, pass?.maxOldSpaceMb);
  const verdict = confidence.supersededVerdict ?? result.trend.verdict;
  if (confidence.supersededVerdict !== undefined) {
    progress(`withdrawing ${route.path} verdict: evidence does not support it`);
  }
  const measured: MeasuredRoute = {
    route: route.path,
    status: "measured",
    requestPath,
    ...pathFromField(context, route),
    ...(pass?.cycles !== undefined && { resolvedWithCycles: pass.cycles }),
    ...(pass?.connections !== undefined && { connections: pass.connections }),
    ...(result.slowStart !== undefined && {
      connections: result.slowStart.connections,
      slowStartRenderMs: Math.round(result.slowStart.renderMs),
    }),
    ...(pass?.maxOldSpaceMb !== undefined && { maxOldSpaceMb: pass.maxOldSpaceMb }),
    samples: result.samples,
    memorySamples: result.memorySamples,
    peaks: result.peaks,
    ...(cache.revalidateSeconds !== null && { revalidatedEverySeconds: cache.revalidateSeconds }),
    ...(cache.servedFromIsrCache && { servedFromIsrCache: true as const }),
    ...(cache.plan.kind === "drive" && { revalidationDriven: true as const }),
    ...(cache.bounded !== null && { keyCardinality: cache.bounded.bound }),
    unreclaimedSamples: result.unreclaimedSamples,
    unreclaimedTrend: result.unreclaimedTrend,
    requestsPerCycle: result.requestsPerCycle,
    ...(cache.request !== undefined && cache.request.method !== "GET" && { method: cache.request.method }),
    ...(routeConfig.abandonAfterMs !== undefined && {
      abandon: {
        afterMs: routeConfig.abandonAfterMs,
        from: routeConfig.abandonFrom ?? "first-byte",
      },
    }),
    timings: result.timings,
    loadOutcomes: result.loadOutcomes,
    settleOutcomes: result.settleOutcomes,
    confidence,
    trend: result.trend,
    growthPer1000Requests: (result.trend.growthPerCycle / result.requestsPerCycle) * 1000,
    rssPer1000Requests: (rssTrend(result.memorySamples) / result.requestsPerCycle) * 1000,
    baselineSnapshot: result.baselineSnapshot,
    afterSnapshot: result.afterSnapshot,
    diff: null,
    attribution: null,
    signatures: [],
  };
  // Saved before the diff, which on a large heap is minutes nothing can cut
  // short: run 3 of the vercel/next.js#97938 stability series died there, in
  // its first pass, and nothing had been written. Until the diff lands this
  // copy says the snapshots were not compared, which is true if it never does.
  await onMeasured?.({
    ...measured,
    attributionGap: {
      reason: "interrupted",
      detail: `baseline ${result.baselineSnapshot}, after ${result.afterSnapshot}`,
    },
  });
  return withDiff(context, route, measured, result, verdict);
}

function audit(
  context: MeasurementContext,
  revalidatesFromCache: boolean,
  result: Pick<
    RitualOutput,
    "trend" | "memorySamples" | "peaks" | "requestsPerCycle" | "loadOutcomes" | "settleOutcomes"
  >,
  passHeapMb: number | undefined
) {
  const { options, routeConfig } = context;
  return auditMeasurement(result.trend, {
    memorySamples: result.memorySamples,
    peaks: result.peaks,
    requestsPerCycle: result.requestsPerCycle,
    loadOutcomes: result.loadOutcomes,
    settleOutcomes: result.settleOutcomes,
    maxOldSpaceMb: heapLimitFor(options, passHeapMb),
    warmupRequests: options.warmupRequests ?? RITUAL_DEFAULTS.warmupRequests,
    // Decides whether the cache-residency remedy exists on this route: bounding
    // the keys of an ISR route hands the requests back to the cache.
    revalidatesFromCache,
    ...abandonOptions(routeConfig),
  });
}

function heapLimitFor(options: RunOptions, passHeapMb: number | undefined): number {
  return passHeapMb ?? options.maxOldSpaceMb ?? DEFAULT_MAX_OLD_SPACE_MB;
}

async function withDiff(
  context: MeasurementContext,
  route: DiscoveredRoute,
  measured: MeasuredRoute,
  result: Parameters<typeof diffFor>[2],
  verdict: string
): Promise<MeasuredRoute> {
  const { diff, attributionGap } = await diffFor(context, route, result, verdict);
  return {
    ...measured,
    diff,
    ...(attributionGap !== undefined && { attributionGap }),
    attribution: diff === null ? null : await attribute(context, diff),
    signatures: diff === null ? [] : matchSignatures(diff, context.nextVersion),
  };
}

function pressureInput(context: MeasurementContext, measured: MeasuredRoute): PressureVerdictInput {
  return {
    trend: measured.trend,
    peaks: measured.peaks,
    ...(retainedAfterLoad(measured.memorySamples) ?? { retainedHeapBytes: 0, retainedTotalBytes: 0 }),
    maxOldSpaceMb: heapLimitFor(context.options, measured.maxOldSpaceMb),
  };
}

/**
 * Whether a `pressure` verdict rests on rss read after a heap snapshot.
 *
 * Writing the baseline snapshot raises the rss of the process for the rest of
 * the run. Measured 2026-12-29 (Next 16.5.3, Node 24, `--ci`) on an ISR page
 * retaining 40 MB: peaks of 519-544 MB with the snapshot, `pressure`, and
 * 337-357 MB without it, `stable`. The JS heap peaks did not move, so a
 * `heap` class pressure stands as it is.
 */
export function needsPeakCheck(context: MeasurementContext, report: RouteReport): report is MeasuredRoute {
  return (
    report.status === "measured" &&
    report.peaksRemeasured === undefined &&
    pressureClassOf(pressureInput(context, report)) === "rss"
  );
}

/**
 * Reads the peaks of a route again in a fresh process that takes no snapshot,
 * and judges `pressure` on those. The retention verdict, its samples and its
 * snapshots stay the first pass's.
 */
export async function remeasurePeaks(
  context: MeasurementContext,
  route: DiscoveredRoute,
  requestPath: string,
  index: number,
  measured: MeasuredRoute,
  pass: { dirSuffix: string; nodePath?: string }
): Promise<MeasuredRoute> {
  const cache = cachePlan(context, route, requestPath);
  const ritualOptions = await ritualOptionsFor(
    context,
    route,
    requestPath,
    index,
    {
      ...pass,
      snapshots: false,
      ...(measured.connections !== undefined && { connections: measured.connections }),
      ...(measured.maxOldSpaceMb !== undefined && { maxOldSpaceMb: measured.maxOldSpaceMb }),
    },
    cache
  );
  const { peaks } = await withCacheCleanup(context, () => ritualOnFreePort(context, ritualOptions));
  const trend = reassessPressure({ ...pressureInput(context, measured), peaks });
  const judged: MeasuredRoute = {
    ...measured,
    peaks,
    peaksRemeasured: { firstPassRss: Math.max(...measured.peaks.map((peak) => peak.rss)) },
    trend,
  };
  const confidence = audit(context, cache.servedFromIsrCache, judged, measured.maxOldSpaceMb);
  const verdict = confidence.supersededVerdict ?? trend.verdict;
  // A route that is no longer `pressure` can earn the diff the first pass
  // skipped; one whose final snapshot failed still has none to read.
  return measured.attributionGap === undefined
    ? withDiff(context, route, { ...judged, confidence }, judged, verdict)
    : { ...judged, confidence };
}

/**
 * What to lower so the next run produces a diffable snapshot.
 *
 * Naming a number beats naming the size that failed: someone reading "1343 MB,
 * past 512 MB" still has to guess what to try next. The estimate assumes the
 * parsed sections scale with the traffic served, which is the same assumption
 * behind the growth gate, and it is rounded down to a round number so nobody
 * reads four significant figures as a promise.
 *
 * Which traffic depends on the snapshot. The baseline is written after warm-up
 * and before the first cycle, so when it is the one refused no `--requests`
 * changes it: on the vercel/next.js#99077 reproduction the default 200 warm-up
 * requests alone put it past the ceiling, and the run only became diffable
 * with a lower `--warmup`.
 *
 * Empty string when the failure was not about size, so the caller can append
 * it unconditionally.
 */
function smallerRunAdvice(
  cause: unknown,
  run: { requestsPerCycle: number; baselineSnapshot: string; warmupRequests: number }
): string {
  if (!(cause instanceof SnapshotError) || cause.parsedBytes === undefined || cause.parsedBytes <= 0) {
    return "";
  }
  const fromWarmup = cause.file !== undefined && cause.file === run.baselineSnapshot;
  const served = fromWarmup ? run.warmupRequests : run.requestsPerCycle;
  const ceiling = bufferConstants.MAX_STRING_LENGTH;
  // Aim under the ceiling rather than at it: a snapshot that lands on the line
  // is one noisy cycle away from being refused again.
  const suggested = Math.floor(((served * ceiling) / cause.parsedBytes) * 0.8);
  const fits = suggested >= 1 && suggested < served;
  const rounded = suggested >= 100 ? Math.floor(suggested / 100) * 100 : suggested;
  if (fromWarmup) {
    const what = ". It is the baseline, written after warm-up and before any cycle, so --requests does not change it";
    return fits ? `${what}. Around --warmup ${rounded} should keep it diffable` : `${what}. Lower --warmup`;
  }
  return fits
    ? `. Around --requests ${rounded} should keep it diffable`
    : ". Lower --requests or --cycles to keep the heap smaller if you need it";
}

/**
 * Owners for a diff: module ids against the build's registry, and the
 * functions of each chain against the sourcemaps. Null when the app offers
 * neither, so the report can say owners are unavailable rather than unknown.
 */
async function attribute(context: MeasurementContext, diff: HeapDiff): Promise<AttributedDiff | null> {
  const sources = await (context.deps.locations ?? resolveCodeLocations)(diff, context.target.appDir);
  return context.registry.size === 0 && sources.size === 0
    ? null
    : attributeDiff(diff, context.registry, sources);
}
