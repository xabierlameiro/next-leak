import { RUN_SCHEMA_VERSION } from "./run-schema.js";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { effectiveVerdict, resolveCycles, settleCycles, warrantsIssueDraft } from "./confidence.js";
import { diskShortfall, keepsSnapshots, pruneRuns, removeRouteSnapshots } from "./snapshot-retention.js";
import { captureEnvironment, memoryLimitBytes, memoryLimitWarning } from "./environment.js";
import { diffSnapshotFiles } from "./heap-diff.js";
import { DEFAULT_MAX_OLD_SPACE_MB } from "./launcher.js";
import {
  discoverPagesRoutes,
  discoverRewriteRoutes,
  discoverRoutes,
  type DiscoveredRoute,
  type PrerenderManifest,
} from "./manifests.js";
import { extractModuleRegistry } from "./module-registry.js";
import { dynamicSegmentsOf, loadRouteConfig, mixesMarkers, requestFor, requestHeaders, resolveRoutePath, ROUTE_CONFIG_FILE, type RouteConfig } from "./route-config.js";
import {
  describeGroups,
  groupByCause,
  judgeAnswers,
  noRouteServes,
  runPreflight,
  stoppedByPreflight,
  summarize,
} from "./preflight.js";
import { prerenderedErrorStatus, prerenderedPathsFor, servedPath, withTrailingSlash } from "./route-guidance.js";
import type { FoundPath } from "./sample-paths.js";
import { PassDeferred, RITUAL_DEFAULTS, runRitual } from "./ritual.js";
import { knownCausesInRange, readNextVersion } from "./signatures.js";
import { validateTarget, type ValidatedTarget } from "./target.js";
import { validateDevTarget } from "./dev-target.js";
import { detectBuiltProxy, detectSourceProxy, type ProxyInfo } from "./proxy-detect.js";
import { planRevalidation } from "./isr.js";
import { minGrowthFor } from "./trend.js";
import { routeSlug } from "./route-measure.js";
import { observedThroughput } from "./eta.js";
import { formatDuration } from "./format-duration.js";
import {
  DEFAULT_CONFIRM_BUDGET_MS,
  isPendingRepetition,
  measureRepeatedly,
  repeatQueued,
  repetitionRank,
  type DeferRepetition,
  type PendingRepetition,
} from "./route-passes.js";
import { contentHashes as hashRoutes } from "./content-hash.js";
import { orderForMeasuring, type MeasureTier } from "./measure-order.js";
import { renderModeOf } from "./render-mode.js";
import type {
  MeasurementContext,
  ProgressFn,
  RouteReport,
  RunnerDeps,
  RunOptions,
  RunParameters,
  RunReport,
} from "./run-types.js";

export type {
  MeasuredRoute,
  NodeVersionResult,
  RepetitionSummary,
  RouteReport,
  RunnerDeps,
  RunOptions,
  RunParameters,
  RunReport,
} from "./run-types.js";
export { formatDuration } from "./format-duration.js";
export { routeSlug } from "./route-measure.js";
export { aggregateRepetitions } from "./route-passes.js";

/** Conservative local throughput (measured 250–700 rps in validation runs). */
const ESTIMATED_RPS = 250;
const PER_ROUTE_OVERHEAD_SECONDS = 10;
/**
 * Two `SETTLE_POLL_MS` polls: the shortest window in which `waitUntilSettled`
 * can hold two heap readings side by side, so the fastest a cycle's idle phase
 * can possibly end. Keep in step with `ritual.ts`.
 */
const MIN_SETTLE_SECONDS = 4;

export type RunEstimate = {
  /**
   * Costs no run avoids: process launch, GC, snapshots and the minimum
   * settle. Request-serving time is left out on purpose — throughput is the
   * one term that swings 10x between a hello-world route and a real one, so a
   * floor that guessed at it would not be a floor.
   */
  fastSeconds: number;
  /** Full idle window every cycle, at the lowest throughput ever measured. */
  slowSeconds: number;
};

/**
 * How many first passes' worth of cycles one route can cost: the pass and its
 * re-measurement, a confirmation from a fresh server and its re-measurement,
 * and the longer pass that settles a disagreement. On the vercel/next.js#97938
 * slug route that is 4 + 8 + 4 + 8 + 16 cycles.
 */
export function worstCasePasses(cycles: number): number {
  const settle = settleCycles(cycles) > resolveCycles(cycles) ? settleCycles(cycles) : 0;
  return Math.round(((cycles + resolveCycles(cycles)) * 2 + settle) / cycles);
}

export function estimateRun(routeCount: number, parameters: RunParameters): RunEstimate {
  const settleSeconds = Math.min(MIN_SETTLE_SECONDS, parameters.idleMs / 1000);
  const slowPerRoute =
    parameters.warmupRequests / ESTIMATED_RPS +
    parameters.cycles * (parameters.loadRequests / ESTIMATED_RPS + parameters.idleMs / 1000) +
    PER_ROUTE_OVERHEAD_SECONDS;
  const fastPerRoute = PER_ROUTE_OVERHEAD_SECONDS + parameters.cycles * settleSeconds;
  return {
    fastSeconds: Math.round(routeCount * fastPerRoute),
    slowSeconds: Math.round(routeCount * slowPerRoute),
  };
}

/**
 * A point estimate cannot be right across app weights: the adaptive idle ends
 * as soon as the heap holds still, which on a small app is almost at once. A
 * range says that out loud instead of quoting the worst case as the price.
 */
export function formatEstimate(estimate: RunEstimate): string {
  const fast = formatDuration(estimate.fastSeconds);
  const slow = formatDuration(estimate.slowSeconds);
  return fast === slow ? `≈ ${slow}` : `≈ ${fast}–${slow}`;
}


export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("could not allocate a port"));
        return;
      }
      server.close(() => resolve(address.port));
    });
  });
}

const detectProxy = (appDir: string, dev: boolean): Promise<ProxyInfo | null> =>
  dev ? detectSourceProxy(appDir) : detectBuiltProxy(appDir);

async function findProxy(
  deps: RunnerDeps,
  appDir: string,
  dev: boolean,
  progress: (message: string) => void
): Promise<ProxyInfo | null> {
  const proxy = await (deps.proxy ?? detectProxy)(appDir, dev);
  if (proxy !== null) {
    const where = proxy.runtime === null ? "" : ` on the ${proxy.runtime} runtime`;
    progress(`proxy${where}: it runs before every route it matches`);
  }
  return proxy;
}

const defaultDeps: RunnerDeps = {
  ritual: runRitual,
  diff: diffSnapshotFiles,
  freePort,
  registry: extractModuleRegistry,
  nextVersion: readNextVersion,
};

/** Trailing slashes stripped without a regex, so no backtracking is possible. */
function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value[end - 1] === "/") {
    end -= 1;
  }
  return value.slice(0, end);
}

/**
 * The dynamic route template a concrete URL is served by, or null. A URL
 * passed as a selector matches no template by itself, and a reader who sees
 * that route measured anyway (through another selector's prefix) thinks the
 * URL was what ran.
 */
export function templateServing(routes: readonly DiscoveredRoute[], url: string): string | null {
  const parts = trimTrailingSlashes(url).split("/").filter((part) => part !== "");
  const fits = (template: string): boolean => {
    const segments = template.split("/").filter((segment) => segment !== "");
    let at = 0;
    for (const [index, segment] of segments.entries()) {
      if (segment.startsWith("[[...")) {
        return index === segments.length - 1;
      }
      if (segment.startsWith("[...")) {
        return index === segments.length - 1 && at < parts.length;
      }
      const part = parts[at];
      if (part === undefined || (!segment.startsWith("[") && segment !== part)) {
        return false;
      }
      at += 1;
    }
    return at === parts.length;
  };
  return routes.find((route) => route.path.includes("[") && fits(route.path))?.path ?? null;
}

/**
 * Segment-aware selector filtering: "/" selects only "/", "/api" selects
 * "/api" and "/api/health" but never "/apiary".
 */
export function filterRoutes(
  routes: DiscoveredRoute[],
  selectors: readonly string[],
  progress: ProgressFn
): DiscoveredRoute[] {
  const matches = (routePath: string, selector: string): boolean => {
    const normalized = trimTrailingSlashes(selector);
    if (normalized === "") {
      return routePath === "/";
    }
    return routePath === normalized || routePath.startsWith(`${normalized}/`);
  };
  for (const selector of selectors) {
    if (!routes.some((route) => matches(route.path, selector))) {
      const template = templateServing(routes, selector);
      progress(
        template === null
          ? `selector "${selector}" matched no discovered route`
          : `selector "${selector}" is a URL of ${template}, not a route: select ${template}, and set the URL ` +
              "it requests with sample params in next-leak.config.json"
      );
    }
  }
  return routes.filter((route) => selectors.some((selector) => matches(route.path, selector)));
}

/**
 * The path a route is requested at: its sample params from the config, or the
 * first of the paths the build prerendered for it.
 */
export function requestPathFor(
  route: DiscoveredRoute,
  routeConfig: RouteConfig,
  prerender: PrerenderManifest | undefined
): string | null {
  return resolveRoutePath(route.path, routeConfig) ?? prerenderedPathsFor(prerender, route.path)[0] ?? null;
}

/**
 * The path as the build serves it. A path the preflight found already is: it
 * was asked of the running app, so base path and trailing slash are in it.
 */
export function servedRequestPath(
  route: DiscoveredRoute,
  routeConfig: RouteConfig,
  target: ValidatedTarget,
  found?: ReadonlyMap<string, FoundPath>
): string | null {
  const named = requestPathFor(route, routeConfig, target.prerender);
  if (named !== null) {
    return route.outsideBasePath === true ? withTrailingSlash(named, target.trailingSlash) : servedPath(named, target);
  }
  return found?.get(route.path)?.paths[0] ?? null;
}

/** Why a route cannot be measured, or null when it can. */
export function skipReason(
  route: DiscoveredRoute,
  requestPath: string | null,
  prerender?: PrerenderManifest
): string | null {
  if (route.unaddressableReason !== undefined) {
    return route.unaddressableReason;
  }
  const builtAs = requestPath === null ? prerenderedErrorStatus(prerender, route.path) : null;
  if (builtAs !== null) {
    return (
      `the build prerendered a ${builtAs} page for every path it generated for this route, so ` +
      `the route does not render with its own params — fix that, or set params that do ` +
      `render in next-leak.config.json`
    );
  }
  if (requestPath === null) {
    return "needs sample params for dynamic segments (next-leak.config.json)";
  }
  if (mixesMarkers(requestPath)) {
    return (
      `mixes "{n}" and "{n%N}" across its params in next-leak.config.json — the load ` +
      `resolves one and sends the other as a literal, so every request would ask for a ` +
      `path with "{n}" in it. Pick one cardinality for the whole route.`
    );
  }
  return null;
}

/** Issue drafts and the self-contained HTML report, written next to run.json. */
async function writeEvidenceBundle(report: RunReport, workDir: string): Promise<void> {
  const { renderHtmlReport } = await import("./html-report.js");
  const { renderIssueMarkdown } = await import("./issue-report.js");

  for (const route of report.routes) {
    // Only a verdict the evidence plainly supports earns a draft: these are
    // written to be pasted into someone else's issue tracker.
    if (route.status === "measured" && warrantsIssueDraft(route)) {
      const file = path.join(workDir, `ISSUE-${routeSlug(route.route)}.md`);
      await writeFile(file, renderIssueMarkdown(route, report));
      report.bundle.issues.push({ route: route.route, file });
    }
  }
  await writeFile(report.bundle.htmlReport, renderHtmlReport(report));
}

/** Skip, measure or record the failure for one route — never throws. */
async function routeReportFor(
  context: MeasurementContext,
  route: DiscoveredRoute,
  index: number,
  total: number,
  queue?: DeferRepetition
): Promise<RouteReport> {
  const { routeConfig, progress } = context;
  const label = `${route.path} (${index + 1}/${total})`;
  const requestPath = servedRequestPath(route, routeConfig, context.target, context.found);
  const reason = skipReason(route, requestPath, context.target.prerender);
  if (reason !== null || requestPath === null) {
    progress(`skipping ${label}: ${reason ?? "needs sample params"}`);
    return { route: route.path, status: "skipped", reason: reason ?? "needs sample params" };
  }
  const prerendered =
    resolveRoutePath(route.path, routeConfig) === null
      ? prerenderedPathsFor(context.target.prerender, route.path).length
      : 0;
  if (prerendered > 0) {
    progress(
      `${route.path} has no sample params: requesting the ${prerendered} path(s) the build prerendered for it, in turn ` +
        `(params with "{n}" in ${ROUTE_CONFIG_FILE} reach the ones it did not)`
    );
  }
  const foundPaths = prerendered === 0 && resolveRoutePath(route.path, routeConfig) === null ? context.found?.get(route.path) : undefined;
  if (foundPaths !== undefined) {
    progress(
      `measuring ${label} as ${requestPath} (${foundPaths.note})` +
        (foundPaths.paths.length > 1 ? `, ${foundPaths.paths.length} paths in turn` : "")
    );
  }
  const plan = planRevalidation(
    context.target.prerender,
    route.path,
    routeConfig.headers,
    requestPath
  );
  if (plan.kind === "cannot-drive") {
    progress(`not measuring ${label}: ${plan.reason}`);
    return { route: route.path, status: "not-exercised", reason: plan.reason };
  }
  return measureRepeatedly(context, route, requestPath, index, label, queue);
}

type RunPlan = {
  routes: DiscoveredRoute[];
  routeConfig: RouteConfig;
  registry: Awaited<ReturnType<typeof extractModuleRegistry>>;
  nextVersion: string | null;
  parameters: RunParameters;
  /** Whether the preflight found no route that serves, and said why once. */
  stopped: boolean;
  /** Routes the preflight settled without a pass, by route path. */
  settled: Map<string, RouteReport>;
  /** The tier of each route a pass could start for: what a time budget cuts by. */
  tiers: Map<string, MeasureTier>;
  /** Paths the preflight found for routes nothing else named a path for. */
  found: Map<string, FoundPath>;
  /** Content hash of each route of a Turbopack build that has a trace. */
  contentHashes: Map<string, string>;
};

/** The fast bound of an estimate above which a run without a budget points at one. */
const FULL_RUN_HINT_SECONDS = 60 * 60;

/**
 * Under a budget, the share of it phase one leaves for the repetitions it
 * queued: a route's first pass is worth more than another look at a route
 * already measured. It stops the first passes of `static-member` routes only.
 * The first passes of tiers `history`, `per-request` and `static-representative`
 * run while their projected pass fits in the time left: measured 2026-12-10
 * (supabase www, 30 min budget), 9 min were kept for repetitions and 798 s went
 * to one route (`/go/[slug]`, 8 cycles, ended `inconclusive`) while the 41
 * static representatives got no pass at all.
 */
const REPETITION_RESERVE = 0.3;

const TIER_ORDER: readonly MeasureTier[] = ["history", "per-request", "static-representative", "static-member", "unchanged"];

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/**
 * One line on what a time budget will be spent on, by tier. Static pages are
 * counted as pages: one is measured first for each kind of route (page, route handler), then the rest.
 */
export function budgetLine(minutes: number, tiers: ReadonlyMap<string, MeasureTier>): string {
  const counts = new Map<MeasureTier, number>();
  for (const tier of tiers.values()) {
    counts.set(tier, (counts.get(tier) ?? 0) + 1);
  }
  const count = (tier: MeasureTier): number => counts.get(tier) ?? 0;
  const parts: string[] = [];
  if (count("history") > 0) {
    parts.push(`${plural(count("history"), "route", "routes")} flagged or new since the base run`);
  }
  if (count("per-request") > 0) {
    const n = count("per-request");
    parts.push(`${n} ${n === 1 ? "route runs" : "routes run"} code per request`);
  }
  if (count("static-representative") > 0) {
    const pages = count("static-representative") + count("static-member");
    const first = count("static-representative") === 1 ? "one measured first" : "one measured first for each kind of route";
    parts.push(`${plural(pages, "static page", "static pages")} (${first})`);
  }
  if (count("unchanged") > 0) {
    parts.push(`${plural(count("unchanged"), "route", "routes")} unchanged since the base run`);
  }
  return `budget ${minutes} min: ${parts.length === 0 ? "no route to measure" : parts.join(", ")}`;
}

/**
 * The routes a measurement would start a server for, with the path each is
 * requested at. The same decisions `routeReportFor` takes before a pass.
 */
function plannedRoutes(
  routes: DiscoveredRoute[],
  routeConfig: RouteConfig,
  target: ValidatedTarget
): Array<{ route: DiscoveredRoute; requestPath: string }> {
  const planned: Array<{ route: DiscoveredRoute; requestPath: string }> = [];
  for (const route of routes) {
    const requestPath = servedRequestPath(route, routeConfig, target);
    if (requestPath === null || skipReason(route, requestPath, target.prerender) !== null) {
      continue;
    }
    if (planRevalidation(target.prerender, route.path, routeConfig.headers, requestPath).kind === "cannot-drive") {
      continue;
    }
    planned.push({ route, requestPath });
  }
  return planned;
}

/**
 * One request per planned route from a single server, before any pass.
 * Measured 2026-12-09: lobe-chat without its env var answered 500 on 34 routes
 * after 325 s of passes, ai-chatbot redirected 19 routes to a guest login that
 * answers 500 after 357 s, supabase www paid a server start for each of a dozen
 * 405/400/500 routes. Returns the routes it settled, and whether none serves.
 */
async function preflightRoutes(
  options: RunOptions,
  target: ValidatedTarget,
  deps: RunnerDeps,
  routes: DiscoveredRoute[],
  routeConfig: RouteConfig,
  workDir: string,
  progress: ProgressFn
): Promise<{ settled: Map<string, RouteReport>; stopped: boolean; found: Map<string, FoundPath> }> {
  const settled = new Map<string, RouteReport>();
  const found = new Map<string, FoundPath>();
  const planned = plannedRoutes(routes, routeConfig, target);
  const discover = discoverableRoutes(routes, routeConfig, target, options);
  if ((planned.length < 2 && discover.length === 0) || options.signal?.aborted === true) {
    return { settled, stopped: false, found };
  }
  const dir = path.join(workDir, "preflight");
  await mkdir(dir, { recursive: true });
  const nodePath = options.nodeBinaries?.[0]?.path;
  const answers = await (deps.preflight ?? ((input) => runPreflight(input)))({
    routes: planned.map(({ route, requestPath }) => {
      const request = requestFor(route.path, routeConfig);
      const listed =
        resolveRoutePath(route.path, routeConfig) === null
          ? prerenderedPathsFor(target.prerender, route.path).map((path) => servedPath(path, target))
          : [];
      return {
        route: route.path,
        requestPath,
        headers: requestHeaders(routeConfig.headers, request),
        request,
        ...(listed.length > 1 && { paths: listed }),
      };
    }),
    ...(discover.length > 0 && {
      found,
      discover: {
        routes: discover.map((route) => ({
          route: route.path,
          headers: requestHeaders(routeConfig.headers, requestFor(route.path, routeConfig)),
          request: requestFor(route.path, routeConfig),
        })),
        routesManifest: target.routes,
        prerenderManifest: target.prerender,
        headers: routeConfig.headers,
        serve: (path: string) => servedPath(path, target),
      },
    }),
    appPort: await deps.freePort(),
    launch: {
      serverPath: target.standaloneServer,
      workDir: dir,
      bootstrapPath: options.bootstrapPath,
      ...(nodePath !== undefined && { nodePath }),
      ...(options.dev === true && {
        dev: { appDir: target.appDir, ...(options.devArgs !== undefined && { args: options.devArgs }) },
      }),
      ...(target.serverCwd !== undefined && { cwd: target.serverCwd }),
      ...(options.maxOldSpaceMb !== undefined && { maxOldSpaceMb: options.maxOldSpaceMb }),
      ...(options.readyTimeoutMs !== undefined && { readyTimeoutMs: options.readyTimeoutMs }),
    },
  });
  await rm(dir, { recursive: true, force: true });
  if (answers === null) {
    return { settled, stopped: false, found: new Map() };
  }
  progress(summarize(answers));
  if (discover.length > 0) {
    progress(`found a path for ${found.size} of ${discover.length} dynamic route(s) with no sample params`);
  }
  const verdicts = judgeAnswers(answers, target.routes?.basePath);
  const stopped = noRouteServes(answers, verdicts) && found.size === 0;
  for (const verdict of verdicts) {
    settled.set(verdict.route, { route: verdict.route, status: verdict.status, reason: verdict.reason });
  }
  if (stopped) {
    for (const line of describeGroups(groupByCause(verdicts), verdicts.length)) {
      progress(line);
    }
  }
  return { settled, stopped, found };
}

/**
 * Dynamic routes nothing names a path for: no config entry, no prerender entry
 * of their own, and not skipped for another reason. The preflight asks the
 * running app for one. Not with `--routes`: the run measures what was named.
 */
function discoverableRoutes(
  routes: DiscoveredRoute[],
  routeConfig: RouteConfig,
  target: ValidatedTarget,
  options: RunOptions
): DiscoveredRoute[] {
  if (options.routeFilter !== undefined && options.routeFilter.length > 0) {
    return [];
  }
  return routes.filter(
    (route) =>
      route.unaddressableReason === undefined &&
      dynamicSegmentsOf(route.path).length > 0 &&
      requestPathFor(route, routeConfig, target.prerender) === null &&
      skipReason(route, null, target.prerender) === "needs sample params for dynamic segments (next-leak.config.json)"
  );
}

/** Route discovery, config and the duration estimate, announced up front. */
async function planRun(
  options: RunOptions,
  target: ValidatedTarget,
  deps: RunnerDeps,
  progress: ProgressFn,
  workDir: string
): Promise<RunPlan> {
  // Both routers can leak, and an app may ship both. Pages entries come
  // second so an App Router route wins any path collision.
  const discovered = [...discoverRoutes(target.appPaths), ...discoverPagesRoutes(target.pages, target.routes?.i18n?.locales)];
  // First, so a page or a handler on the same path replaces the rewrite.
  const rewrites = discoverRewriteRoutes(target.routes, options.routeFilter);
  const byPath = new Map([...rewrites, ...discovered].map((route) => [route.path, route]));
  let routes = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  if (options.routeFilter !== undefined && options.routeFilter.length > 0) {
    routes = filterRoutes(routes, options.routeFilter, progress);
  }

  // A dev server has no production chunk set to read module ids from; its
  // owners come from the functions in each chain and the dev sourcemaps.
  const registry: Awaited<ReturnType<typeof deps.registry>> =
    options.dev === true
      ? new Map()
      : await deps.registry(path.join(target.appDir, ".next", "server"));
  const nextVersion = await deps.nextVersion(target.appDir);
  const routeConfig = await loadRouteConfig(target.appDir);
  progress(
    `module registry: ${registry.size} modules` +
      (nextVersion === null ? "" : ` · next ${nextVersion}`)
  );

  const loadRequests = options.loadRequests ?? RITUAL_DEFAULTS.loadRequests;
  const parameters: RunParameters = {
    warmupRequests: options.warmupRequests ?? RITUAL_DEFAULTS.warmupRequests,
    loadRequests,
    connections: options.connections ?? RITUAL_DEFAULTS.connections,
    cycles: options.cycles ?? RITUAL_DEFAULTS.cycles,
    idleMs: options.idleMs ?? RITUAL_DEFAULTS.idleMs,
    maxOldSpaceMb: options.maxOldSpaceMb ?? DEFAULT_MAX_OLD_SPACE_MB,
    minGrowthPerCycle: minGrowthFor(loadRequests),
  };
  // Only routes the runner will actually launch a process for: skipped ones
  // (dynamic without sample params, intercepting, static assets) were
  // inflating the one number whose whole job is to be believable.
  const { settled, stopped, found } = await preflightRoutes(options, target, deps, routes, routeConfig, workDir, progress);
  const measurable = routes.filter(
    (route) =>
      skipReason(route, servedRequestPath(route, routeConfig, target, found)) === null && !settled.has(route.path)
  ).length;
  const estimate = estimateRun(measurable, parameters);
  progress(
    `${routes.length} routes discovered` +
      (measurable === routes.length ? "" : ` · ${measurable} measurable`) +
      ` · estimated ${formatEstimate(estimate)}` +
      ` (one pass per route at ${ESTIMATED_RPS} req/s` +
      (options.resolveInconclusive === false
        ? ")"
        : `; a route measured again, confirmed and settled can take ${worstCasePasses(parameters.cycles)}× as long)`) +
      // Long default runs are where first-time users give up; point at the two
      // ways out. Suppressed once load parameters were tuned by hand (or by
      // --quick, which arrives here as explicit loadRequests/idleMs).
      (estimate.slowSeconds > 15 * 60 &&
      options.loadRequests === undefined &&
      options.idleMs === undefined
        ? " — use --quick for the fast validated preset, or narrow with --routes"
        : "")
  );
  // Measured 2026-12-09: an unbudgeted run of a large docs app is hours long;
  // say once, up front, that a limit exists and what it spends itself on.
  if (options.budgetMs === undefined && estimate.fastSeconds > FULL_RUN_HINT_SECONDS) {
    progress(
      `even at its fastest this run takes ${formatDuration(estimate.fastSeconds)}: --ci or --budget <minutes> ` +
        `measures the routes likeliest to leak first within a limit`
    );
  }
  // Routes that cost no pass (skipped, settled by the preflight) go first,
  // alphabetically, so a cut never lands among them and each keeps the report
  // it has today. The routes a pass will start for follow in order of value:
  // measured 2026-12-09, mui/material-ui docs (522 routes) did 21 in ~25 min
  // and supabase www (104 measurable) 6 in ~26 min, in alphabetical order.
  const runs = (route: DiscoveredRoute): boolean =>
    skipReason(route, servedRequestPath(route, routeConfig, target, found)) === null && !settled.has(route.path);
  const contentHashes = options.dev === true ? new Map<string, string>() : await hashesOf(routes, target, nextVersion);
  const ordered = orderForMeasuring(routes.filter(runs), {
    contentHashes,
    baseContentHashes: options.baseContentHashes,
    modeOf: (route) => renderModeOf(route, target),
    configured: [...Object.keys(routeConfig.routes ?? {}), ...Object.keys(routeConfig.requests ?? {})],
    history: options.history,
  });
  const tiers = new Map(ordered.map((route) => [route.path, route.tier]));
  // `--routes` names the routes asked for, in the order they were found.
  const sequence =
    options.routeFilter !== undefined && options.routeFilter.length > 0
      ? routes
      : [...routes.filter((route) => !runs(route)), ...ordered.map(({ tier: _tier, ...route }) => route)];
  if (options.budgetMs !== undefined && tiers.size > 0) {
    progress(budgetLine(options.budgetMs / 60_000, tiers));
  }
  return { routes: sequence, routeConfig, registry, nextVersion, parameters, settled, stopped, tiers, found, contentHashes };
}

/**
 * What the routes still to measure should take, at the pace of the ones done.
 *
 * The up-front estimate assumes a throughput; a measured route has its own.
 * When the app served well under that, the note says so, because that is the
 * reason the run is slower than announced.
 */
export function remainingNote(
  routesLeft: number,
  meanRouteSeconds: number,
  last: RouteReport | undefined
): string {
  return (
    `${routesLeft} route${routesLeft === 1 ? "" : "s"} left · ≈ ` +
    `${formatDuration(Math.round(routesLeft * meanRouteSeconds))} at the pace so far` +
    slowServingNote(last)
  );
}

function slowServingNote(last: RouteReport | undefined): string {
  if (last?.status !== "measured") {
    return "";
  }
  const rate = observedThroughput(last.timings, last.requestsPerCycle);
  return rate !== null && rate < ESTIMATED_RPS / 2
    ? ` — ${last.route} served ${rate.toFixed(1)} req/s, not the ${ESTIMATED_RPS} the estimate assumed`
    : "";
}

/**
 * A dev app in the shape the run reads: the Next CLI stands where the
 * standalone server would, and nothing is prerendered.
 */
async function devTarget(appDir: string): Promise<ValidatedTarget> {
  const dev = await validateDevTarget(appDir);
  return {
    appDir: dev.appDir,
    standaloneServer: dev.nextBin,
    appPaths: dev.appPaths,
    pages: dev.pages,
    routes:
      dev.basePath === undefined ? undefined : { version: 3, basePath: dev.basePath, staticRoutes: [], dynamicRoutes: [] },
    prerender: undefined,
    ...(dev.trailingSlash === true && { trailingSlash: true as const }),
  };
}

/**
 * Full measurement run: validate the target, discover routes, run the ritual
 * per route in a fresh process, diff snapshots for non-stable verdicts, and
 * persist `run.json` plus raw snapshots under the work directory.
 */
export async function runMeasurement(
  options: RunOptions,
  deps: RunnerDeps = defaultDeps
): Promise<RunReport> {
  const progress = options.onProgress ?? (() => {});
  const target = options.dev === true ? await devTarget(options.appDir) : await validateTarget(options.appDir, options.server);
  if (options.server !== undefined) {
    progress(`custom server: ${options.server}, started in ${target.appDir}`);
  }
  const startedAt = new Date();
  const workDir = path.join(
    options.outputDir ?? path.join(target.appDir, ".next-leak"),
    startedAt.toISOString().replace(/[:.]/g, "-")
  );
  await mkdir(workDir, { recursive: true });
  const { routes, routeConfig, registry, nextVersion, parameters, settled, stopped, tiers, found, contentHashes } = await planRun(
    options,
    target,
    deps,
    progress,
    workDir
  );

  const memoryLimit = (deps.memoryLimit ?? (() => memoryLimitBytes()))();
  const limitWarning = memoryLimitWarning({
    limitBytes: memoryLimit,
    maxOldSpaceMb: parameters.maxOldSpaceMb,
    dev: options.dev === true,
  });
  if (limitWarning !== null) {
    progress(`warning: ${limitWarning}`);
  }

  const reports: RouteReport[] = [];
  /** Routes whose first pass was put after the others, and where each starts when it runs. */
  const deferred: Array<{ route: DiscoveredRoute; index: number; cause: PassDeferred }> = [];
  const startConnections = new Map<string, number>();
  const startHeapMb = new Map<string, number>();
  const context: MeasurementContext = {
    deps, options, target, workDir, routeConfig, registry, nextVersion, progress, found, startConnections, startHeapMb,
    confirmBudget: { remainingMs: options.confirmBudgetMs ?? DEFAULT_CONFIRM_BUDGET_MS },
    checkpoint: async (inProgress) => {
      const partial: RouteReport =
        inProgress.status === "measured" ? { ...inProgress, incomplete: true } : inProgress;
      try {
        // A repetition queued under a time budget replaces the first-pass
        // report the route already has; it is never listed twice.
        const prior = reports.find((report) => report.route === inProgress.route);
        const shown: RouteReport =
          partial.status === "measured" && prior !== undefined && isPendingRepetition(prior) && partial.unconfirmed === undefined
            ? { ...partial, unconfirmed: (prior as { unconfirmed: string }).unconfirmed }
            : partial;
        await persist({
          ...buildReport(),
          routes: byRoute([...reports.filter((report) => report.route !== inProgress.route), shown], contentHashes),
        });
      } catch (cause) {
        // A checkpoint is insurance; failing to write one is not a reason to stop.
        progress(`could not save progress to run.json: ${cause instanceof Error ? cause.message : String(cause)}`);
      }
    },
  };

  /**
   * Persisted after every route, and before every further pass of a route
   * through `checkpoint`, not just at the end: a long run must not lose hours
   * of measurements to a sudden death (OOM, a dependency calling process.exit,
   * kill -9). One route of the vercel/next.js#97938 slug reproduction ran four
   * passes over two hours and was killed in the last; nothing had been saved.
   * The final write adds the bundle paths.
   */
  const proxy = await findProxy(deps, target.appDir, options.dev === true, progress);
  const buildReport = (): RunReport => ({
    schemaVersion: RUN_SCHEMA_VERSION,
    appDir: target.appDir,
    startedAt: startedAt.toISOString(),
    workDir,
    ...(options.dev === true && { server: "dev" as const }),
    ...(options.server !== undefined && {
      customServer: path.relative(path.resolve(target.appDir), path.resolve(options.server)).split(path.sep).join("/"),
    }),
    ...(target.prerender !== undefined && { prerender: target.prerender }),
    ...(proxy !== null && { proxy }),
    harness:
      options.harnessVerifiedAt === undefined
        ? { verified: false }
        : {
            verified: true,
            growthPer1000Requests: options.harnessVerifiedAt,
            ...options.harnessNoise,
          },
    environment: captureEnvironment(
      nextVersion,
      (options.nodeBinaries ?? []).map((binary) => binary.version),
      memoryLimit
    ),
    parameters,
    // The order routes were measured in is the run's own; the report keeps the
    // order it always had.
    routes: byRoute(reports, contentHashes),
    knownCausesInRange: knownCausesInRange(
      nextVersion,
      options.dev === true ? "dev" : "server",
      new Set(reports.flatMap((route) => (route.status === "measured" ? route.signatures.map(({ id }) => id) : [])))
    ),
    bundle: { htmlReport: path.join(workDir, "report.html"), issues: [] },
  });
  // Written aside and renamed into place: a kill mid-write must leave the
  // previous run.json, not half of the next one.
  const persist = async (report: RunReport): Promise<void> => {
    const target = path.join(workDir, "run.json");
    const pending = `${target}.tmp`;
    await writeFile(pending, `${JSON.stringify(report, null, 2)}\n`);
    await rename(pending, target);
  };

  const clock = deps.now ?? Date.now;
  // Paced on the routes that ran, priced on the routes that will: a skipped
  // route costs nothing, and counting it either way skews the estimate.
  const willRun = routes.map(
    (route) =>
      skipReason(route, servedRequestPath(route, routeConfig, target, found)) === null && !settled.has(route.path)
  );
  let measuredSeconds = 0;
  let measuredCount = 0;
  /**
   * Under a budget: the repetitions phase one left for phase two. Without one
   * this stays empty and every route takes the path it always has.
   */
  const queue: PendingRepetition[] = [];
  const queueRepetition: DeferRepetition | undefined = options.budgetMs === undefined ? undefined : (pending) => queue.push(pending);
  /** Set once the loop stopped for the budget: every route left is not selected. */
  let cut = false;
  let cutReason = "";
  /** Index of the route whose first pass is running: the routes after it are the ones waiting. */
  let currentIndex = -1;
  const budgetMs = options.budgetMs;
  // Counted from here, after the preflight: its single server start is not a route.
  const endsAtMs = budgetMs === undefined ? undefined : clock() + budgetMs;
  if (budgetMs !== undefined && endsAtMs !== undefined) {
    context.timeBudget = { endsAtMs, minutes: budgetMs / 60_000 };
    context.deferSlowPasses = {
      othersWaiting: () => !cut && willRun.slice(currentIndex + 1).some(Boolean),
      // Nothing measured, nothing put after the others, nothing waiting.
      onlyRoute: () => measuredCount === 0 && deferred.length === 0 && !willRun.slice(currentIndex + 1).some(Boolean),
    };
  }
  /** What one more route is expected to take: the pace so far, else the up-front estimate. */
  const projectedRouteSeconds = (): number =>
    measuredCount > 0 ? measuredSeconds / measuredCount : estimateRun(1, parameters).slowSeconds;
  /**
   * Whether the first pass of the next route fits in what is left. The first
   * route is always measured: a run that measured nothing answers nothing.
   */
  const fitsBudget = (): boolean =>
    endsAtMs === undefined || measuredCount === 0 || projectedRouteSeconds() * 1000 <= endsAtMs - clock();
  /** Whether what is left is the share kept for queued repetitions, and some are queued. */
  const reserveReached = (route: DiscoveredRoute): boolean =>
    tiers.get(route.path) === "static-member" &&
    endsAtMs !== undefined &&
    budgetMs !== undefined &&
    queue.length > 0 &&
    endsAtMs - clock() < REPETITION_RESERVE * budgetMs;
  let diskFull: string | null = null;
  /** Why a route is not measured at all: the run was interrupted, or the disk has no room left. */
  const blocked = (index: number): string | null => {
    if (options.signal?.aborted === true) {
      return "interrupted";
    }
    // A route that is skipped anyway keeps its own reason.
    if (willRun[index] !== true) {
      return null;
    }
    if (diskFull === null) {
      diskFull = (deps.diskShortfall ?? diskShortfall)(workDir, lastHeapBytes(reports));
      if (diskFull !== null) {
        progress(`stopping: ${diskFull}`);
      }
    }
    return diskFull;
  };
  /** Measures one route, frees what its verdict will not use and saves the run so far. */
  const step = async (route: (typeof routes)[number], index: number): Promise<void> => {
    const reason = blocked(index);
    if (reason !== null) {
      reports.push({ route: route.path, status: "skipped", reason });
      return;
    }
    const answered = settled.get(route.path);
    if (answered !== undefined) {
      // Settled by the preflight: one line per route unless a single cause was already said for all.
      if (!stopped) {
        const why = answered.status === "failed" || answered.status === "skipped" ? answered.reason : "";
        progress(`${answered.status === "failed" ? "failed" : "skipping"} ${route.path} (${index + 1}/${routes.length}): ${why}`);
      }
      reports.push(answered);
      await persist(buildReport());
      return;
    }
    if (willRun[index] === true && (cut || (budgetMs !== undefined && (!fitsBudget() || reserveReached(route))))) {
      const tier = tiers.get(route.path);
      if (!cut) {
        cut = true;
        const left = willRun.slice(index).filter(Boolean).length;
        const leftMs = endsAtMs! - clock();
        const total = budgetMs! / 60_000;
        // Measured 2026-12-09 (chakra-ui www, nodejs.org): "ended" was printed
        // 22-23 min into a 30 min budget, when the next route did not fit in
        // what was left. Say which of the two it is.
        const leftText = spanOf(leftMs / 1000);
        let stop: string;
        if (leftMs <= 0) {
          stop = `the ${total} min time budget ended`;
          cutReason = `the run's time budget (${total} min) ended first`;
        } else if (fitsBudget()) {
          stop = `${leftText} of the ${total} min budget are left, kept for the repetitions already queued`;
          cutReason = `only ${leftText} of the ${total} min budget were left, kept for the repetitions already queued`;
        } else {
          const needs = spanOf(projectedRouteSeconds());
          stop = `${leftText} of the ${total} min budget are left and the next route needs about ${needs}`;
          cutReason = `the next route needed about ${needs} and only ${leftText} of the ${total} min budget were left`;
        }
        progress(`${stop}: ${plural(left, "route", "routes")} not selected — --all measures every route`);
      }
      reports.push({
        route: route.path,
        status: "not-selected",
        reason: reasonFor(tier, cutReason),
        ...(tier !== undefined && { tier }),
      });
      await persist(buildReport());
      return;
    }
    const routeStartedMs = clock();
    currentIndex = index;
    let report: RouteReport;
    try {
      report = await routeReportFor(context, route, index, routes.length, queueRepetition);
    } catch (cause) {
      if (!(cause instanceof PassDeferred)) {
        throw cause;
      }
      const tier = tiers.get(route.path);
      if (!willRun.slice(index + 1).some(Boolean)) {
        // The last route waiting: nothing to go after, and its pass would end
        // after the budget.
        const reason = deferredReason(cause, budgetMs! / 60_000, Math.max(0, endsAtMs! - clock()) / 1000);
        progress(`not measuring ${route.path} (${index + 1}/${routes.length}): ${reason}`);
        reports.push({ route: route.path, status: "not-selected", reason: reasonFor(tier, reason), ...(tier !== undefined && { tier }) });
        await persist(buildReport());
        return;
      }
      // Put after the other routes: the pass is not run now. The report stands
      // in until it runs, and is what the route keeps if the run ends first.
      deferred.push({ route, index, cause });
      if (cause.connections !== undefined) {
        startConnections.set(route.path, cause.connections);
      }
      if (cause.heapMb !== undefined) {
        startHeapMb.set(route.path, cause.heapMb);
      }
      progress(
        `deferring ${route.path} (${index + 1}/${routes.length}): it answers ${cause.requestsPerSecond.toFixed(1)} req/s, ` +
          `so its pass would take about ${Math.round(cause.projectedSeconds / 60)} min of the ${budgetMs! / 60_000} min budget — ` +
          `measuring it after the other routes`
      );
      reports.push({
        route: route.path,
        status: "not-selected",
        reason: reasonFor(tier, deferredReason(cause, budgetMs! / 60_000, null)),
        ...(tier !== undefined && { tier }),
      });
      await persist(buildReport());
      return;
    }
    reports.push(report);
    // Only a route a pass was started for sets the pace: one the preflight or
    // the plan turned away in ~0 s would lower every projection.
    if (willRun[index] === true && report.status !== "skipped" && report.status !== "not-exercised") {
      measuredSeconds += (clock() - routeStartedMs) / 1000;
      measuredCount += 1;
      let left = willRun.slice(index + 1).filter(Boolean).length;
      if (endsAtMs !== undefined) {
        // Under a budget only the routes that fit in what is left are coming.
        left = Math.min(left, Math.max(0, Math.floor((endsAtMs - clock()) / 1000 / (measuredSeconds / measuredCount))));
      }
      if (left > 0) {
        progress(remainingNote(left, measuredSeconds / measuredCount, report));
      }
    }
    // A route with a repetition queued keeps its snapshots until phase two has
    // spoken: its verdict, and so what is kept, may change.
    if (!isPendingRepetition(report)) {
      await dropUnusedSnapshots(reports, index, workDir, options, progress);
    }
    await persist(buildReport());
  };
  // One route at a time: each gets its own server, and the next one's
  // baseline must not share a machine with this one's load.
  await routes.reduce<Promise<void>>(
    (previous, route, index) => previous.then(() => step(route, index)),
    Promise.resolve()
  );

  // The routes put after the others, shortest projection first, each only if
  // it fits in what is left: a first pass matters more than a second, so the
  // share kept for repetitions does not apply.
  // A deferred route is asked again after its warm-up: if its pass is projected
  // over what is left, it is not run.
  if (context.deferSlowPasses !== undefined) {
    context.deferSlowPasses = { othersWaiting: () => false, onlyRoute: () => false };
  }
  const byProjection = [...deferred].sort(
    (a, b) => a.cause.projectedSeconds - b.cause.projectedSeconds || a.index - b.index
  );
  for (const { route, index, cause } of byProjection) {
    const at = reports.findIndex((existing) => existing.route === route.path);
    const tier = tiers.get(route.path);
    const stopped = blocked(index);
    const leftMs = endsAtMs! - clock();
    if (stopped !== null) {
      reports[at] = { route: route.path, status: "skipped", reason: stopped };
    } else if (cause.projectedSeconds * 1000 > leftMs) {
      const reason = deferredReason(cause, budgetMs! / 60_000, Math.max(0, leftMs) / 1000);
      progress(`not measuring ${route.path} (${index + 1}/${routes.length}): ${reason}`);
      reports[at] = { route: route.path, status: "not-selected", reason: reasonFor(tier, reason), ...(tier !== undefined && { tier }) };
    } else {
      progress(`measuring the deferred ${route.path} (${index + 1}/${routes.length}): ${spanOf(leftMs / 1000)} of the budget are left`);
      try {
        reports[at] = await routeReportFor(context, route, index, routes.length, queueRepetition);
      } catch (late) {
        if (!(late instanceof PassDeferred)) {
          throw late;
        }
        const reason = deferredReason(late, budgetMs! / 60_000, Math.max(0, endsAtMs! - clock()) / 1000);
        progress(`not measuring ${route.path} (${index + 1}/${routes.length}): ${reason}`);
        reports[at] = { route: route.path, status: "not-selected", reason: reasonFor(tier, reason), ...(tier !== undefined && { tier }) };
      }
      if (!isPendingRepetition(reports[at]!)) {
        await dropUnusedSnapshots(reports, index, workDir, options, progress);
      }
    }
    await persist(buildReport());
  }

  // Phase two: the repetitions phase one queued, most serious first, with the
  // time left. Each runs the steps a run without a budget takes after its
  // first pass, every one checked against that time.
  const ranked = queue
    .map((pending, order) => ({ pending, order }))
    .sort(
      (a, b) =>
        repetitionRank(a.pending, parameters.minGrowthPerCycle) - repetitionRank(b.pending, parameters.minGrowthPerCycle) ||
        a.order - b.order
    )
    .map(({ pending }) => pending);
  for (const [position, pending] of ranked.entries()) {
    if (options.signal?.aborted === true) {
      break;
    }
    const repeated = await repeatQueued(context, pending, { n: position + 1, total: ranked.length });
    const at = reports.findIndex((existing) => existing.route === pending.route.path);
    if (at >= 0) {
      reports[at] = repeated;
    }
    await persist(buildReport());
  }
  for (const pending of queue) {
    const at = reports.findIndex((existing) => existing.route === pending.route.path);
    if (at >= 0 && !isPendingRepetition(reports[at]!)) {
      await dropUnusedSnapshots(reports, pending.index, workDir, options, progress);
    }
  }
  if (queue.length > 0) {
    await persist(buildReport());
  }

  const report = buildReport();
  if (stopped) {
    stoppedByPreflight.add(report);
  }
  await writeEvidenceBundle(report, workDir);
  await persist(report);
  if (options.keepRuns !== undefined) {
    const removed = await pruneRuns(path.dirname(workDir), options.keepRuns);
    if (removed.length > 0) {
      progress(`removed ${removed.length} older run(s) beyond --keep-runs ${options.keepRuns}`);
    }
  }
  return report;
}

/** A span as a person reads it in a budget line: "40s", "22 min". */
function spanOf(seconds: number): string {
  return seconds < 90 ? `${Math.round(seconds)}s` : `${Math.round(seconds / 60)} min`;
}

/**
 * Why a route whose first pass was put after the others has no measurement:
 * what its pass was projected to take, and what was left when its turn came
 * (null while it still waits).
 */
function deferredReason(cause: PassDeferred, budgetMinutes: number, leftSeconds: number | null): string {
  const larger =
    cause.heapMb === undefined
      ? ""
      : ` (it ran out of heap at ${RITUAL_DEFAULTS.maxOldSpaceMb} MB, so the pass needs a ${cause.heapMb} MB heap)`;
  const needs = `its first pass would take about ${spanOf(cause.projectedSeconds)} at ${cause.requestsPerSecond.toFixed(1)} req/s${larger}`;
  return leftSeconds === null
    ? `${needs}, over a fifth of the ${budgetMinutes} min budget: measured after the other routes if it fits`
    : `${needs} and ${spanOf(leftSeconds)} of the ${budgetMinutes} min budget were left after the other routes — ` +
        `--requests lowers it, --all measures every route without a budget`;
}

/** Reports in route order, as every run has reported them, each with its content hash if it has one. */
function byRoute(reports: readonly RouteReport[], hashes: ReadonlyMap<string, string>): RouteReport[] {
  return [...reports]
    .sort((a, b) => a.route.localeCompare(b.route))
    .map((report) => {
      const contentHash = hashes.get(report.route);
      return contentHash === undefined ? report : { ...report, contentHash };
    });
}

/** A hash that cannot be computed is no hash: it never fails the run. */
async function hashesOf(
  routes: readonly DiscoveredRoute[],
  target: ValidatedTarget,
  nextVersion: string | null
): Promise<Map<string, string>> {
  try {
    return await hashRoutes(routes, {
      appDir: target.appDir,
      standaloneDir: path.dirname(target.standaloneServer),
      appPaths: target.appPaths,
      pages: target.pages,
      locales: target.routes?.i18n?.locales ?? [],
      nextVersion,
    });
  } catch {
    return new Map();
  }
}

/** Why a route whose code is the base run's was not selected: that, and the reason the run gives. */
function unchangedReason(reason: string): string {
  const ending = reason.includes("--all measures every route") ? "" : " — --all measures every route";
  return `its code is the same as in the base run, which read stable, and ${reason}${ending}`;
}

/** The reason a route is reported not-selected, by the tier it was in. */
function reasonFor(tier: MeasureTier | undefined, reason: string): string {
  return tier === "unchanged" ? unchangedReason(reason) : reason;
}

/** The heap of the last route measured: what the next snapshot will weigh. */
function lastHeapBytes(reports: RouteReport[]): number {
  for (let index = reports.length - 1; index >= 0; index -= 1) {
    const report = reports[index];
    if (report?.status === "measured") {
      return report.samples.at(-1) ?? 0;
    }
  }
  return 0;
}

/**
 * Deletes the snapshots of a route whose outcome never uses them, as soon as
 * the route is done rather than at the end of the run: cal.com's server holds
 * about 250 MB, so each snapshot is that size, and five measured routes plus
 * two that failed filled 4 GB of disk before the run reached the 90th of 162.
 * A failed route has nothing to diff, so its snapshots go as well.
 */
async function dropUnusedSnapshots(
  reports: RouteReport[],
  index: number,
  workDir: string,
  options: RunOptions,
  progress: ProgressFn
): Promise<void> {
  const route = reports[index];
  if (route === undefined || (route.status !== "measured" && route.status !== "failed")) {
    return;
  }
  const verdict = route.status === "measured" ? effectiveVerdict(route) : "failed";
  if (verdict !== "failed" && keepsSnapshots(verdict, options)) {
    return;
  }
  if (verdict === "failed" && options.keepSnapshots === true) {
    return;
  }
  const routeDir = `${String(index + 1).padStart(2, "0")}-${routeSlug(route.route)}`;
  const bytes = await removeRouteSnapshots(workDir, routeDir);
  if (bytes > 0) {
    if (route.status === "measured") {
      reports[index] = { ...route, snapshotsRemoved: true };
    }
    progress(
      `removed ${(bytes / (1024 * 1024)).toFixed(1)} MB of snapshots for ${route.route} ` +
        `(${verdict}: never diffed; --keep-snapshots keeps them)`
    );
  }
}
