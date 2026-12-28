import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { requestGc } from "./control-client.js";
import type { HeapSample } from "./control-server.js";
import { validateDevTarget } from "./dev-target.js";
import { launchInstrumented } from "./launcher.js";
import { discoverPagesRoutes, discoverRoutes, type DiscoveredRoute, type RouteKind } from "./manifests.js";
import {
  loadRouteConfig,
  probeInit,
  probeRequestPath,
  requestFor,
  requestHeaders,
  resolveRoutePath,
  type RouteRequest,
} from "./route-config.js";
import { servedPath } from "./route-guidance.js";
import { filterRoutes, freePort, skipReason } from "./runner.js";
import { readNextVersion } from "./signatures.js";
import { terminalSafe } from "./terminal-text.js";

/**
 * `next-leak dev --compile`: what `next dev` holds for each route it compiles.
 *
 * The per-route ritual starts a fresh `next dev` for every route, so it never
 * sees memory that grows with the number of routes one dev server has
 * compiled — vercel/next.js#98707, where a route handler compiled after N
 * pages costs about 16 MB × N. Here one server stays up and the routes are
 * requested one at a time, each for the first time, with a collection and a
 * reading after each.
 *
 * RSS is the axis: Turbopack runs inside the process that renders, and what
 * it holds is native memory the JS heap never shows.
 */

const MB = 1024 * 1024;

/** A path no app serves: readiness without compiling a route of the app. */
export const READY_PATH = "/__next-leak-ready";

/** Requests after the first, so the reading is not taken mid-compilation. */
const SETTLE_REQUESTS = 2;

const REQUEST_TIMEOUT_MS = 120_000;

export type CompileStep = {
  route: string;
  kind: RouteKind;
  requestPath: string;
  /** HTTP status of the first request, the one that compiled the route. */
  status: number;
  /** How long that first request took. */
  compileMs: number;
  /** After a forced collection, with this route and all before it compiled. */
  sample: HeapSample;
};

export type DevCompileResult = {
  appDir: string;
  nextVersion: string | null;
  workDir: string;
  baseline: HeapSample;
  steps: CompileStep[];
  skipped: Array<{ route: string; reason: string }>;
  /** After requesting every compiled route once more: nothing new to compile. */
  rerequest: HeapSample | null;
  /** Why the run stopped early, when it did. */
  stopped: string | null;
};

export type DevCompileOptions = {
  appDir: string;
  bootstrapPath: string;
  routeFilter?: string[];
  maxOldSpaceMb?: number;
  readyTimeoutMs?: number;
  outputDir?: string;
  nodePath?: string;
  /** Extra arguments for `next dev`, e.g. `--webpack`. */
  devArgs?: string[];
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
};

export type DevCompileDeps = {
  target: typeof validateDevTarget;
  launch: typeof launchInstrumented;
  gc: typeof requestGc;
  freePort: () => Promise<number>;
  nextVersion: typeof readNextVersion;
  /** Requests a URL, drains the body, returns the status. */
  request: (
    url: string,
    headers: Record<string, string> | undefined,
    request?: RouteRequest
  ) => Promise<number>;
};

export const defaultDeps: DevCompileDeps = {
  target: validateDevTarget,
  launch: launchInstrumented,
  gc: requestGc,
  freePort,
  nextVersion: readNextVersion,
  request: async (url, headers, request) => {
    const response = await fetch(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      // Compiling happens whatever the method, but the settle requests after
      // it should run the handler the app is actually sent.
      ...probeInit(request),
      ...(headers !== undefined && { headers }),
    });
    await response.arrayBuffer();
    return response.status;
  },
};

/**
 * Pages and route handlers in turn, each group by path. Taking all the pages
 * first hides the thing to find: on vercel/next.js#98707 a handler costs about
 * 16 MB for every page compiled before it, so after ten pages every handler
 * costs the same 160 MB and the run looks proportional. In turn, the k-th
 * handler has k pages before it and the cost climbs where it can be seen.
 */
export function compileOrder(routes: readonly DiscoveredRoute[]): DiscoveredRoute[] {
  const byPath = (kind: RouteKind): DiscoveredRoute[] =>
    routes.filter((route) => route.kind === kind).sort((a, b) => a.path.localeCompare(b.path));
  const pages = byPath("page");
  const handlers = byPath("route-handler");
  const ordered: DiscoveredRoute[] = [];
  for (let index = 0; index < Math.max(pages.length, handlers.length); index += 1) {
    const page = pages[index];
    const handler = handlers[index];
    if (page !== undefined) ordered.push(page);
    if (handler !== undefined) ordered.push(handler);
  }
  return ordered;
}

type Plan = {
  routes: Array<{
    route: DiscoveredRoute;
    requestPath: string;
    /** Set when the config names a method or body for the route. */
    request?: RouteRequest;
  }>;
  skipped: DevCompileResult["skipped"];
  headers: Record<string, string> | undefined;
};

/**
 * Requests a route once the way the config says it is requested: its method
 * and body, and the content type that body needs on top of the run's headers.
 */
export function requestRoute(
  deps: Pick<DevCompileDeps, "request">,
  url: string,
  headers: Record<string, string> | undefined,
  request: RouteRequest | undefined
): Promise<number> {
  // Two arguments for a plain GET, as before the config could say otherwise.
  return request === undefined
    ? deps.request(url, headers)
    : deps.request(url, requestHeaders(headers, request), request);
}

export async function plan(
  options: Pick<DevCompileOptions, "appDir" | "routeFilter">,
  deps: Pick<DevCompileDeps, "target">,
  progress: (message: string) => void
) {
  const target = await deps.target(options.appDir);
  const config = await loadRouteConfig(target.appDir);
  const byPath = new Map(
    [...discoverRoutes(target.appPaths), ...discoverPagesRoutes(target.pages)].map((route) => [route.path, route])
  );
  let discovered = [...byPath.values()];
  if (options.routeFilter !== undefined && options.routeFilter.length > 0) {
    discovered = filterRoutes(discovered, options.routeFilter, progress);
  }
  const served = { routes: { basePath: target.basePath ?? "" }, trailingSlash: target.trailingSlash };
  const result: Plan = { routes: [], skipped: [], headers: config.headers };
  for (const route of compileOrder(discovered)) {
    const resolved = resolveRoutePath(route.path, config);
    const reason = skipReason(route, resolved);
    if (reason !== null || resolved === null) {
      result.skipped.push({ route: route.path, reason: reason ?? "needs sample params" });
    } else {
      const request = requestFor(route.path, config);
      result.routes.push({
        route,
        requestPath: servedPath(probeRequestPath(resolved), served),
        ...(request !== undefined && { request }),
      });
    }
  }
  return { target, ...result };
}

export const versionSuffix = (version: string | null): string => (version === null ? "" : ` · next ${version}`);

/** One instrumented `next dev` for the app, on a free port. */
export async function launchDev(
  target: { appDir: string; nextBin: string },
  options: Pick<DevCompileOptions, "bootstrapPath" | "maxOldSpaceMb" | "readyTimeoutMs" | "nodePath" | "devArgs">,
  deps: Pick<DevCompileDeps, "launch" | "freePort">,
  workDir: string
) {
  return deps.launch({
    serverPath: target.nextBin,
    dev: { appDir: target.appDir, ...(options.devArgs !== undefined && { args: options.devArgs }) },
    workDir,
    appPort: await deps.freePort(),
    bootstrapPath: options.bootstrapPath,
    readyPath: READY_PATH,
    ...(options.maxOldSpaceMb !== undefined && { maxOldSpaceMb: options.maxOldSpaceMb }),
    ...(options.readyTimeoutMs !== undefined && { readyTimeoutMs: options.readyTimeoutMs }),
    ...(options.nodePath !== undefined && { nodePath: options.nodePath }),
  });
}

export async function runDevCompile(
  options: DevCompileOptions,
  deps: DevCompileDeps = defaultDeps
): Promise<DevCompileResult> {
  const progress = options.onProgress ?? (() => {});
  const { target, routes, skipped, headers } = await plan(options, deps, progress);
  const workDir = path.join(
    options.outputDir ?? path.join(target.appDir, ".next-leak"),
    `compile-${new Date().toISOString().replace(/[:.]/g, "-")}`
  );
  await mkdir(workDir, { recursive: true });
  const nextVersion = await deps.nextVersion(target.appDir);
  progress(`${routes.length} routes to compile in one next dev${versionSuffix(nextVersion)}`);

  const app = await launchDev(target, options, deps, workDir);
  const control = { port: app.controlPort, token: app.controlToken };
  const urlOf = (requestPath: string): string => `http://127.0.0.1:${app.appPort}${requestPath}`;
  // Without this first reading there is nothing to report, but there is a
  // `next dev` running, and nobody else to stop it.
  const baseline = await deps.gc(control).catch(async (cause: unknown) => {
    const death = await app.explainExit().catch(() => null);
    await app.close();
    throw death === null ? cause : new Error(death.reason, { cause });
  });
  const result: DevCompileResult = {
    appDir: target.appDir,
    nextVersion,
    workDir,
    baseline,
    steps: [],
    skipped,
    rerequest: null,
    stopped: null,
  };
  try {
    // One at a time on purpose: the reading after each route is the point.
    for (const [index, { route, requestPath, request }] of routes.entries()) {
      if (options.signal?.aborted === true) {
        result.stopped = "interrupted";
        break;
      }
      const started = Date.now();
      const status = await requestRoute(deps, urlOf(requestPath), headers, request);
      const compileMs = Date.now() - started;
      for (let extra = 0; extra < SETTLE_REQUESTS; extra += 1) {
        await requestRoute(deps, urlOf(requestPath), headers, request);
      }
      const sample = await deps.gc(control);
      result.steps.push({ route: route.path, kind: route.kind, requestPath, status, compileMs, sample });
      const previous = result.steps.at(-2)?.sample ?? result.baseline;
      progress(
        `[${index + 1}/${routes.length}] ${route.path}: rss ${mb(sample.rss)} (${signed(sample.rss - previous.rss)}), ` +
          `compiled in ${compileMs} ms`
      );
    }
    if (result.stopped === null && result.steps.length > 0) {
      // Every route that got this far has a step, in the order of `routes`.
      for (const { requestPath, request } of routes.slice(0, result.steps.length)) {
        await requestRoute(deps, urlOf(requestPath), headers, request);
      }
      result.rerequest = await deps.gc(control);
    }
  } catch (cause) {
    const death = await app.explainExit();
    result.stopped = death?.reason ?? (cause instanceof Error ? cause.message : String(cause));
  } finally {
    await app.close();
  }
  await writeFile(path.join(workDir, "compile.json"), `${JSON.stringify(result, null, 2)}\n`);
  return result;
}

const mb = (bytes: number): string => `${(bytes / MB).toFixed(1)} MB`;
const signed = (bytes: number): string => `${bytes >= 0 ? "+" : "−"}${mb(Math.abs(bytes))}`;
const mean = (values: readonly number[]): number =>
  values.length === 0 ? 0 : values.reduce((total, value) => total + value, 0) / values.length;

/**
 * Routes of one kind needed to compare its early ones with its late ones: the
 * first is left out (it pays for that kind's runtime: 24.8 MB against 4–7 MB
 * for the handlers after it on 16.3.0-canary.100), and each end needs two.
 */
export const MIN_ROUTES_FOR_SHAPE = 9;

/**
 * Late routes of a kind must cost this many times the early ones, and at
 * least this much more. Calibrated on #98707: the handlers of canary.100 go
 * from 4.7 to 6.5 MB (1.4×, +1.8 MB: proportional), those of canary.101 from
 * tens of MB to 160.
 */
const ACCELERATING_RATIO = 1.5;
const ACCELERATING_FLOOR_BYTES = 4 * MB;

export type CompileShape = "accelerating" | "proportional" | "too-few-routes";

export type KindSummary = {
  kind: RouteKind;
  routes: number;
  /** Mean RSS added per route of this kind, the first one left out. */
  meanRss: number;
  /** Mean of the first and of the last quarter of them, in compile order. */
  earlyRss: number;
  lateRss: number;
  shape: CompileShape;
};

export type CompileSummary = {
  /** RSS each route added over the one before it. */
  rssDeltas: number[];
  heapDeltas: number[];
  totalRss: number;
  totalHeap: number;
  meanRssPerRoute: number;
  kinds: KindSummary[];
  /**
   * `accelerating`: within a kind, routes compiled late cost clearly more than
   * routes compiled early — memory grows faster than the number of routes.
   * `proportional`: each costs about the same, which is what compiling more
   * code looks like.
   */
  shape: CompileShape;
  /** RSS added by requesting everything again with nothing left to compile. */
  rerequestRss: number | null;
};

function summarizeKind(kind: RouteKind, deltas: readonly number[]): KindSummary {
  const rest = deltas.slice(1);
  const quarter = Math.max(2, Math.floor(rest.length / 4));
  const earlyRss = mean(rest.slice(0, quarter));
  const lateRss = mean(rest.slice(-quarter));
  let shape: CompileShape = "proportional";
  if (deltas.length < MIN_ROUTES_FOR_SHAPE) {
    shape = "too-few-routes";
  } else if (
    lateRss - earlyRss >= ACCELERATING_FLOOR_BYTES &&
    lateRss >= ACCELERATING_RATIO * Math.max(earlyRss, 0)
  ) {
    shape = "accelerating";
  }
  return { kind, routes: deltas.length, meanRss: mean(rest.length === 0 ? deltas : rest), earlyRss, lateRss, shape };
}

function overallShape(kinds: readonly KindSummary[]): CompileShape {
  if (kinds.some((kind) => kind.shape === "accelerating")) return "accelerating";
  return kinds.some((kind) => kind.shape === "proportional") ? "proportional" : "too-few-routes";
}

export function summarizeCompile(result: Pick<DevCompileResult, "baseline" | "steps" | "rerequest">): CompileSummary {
  const samples = [result.baseline, ...result.steps.map((step) => step.sample)];
  const deltasOf = (read: (sample: HeapSample) => number): number[] =>
    samples.slice(1).map((sample, index) => read(sample) - read(samples[index] ?? sample));
  const rssDeltas = deltasOf((sample) => sample.rss);
  const heapDeltas = deltasOf((sample) => sample.heapUsed);
  const last = samples.at(-1) ?? result.baseline;
  const kinds = (["page", "route-handler"] as const)
    .map((kind) => summarizeKind(kind, rssDeltas.filter((_, index) => result.steps[index]?.kind === kind)))
    .filter((kind) => kind.routes > 0);
  return {
    rssDeltas,
    heapDeltas,
    totalRss: last.rss - result.baseline.rss,
    totalHeap: last.heapUsed - result.baseline.heapUsed,
    meanRssPerRoute: mean(rssDeltas),
    kinds,
    shape: overallShape(kinds),
    rerequestRss: result.rerequest === null ? null : result.rerequest.rss - last.rss,
  };
}

const KIND_LABEL: Record<RouteKind, string> = { page: "pages", "route-handler": "route handlers", rewrite: "rewrites" };

function kindLine(kind: KindSummary): string {
  const label = `${kind.routes} ${KIND_LABEL[kind.kind]}`;
  if (kind.shape === "too-few-routes") {
    return `  ? ${label}: ${signed(kind.meanRss)} each — fewer than the ${MIN_ROUTES_FOR_SHAPE} needed to compare early with late`;
  }
  const mark = kind.shape === "accelerating" ? "✖" : "✔";
  return (
    `  ${mark} ${label}: ${kind.shape} — the early ones ${signed(kind.earlyRss)} each, ` +
    `the late ones ${signed(kind.lateRss)} each`
  );
}

function shapeLines(summary: CompileSummary): string[] {
  const lines = summary.kinds.map(kindLine);
  if (summary.shape === "accelerating") {
    lines.push(`      a route costs more the more routes were compiled before it — memory grows faster than the app`);
  }
  return lines;
}

export function formatDevCompile(result: DevCompileResult): string {
  const summary = summarizeCompile(result);
  const lines = [
    `next-leak dev --compile — ${result.appDir}${versionSuffix(result.nextVersion)}`,
    "",
    `  baseline (no route compiled): rss ${mb(result.baseline.rss)}, heap ${mb(result.baseline.heapUsed)}`,
  ];
  for (const [index, step] of result.steps.entries()) {
    const flag = step.status >= 400 ? `  [HTTP ${step.status}]` : "";
    lines.push(
      `  ${String(index + 1).padStart(3)}. ${step.kind === "page" ? "page   " : "handler"} ${step.route}  ` +
        `rss ${signed(summary.rssDeltas[index] ?? 0)}  heap ${signed(summary.heapDeltas[index] ?? 0)}  ` +
        `${step.compileMs} ms${flag}`
    );
  }
  if (result.steps.length > 0) {
    lines.push(
      "",
      `  ${result.steps.length} routes compiled: rss ${signed(summary.totalRss)} (${signed(summary.meanRssPerRoute)} per route), ` +
        `heap ${signed(summary.totalHeap)}`,
      ...shapeLines(summary)
    );
  }
  if (summary.rerequestRss !== null) {
    lines.push(
      `  requesting all of them again, nothing left to compile: rss ${signed(summary.rerequestRss)}`
    );
  }
  for (const skip of result.skipped) {
    lines.push(`  skipped ${skip.route}: ${skip.reason}`);
  }
  if (result.stopped !== null) {
    lines.push("", `  stopped early: ${result.stopped}`);
  }
  lines.push(
    "",
    "  Readings are resident memory of the process that compiles and renders, after a forced",
    "  collection. Pages and route handlers are compiled in turn, each group in path order.",
    `  record: ${path.join(result.workDir, "compile.json")}`
  );
  return terminalSafe(lines.join("\n"));
}
