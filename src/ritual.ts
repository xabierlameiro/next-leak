import { mkdir } from "node:fs/promises";
import {
  requestGc,
  requestMemory,
  requestSnapshot,
  type ControlChannel,
} from "./control-client.js";
import type { HeapSample } from "./control-server.js";
import { judgeTrend } from "./judge.js";
import { launchInstrumented } from "./launcher.js";
import {
  runAbandonPhase,
  type AbandonOrigin,
  type AbandonPhaseResult,
} from "./abandon-load.js";
import { runLoadPhase } from "./load.js";
import { probeInit, probeRequestPath, type RouteRequest } from "./route-config.js";
import { answeringPaths } from "./path-probe.js";
import { inspectRender, RenderRedirect } from "./render-check.js";
import { explainMissingStandaloneFile } from "./standalone-files.js";
import { classifyMemoryTrend, minGrowthFor, type TrendResult } from "./trend.js";

export type RitualOptions = {
  /** Absolute path to the standalone server.js. */
  serverPath: string;
  /** Concrete request path (dynamic params already resolved), e.g. "/products/42". */
  route: string;
  /** Paths the load requests in turn instead of `route` alone; `route` is the first of them. */
  paths?: readonly string[];
  /** Directory for this route's snapshots and control file. */
  workDir: string;
  /** Built bootstrap module for `--import`. */
  bootstrapPath: string;
  appPort: number;
  warmupRequests?: number;
  loadRequests?: number;
  connections?: number;
  cycles?: number;
  idleMs?: number;
  /** Node binary the measured server runs on. Default: the one running next-leak. */
  nodePath?: string;
  /** Run `next dev` in this app instead of a standalone server; `serverPath` is its Next CLI. */
  dev?: { appDir: string; args?: readonly string[] };
  /** Directory the server starts in, for a custom server. Default: where `serverPath` is. */
  serverCwd?: string;
  /** Old-space cap for the measured process (MB). Default: 512. */
  maxOldSpaceMb?: number;
  /** How long the process gets to start listening (ms). Default: 60_000. */
  readyTimeoutMs?: number;
  /** Headers sent with every request during warm-up and load. */
  headers?: Record<string, string>;
  /**
   * Method and body of every request this ritual sends the app: the probes,
   * warm-up and each cycle. Default: a GET with no body.
   */
  request?: RouteRequest;
  /**
   * The load is driving a cached route with keys it has not served before, so
   * the store fills up as a side effect of measuring. Recorded on the verdict
   * for disclosure; it does not change how the verdict is reached.
   */
  cacheDriven?: boolean;
  /**
   * The load carries the build's revalidation header, so each request
   * re-renders the page. Changes what a load failure says and lets a slow
   * render start the cycles at fewer connections; the requests are the same.
   */
  revalidationDriven?: boolean;
  /**
   * `false` takes plain GC samples instead of the two heap snapshots, for a
   * pass that only reads peaks: the baseline snapshot leaves the process with
   * a higher rss for the rest of the run. The result has no snapshot paths.
   */
  snapshots?: false;
  /** Receives a line when the run decides something about its load or a phase runs long. */
  progress?: (message: string) => void;
  /**
   * Asked after the warm-up, with the rate the route answered at and what the
   * cycles are about to do, and once early in a slow warm-up (see
   * `EARLY_CHECK_SECONDS`). Returns null to go on, or what to stop with: the
   * warm-up load is stopped, the server is closed and `PassDeferred` is thrown
   * before any cycle. After a go-on at the early check it is asked once more,
   * when the warm-up ends.
   */
  afterWarmup?: (warmup: WarmupRate) => { projectedSeconds: number } | null;
  /** Emulate clients that disconnect before the response arrives. */
  abandonAfterMs?: number;
  /** Where that deadline starts. Defaults to `first-byte`. */
  abandonFrom?: AbandonOrigin;
};

/**
 * A slow route is found by its warm-up, and the warm-up of 200 requests is
 * itself slow: measured 2026-12-10 (supabase www, 30 min budget), `/contribute`
 * and `/partners` at 1.3-1.4 req/s took about 145 s each, and the six routes at
 * 3-5.6 req/s 36-65 s, about 8 of the 30 minutes on routes then not measured.
 * Once the warm-up has run this long and answered this many requests, the rate
 * is known well enough to ask `afterWarmup` without waiting for the end.
 */
export const EARLY_CHECK_SECONDS = 20;
export const EARLY_CHECK_REQUESTS = 10;

/** What the warm-up showed, and what the cycles that follow would run at. */
export type WarmupRate = {
  /** Requests answered 2xx per second during the warm-up (which runs at 10 connections). */
  requestsPerSecond: number;
  /**
   * Connections the cycles will use: 10 when a slow render moved them there, the
   * run's own when it chose them, else the default of 100. The rate above is
   * the warm-up's own either way: what 100 would do is not known before it runs.
   */
  cycleConnections: number;
  cycles: number;
  loadRequests: number;
  idleMs: number;
};

/**
 * Thrown after the warm-up when the caller asked to stop there: the pass was
 * not run. Carries the rate and what the pass was projected to take.
 */
export class PassDeferred extends Error {
  readonly requestsPerSecond: number;
  readonly projectedSeconds: number;
  /** Set when the pass would start at fewer connections than the default. */
  readonly connections?: number;
  /** Set when the pass runs with a larger heap limit than the run's (MB), after the route ran out of heap at the run's. */
  readonly heapMb?: number;

  constructor(requestsPerSecond: number, projectedSeconds: number, connections?: number, heapMb?: number) {
    super(`pass deferred: ${requestsPerSecond.toFixed(1)} req/s, about ${Math.round(projectedSeconds)} s`);
    this.name = "PassDeferred";
    this.requestsPerSecond = requestsPerSecond;
    this.projectedSeconds = projectedSeconds;
    if (connections !== undefined) {
      this.connections = connections;
    }
    if (heapMb !== undefined) {
      this.heapMb = heapMb;
    }
  }
}

export type PhaseTiming = {
  phase: string;
  seconds: number;
};

/** What each load phase actually did — auditable after the fact. */
export type LoadOutcome = {
  phase: string;
  sent: number;
  ok2xx?: number;
  non2xx?: number;
  errors?: number;
  timeouts?: number;
  abandoned?: number;
  /** Abandonments where the response had already started — the mid-stream path. */
  abandonedMidStream?: number;
  /** Abandonments where the first-byte budget expired in silence. */
  abandonedBeforeResponse?: number;
};

/**
 * Whether the heap actually held still before each sample was taken.
 *
 * `unknown` is not a softer `moving`: with fewer than two GC readings there is
 * nothing to compare, so the run never learned whether the heap was steady.
 * Conflating the two made every short-idle run look like a moving heap.
 */
export type SettleStatus = "settled" | "moving" | "unknown";

export type SettleOutcome = {
  phase: string;
  status: SettleStatus;
  /** GC polls taken before converging or giving up. */
  polls: number;
};

/** Two readings are the minimum needed to call a heap steady. */
const MIN_POLLS_TO_JUDGE = 2;

/**
 * Highest memory observed *during* a load cycle, per class.
 *
 * Every other number in a run is taken after idle and a forced GC, which is
 * what a verdict about retention needs. It is also blind to the process that
 * climbs to 3.5 GB under load and hands it all back: `stable`, and dead in a
 * 1 GB container. A peak is a lower bound — a spike shorter than the poll
 * interval is never seen.
 */
export type PeakSample = {
  phase: string;
  heapUsed: number;
  external: number;
  arrayBuffers: number;
  rss: number;
  /** Readings taken; 0 means the poller never got one. */
  polls: number;
};

/** What survived a process that ran out of heap partway through a run. */
export type HeapExhaustedEvidence = {
  /** Post-GC readings taken before the death: baseline first, then per cycle. */
  memorySamples: HeapSample[];
  peaks: PeakSample[];
  unreclaimedSamples: HeapSample[];
  /** Cycles that finished. Zero means it died inside the first one. */
  cyclesCompleted: number;
  cyclesRequested: number;
  requestsPerCycle: number;
  baselineSnapshot: string;
};

/**
 * The measured process ran out of heap mid-run.
 *
 * Thrown rather than returned because there is no `RitualResult` to build: no
 * after-snapshot was taken and the trend has nothing complete to classify. It
 * is still a finding, not a failure — see `explainExit` in `launcher.ts` — and
 * the evidence it carries is what the report shows instead of a curve.
 */
export class HeapExhaustedError extends Error {
  readonly evidence: HeapExhaustedEvidence;
  /**
   * Which limit it broke: V8's heap, or the memory the machine or container
   * allows (the kernel's out-of-memory killer ended it).
   */
  readonly limit: "heap" | "memory";

  constructor(message: string, evidence: HeapExhaustedEvidence, limit: "heap" | "memory" = "heap") {
    super(message);
    this.name = "HeapExhaustedError";
    this.evidence = evidence;
    this.limit = limit;
  }
}

export type RitualResult = {
  route: string;
  /** Wall-clock per phase, so slow runs can be explained instead of guessed. */
  timings: PhaseTiming[];
  /** Per-phase request outcomes; without these a run cannot be audited. */
  loadOutcomes: LoadOutcome[];
  /** Per-cycle settle results: a sample taken while the heap moved is suspect. */
  settleOutcomes: SettleOutcome[];
  /** Post-GC heapUsed per phase: baseline first, then one per cycle. */
  samples: number[];
  /** Full memory samples in the same order. */
  memorySamples: HeapSample[];
  /** Highest memory seen during each load cycle, sampled without collecting. */
  peaks: PeakSample[];
  /**
   * One reading per cycle taken before any collection is forced — what the
   * process is holding on its own.
   *
   * Every other number here is post-GC, which is what makes a verdict mean
   * something and is also blind to a whole class of leak: memory a full GC
   * would reclaim that a production process never runs one often enough to
   * (vercel/next.js#96533). Absolute values overstate retention — this is
   * taken seconds after load, not hours, so it includes garbage not yet
   * collected — but a roughly constant offset across identical cycles cancels
   * out of the deltas the trend is read from.
   */
  unreclaimedSamples: HeapSample[];
  /** Trend over `unreclaimedSamples`. Reported, never the verdict. */
  unreclaimedTrend: TrendResult;
  baselineSnapshot: string;
  /**
   * Empty when the final snapshot could not be taken. The curve is already
   * complete by then, so the run still has a verdict — only the attribution
   * is lost. `snapshotFailure` says why.
   */
  afterSnapshot: string;
  /** Why `afterSnapshot` is empty, when it is. */
  snapshotFailure?: string;
  trend: TrendResult;
  requestsPerCycle: number;
  /**
   * The gate (bytes per cycle) this verdict was judged against. Travels with
   * the result so the confidence audit grades against the same number the
   * verdict used, and so the report can print what it measured against.
   */
  minGrowthPerCycle: number;
  /**
   * Set when the cycles started at fewer connections than the default because
   * one driven render took `renderMs` — see `slowStartFor`.
   */
  slowStart?: { connections: number; renderMs: number };
};

/** Injectable seams for unit tests; production uses the real implementations. */
export type RitualDeps = {
  launch: typeof launchInstrumented;
  load: typeof runLoadPhase;
  /** Early-disconnect load; a seam like `load`, for the same reasons. */
  abandon: typeof runAbandonPhase;
  sleep: (ms: number) => Promise<void>;
  /** GC-free read, polled while the app is under load. */
  readMemory: (control: ControlChannel) => Promise<HeapSample>;
  /** Why the route's render failed behind a 200, or null. */
  inspectRender?: (
    url: string,
    headers: Record<string, string> | undefined,
    request?: RouteRequest,
    serverLog?: () => string
  ) => Promise<string | RenderRedirect | null>;
  /** The listed paths worth requesting: those that answer 2xx. */
  answeringPaths?: typeof answeringPaths;
};

/**
 * Added when a path taken from the build's own prerender list does not render.
 *
 * The build rendered it, so the route and its params exist; what changed is
 * where it runs. On tailwindcss.com all 65 prerendered `/blog/[slug]` paths
 * render `notFound()` from the standalone server, because the page looks its
 * post up under `src/blog` with `fs.stat(…).catch(() => null)` and standalone
 * output does not carry that directory — nothing reaches stderr to say so.
 */
const BUILT_BUT_NOT_SERVED =
  "The build prerendered this path, so the app found it then and does not now: most often it " +
  'reads a file at request time that the standalone output lacks ("outputFileTracingIncludes" ' +
  "in next.config adds it)";

/**
 * Connections a route is loaded with when 100 would queue its requests past the
 * request timeout. The default of 100 assumes a route that answers in
 * milliseconds. A page that renders for tens of milliseconds of CPU queues
 * behind itself instead: on tailwindcss.com,
 * `/docs/installation/framework-guides/[...slug]` answers in 0.13–0.26 s alone
 * and lost 80 of 2000 requests to autocannon's 10 s timeout at 100
 * connections, and `/docs/[slug]` served 22.4 req/s. Ten is what warm-up
 * already uses, and every one of those routes passed warm-up.
 */
export const SLOW_ROUTE_CONNECTIONS = 10;

/** autocannon's default request timeout, which a queued request runs into. */
const REQUEST_TIMEOUT_MS = 10_000;

/**
 * The connections to start at, when a revalidation-driven route renders too
 * slowly for the default, or null to keep the default.
 *
 * Measured 2026-12-09 on chakra-ui apps/www: with the header one request takes
 * 50-250 ms (230 ms for `/docs/charts/area-chart`, 665 KB) against 5 ms
 * without, and a render occupies the one thread. 100 connections then wait
 * 10-25 s each, over the 10 s timeout: 255 of 300 docs requests timed out and
 * the server kept rendering the abandoned ones (170% CPU, ~1 GB RSS). The
 * render time comes from the warm-up that already ran at 10 connections: a
 * saturated thread answers one request per render, so duration / answered.
 */
export function slowStartFor(
  warmup: { ok2xx: number; durationSeconds: number },
  connections: number
): { connections: number; renderMs: number } | null {
  if (warmup.ok2xx <= 0 || warmup.durationSeconds <= 0 || connections <= SLOW_ROUTE_CONNECTIONS) {
    return null;
  }
  const renderMs = (warmup.durationSeconds * 1000) / warmup.ok2xx;
  return connections * renderMs > REQUEST_TIMEOUT_MS
    ? { connections: SLOW_ROUTE_CONNECTIONS, renderMs }
    : null;
}

const SETTLE_POLL_MS = 2000;
const SETTLE_TOLERANCE = 0.01;
/**
 * ~80 readings over a 20 s cycle: enough resolution for a curve that climbs
 * over seconds, and 4 requests/second against the control server — a different
 * port from the app, so the measured request path never sees them.
 */
const PEAK_POLL_MS = 250;

/**
 * How long to let a cycle settle before reading memory without collecting.
 *
 * Reading the instant load stops catches the heap at its most volatile —
 * in-flight buffers, possibly a collection already under way — and the
 * cycle-to-cycle variance would swamp the trend this reading exists to show.
 *
 * One settle poll, deliberately: nothing in this ritual sleeps longer than
 * `SETTLE_POLL_MS` in one go, so a run stays responsive to Ctrl+C.
 */
const UNRECLAIMED_SETTLE_MS = SETTLE_POLL_MS;

/**
 * The pre-collection wait, taken *out of* the idle rather than added to it.
 *
 * Capped at a quarter of the idle so short profiles keep their settle budget:
 * `--quick` idles for 8 s, and a flat 3 s would be nearly half of it.
 */
export function unreclaimedSettleFor(idleMs: number): number {
  return Math.min(UNRECLAIMED_SETTLE_MS, Math.floor(idleMs / 4));
}

/**
 * Polls the measured process while a load phase runs, keeping the maximum of
 * every memory class. Poll failures end the polling instead of failing the
 * cycle: when the app is gone, the caller surfaces the real failure.
 */
function pollPeak(
  control: ControlChannel,
  phase: string,
  deps: RitualDeps
): { stop: () => Promise<PeakSample> } {
  const peak: PeakSample = {
    phase,
    heapUsed: 0,
    external: 0,
    arrayBuffers: 0,
    rss: 0,
    polls: 0,
  };
  let running = true;
  const loop = (async (): Promise<void> => {
    while (running) {
      await deps.sleep(PEAK_POLL_MS);
      if (!running) {
        return;
      }
      let sample: HeapSample;
      try {
        sample = await deps.readMemory(control);
      } catch {
        return;
      }
      peak.polls += 1;
      peak.heapUsed = Math.max(peak.heapUsed, sample.heapUsed);
      peak.external = Math.max(peak.external, sample.external);
      peak.arrayBuffers = Math.max(peak.arrayBuffers, sample.arrayBuffers);
      peak.rss = Math.max(peak.rss, sample.rss);
    }
  })();
  return {
    stop: async () => {
      running = false;
      await loop;
      return peak;
    },
  };
}

/**
 * Waits for post-load transients to drain, up to `maxIdleMs`.
 *
 * The idle period exists so buffers and keep-alive state are released before
 * sampling — measuring immediately is the classic false positive. Its *fixed
 * duration*, however, was pure margin: most of a run's wall clock was spent
 * waiting after the heap had already settled. Polling for stability keeps the
 * guarantee and returns as soon as it holds.
 */
async function waitUntilSettled(
  control: ControlChannel,
  maxIdleMs: number,
  deps: RitualDeps
): Promise<{ status: SettleStatus; polls: number }> {
  const deadline = Date.now() + maxIdleMs;
  let previous: number | null = null;
  let polls = 0;
  while (Date.now() < deadline) {
    await deps.sleep(Math.min(SETTLE_POLL_MS, Math.max(deadline - Date.now(), 0)));
    let current: number;
    try {
      current = (await requestGc(control)).heapUsed;
    } catch {
      return { status: "unknown", polls }; // the app is gone; the caller surfaces the real failure
    }
    polls += 1;
    if (previous !== null && Math.abs(current - previous) <= previous * SETTLE_TOLERANCE) {
      return { status: "settled", polls };
    }
    previous = current;
  }
  // Budget spent. With two readings or more that means the heap kept moving,
  // and the next sample is of a process mid-flight. With fewer, the idle
  // budget was simply too short to ever compare two readings.
  return { status: polls >= MIN_POLLS_TO_JUDGE ? "moving" : "unknown", polls };
}

const defaultDeps: RitualDeps = {
  launch: launchInstrumented,
  load: runLoadPhase,
  abandon: runAbandonPhase,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  readMemory: requestMemory,
  inspectRender: (url, headers, request, serverLog) => inspectRender(url, headers, fetch, request, serverLog),
  answeringPaths,
};

/**
 * Single source of truth for ritual defaults — reports must echo them.
 *
 * `cycles` is 4 rather than the minimum 3 because of how much the verdict
 * actually sees: the sample array is `[baseline, ...cycles]` and
 * `classifyTrend` drops the warm-up delta, leaving `cycles - 1` numbers. At 3
 * cycles that is **two** deltas, and `anyFlatOrDown` needs only one of the two
 * to be non-positive to call a route stable — one noisy cycle flips the
 * verdict. Four cycles give three deltas, which is what the real-app
 * validation ran with. The 3-cycle minimum stays available for users who want
 * a faster, weaker read.
 */
export const RITUAL_DEFAULTS = {
  warmupRequests: 200,
  loadRequests: 5000,
  connections: 100,
  cycles: 4,
  idleMs: 30_000,
  maxOldSpaceMb: 512,
} as const;

/**
 * Runs the validated phase-0 ritual against one route in a fresh process:
 *
 *   warm-up → GC → baseline snapshot
 *   → [load → idle → GC → sample] × cycles (last cycle snapshots)
 *
 * Warm-up before the baseline and idle+GC before every sample are what
 * separate a real measurement from the classic false positive.
 */
export async function runRitual(
  options: RitualOptions,
  deps: RitualDeps = defaultDeps
): Promise<RitualResult> {
  const warmupRequests = options.warmupRequests ?? RITUAL_DEFAULTS.warmupRequests;
  const loadRequests = options.loadRequests ?? RITUAL_DEFAULTS.loadRequests;
  let connections = options.connections ?? RITUAL_DEFAULTS.connections;
  let slowStart: { connections: number; renderMs: number } | undefined;
  const cycles = options.cycles ?? RITUAL_DEFAULTS.cycles;
  const idleMs = options.idleMs ?? RITUAL_DEFAULTS.idleMs;
  if (cycles < 3) {
    throw new Error("the trend verdict needs at least 3 cycles");
  }

  await mkdir(options.workDir, { recursive: true });
  // A free port can be taken between probing it and the child binding it, so
  // one lost race must not fail the route.
  // One payload for both attempts: spelling it out twice let the retry drift
  // from the real launch, which is how a measured process would silently run
  // under different flags than the one the report describes.
  const launchOptions = {
    serverPath: options.serverPath,
    workDir: options.workDir,
    bootstrapPath: options.bootstrapPath,
    // Wait on the route this ritual is about to measure. `/` is a different
    // page with different failure modes, and readiness judged on it withdrew
    // routes that were serving fine (#74). Markers resolved, so the probe asks
    // for a key the load will also ask for rather than planting a literal
    // `{n}` in the route's cache.
    readyPath: probeRequestPath(options.route),
    ...(options.request !== undefined && {
      readyRequest: {
        ...probeInit(options.request),
        ...(options.headers !== undefined && { headers: options.headers }),
      },
    }),
    ...(options.maxOldSpaceMb !== undefined && { maxOldSpaceMb: options.maxOldSpaceMb }),
    ...(options.readyTimeoutMs !== undefined && { readyTimeoutMs: options.readyTimeoutMs }),
    ...(options.nodePath !== undefined && { nodePath: options.nodePath }),
    ...(options.dev !== undefined && { dev: options.dev }),
    ...(options.serverCwd !== undefined && { cwd: options.serverCwd }),
  };
  let app;
  try {
    app = await deps.launch({ ...launchOptions, appPort: options.appPort });
  } catch (cause) {
    if (!String(cause).includes("EADDRINUSE")) {
      throw cause;
    }
    app = await deps.launch({ ...launchOptions, appPort: options.appPort + 1 });
  }
  const control: ControlChannel = { port: app.controlPort, token: app.controlToken };

  const timings: PhaseTiming[] = [];
  const loadOutcomes: LoadOutcome[] = [];
  const settleOutcomes: SettleOutcome[] = [];

  // Abandonment needs raw sockets: autocannon's timeout is in whole seconds,
  // so a route answering in milliseconds is never actually abandoned.
  const abandonAfterMs = options.abandonAfterMs;
  let paths = options.paths;
  // One object for every sender below, so a phase cannot be given the headers
  // and miss the method: warm-up, the cycles and the abandon phase all spread it.
  const shape = {
    ...(options.headers !== undefined && { headers: options.headers }),
    ...(options.request !== undefined && { request: options.request }),
  };
  /** What a load phase needs to explain itself and to report on a long run. */
  const drivenLoad = (phase: string) => ({
    label: phase,
    ...(options.revalidationDriven === true && {
      revalidationDriven: true,
      ...(renderMs !== undefined && { renderMs }),
    }),
    ...(options.progress !== undefined && { onProgress: options.progress }),
  });
  let renderMs: number | undefined;
  const loadCycle = async (phase: string, amount: number): Promise<void> => {
    if (abandonAfterMs === undefined) {
      const outcome = await deps.load({
        url: `http://127.0.0.1:${app.appPort}${options.route}`,
        amount,
        connections,
        ...shape,
        ...(paths !== undefined && { paths }),
        ...(app.stderr !== undefined && { serverLog: app.stderr }),
        ...drivenLoad(phase),
      });
      loadOutcomes.push({
        phase,
        sent: outcome.sent,
        ok2xx: outcome.ok2xx,
        non2xx: outcome.non2xx,
        errors: outcome.errors,
        timeouts: outcome.timeouts,
      });
      return;
    }
    const outcome: AbandonPhaseResult = await deps.abandon({
      url: `http://127.0.0.1:${app.appPort}${options.route}`,
      amount,
      connections,
      abandonAfterMs,
      ...(options.abandonFrom !== undefined && { abandonFrom: options.abandonFrom }),
      ...shape,
      ...(paths !== undefined && { paths }),
    });
    loadOutcomes.push({
      phase,
      sent: outcome.sent,
      abandoned: outcome.abandoned,
      abandonedMidStream: outcome.abandonedMidStream,
      abandonedBeforeResponse: outcome.abandonedBeforeResponse,
      ok2xx: outcome.completed,
      errors: outcome.errors,
    });
  };
  const timed = async <T>(phase: string, work: () => Promise<T>): Promise<T> => {
    const started = Date.now();
    try {
      return await work();
    } finally {
      timings.push({ phase, seconds: Math.round((Date.now() - started) / 100) / 10 });
    }
  };

  // Declared outside the try so a process that dies mid-run does not take the
  // cycles it already survived with it. The curve up to the death is the
  // evidence for the death.
  const memorySamples: HeapSample[] = [];
  const unreclaimedSamples: HeapSample[] = [];
  let unreclaimedLost = false;
  const peaks: PeakSample[] = [];
  let afterSnapshot = "";
  let snapshotFailure: string | undefined;
  let baselineSnapshot = "";
  let cyclesCompleted = 0;

  try {
    const origin = `http://127.0.0.1:${app.appPort}`;
    if (paths !== undefined && deps.answeringPaths !== undefined) {
      paths = await deps.answeringPaths(origin, paths, options.headers, options.request);
    }
    const route = paths?.[0] ?? options.route;
    const routeUrl = `${origin}${route}`;

    // Before any load: a route whose render fails still answers 200, and
    // every number after this would describe the error fallback.
    const renderFailure = await deps.inspectRender?.(
      `${origin}${probeRequestPath(route)}`,
      options.headers,
      options.request,
      app.stderr
    );
    if (renderFailure instanceof RenderRedirect) {
      throw renderFailure;
    }
    if (renderFailure !== undefined && renderFailure !== null) {
      throw new Error(paths === undefined ? renderFailure : `${renderFailure}. ${BUILT_BUT_NOT_SERVED}`);
    }

    // One early look at the rate, while the warm-up runs, when the caller can
    // defer: if it says stop, the load is stopped and the pass deferred.
    let earlyStop: { projectedSeconds: number; requestsPerSecond: number } | null = null;
    let earlyAsked = false;
    const stopWarmupEarly = (answered: number, seconds: number): boolean => {
      if (options.afterWarmup === undefined || earlyAsked || seconds < EARLY_CHECK_SECONDS || answered < EARLY_CHECK_REQUESTS) {
        return false;
      }
      earlyAsked = true;
      const requestsPerSecond = answered / seconds;
      const stop = options.afterWarmup({ requestsPerSecond, cycleConnections: connections, cycles, loadRequests, idleMs });
      if (stop === null) {
        return false;
      }
      earlyStop = { projectedSeconds: stop.projectedSeconds, requestsPerSecond };
      return true;
    };
    const warmup = await timed("warm-up", () =>
      deps.load({
        url: routeUrl,
        amount: warmupRequests,
        connections: 10,
        ...(options.afterWarmup !== undefined && { stopWhen: stopWarmupEarly }),
        ...shape,
        ...(paths !== undefined && { paths }),
        ...(app.stderr !== undefined && { serverLog: app.stderr }),
        ...drivenLoad("warm-up"),
      })
    );
    if (earlyStop !== null) {
      const early: { projectedSeconds: number; requestsPerSecond: number } = earlyStop;
      const slow = options.revalidationDriven === true && options.connections === undefined
        ? slowStartFor({ ok2xx: warmup.ok2xx, durationSeconds: warmup.durationSeconds }, connections)
        : null;
      throw new PassDeferred(early.requestsPerSecond, early.projectedSeconds, slow?.connections);
    }
    if (options.revalidationDriven === true && warmup.ok2xx > 0 && warmup.durationSeconds > 0) {
      renderMs = (warmup.durationSeconds * 1000) / warmup.ok2xx;
      const slow = options.connections === undefined ? slowStartFor(warmup, connections) : null;
      if (slow !== null) {
        const queueSeconds = Math.round((connections * slow.renderMs) / 1000);
        options.progress?.(
          `${options.route} is driven through revalidation and one render took ${Math.round(slow.renderMs)} ms: ` +
            `${connections} connections would queue each request about ${queueSeconds}s, over the ` +
            `${REQUEST_TIMEOUT_MS / 1000}s request timeout — loading it with ${slow.connections}`
        );
        connections = slow.connections;
        slowStart = slow;
      }
    }
    if (options.afterWarmup !== undefined && warmup.ok2xx > 0 && warmup.durationSeconds > 0) {
      const requestsPerSecond = warmup.ok2xx / warmup.durationSeconds;
      const stop = options.afterWarmup({
        requestsPerSecond,
        cycleConnections: connections,
        cycles,
        loadRequests,
        idleMs,
      });
      if (stop !== null) {
        throw new PassDeferred(requestsPerSecond, stop.projectedSeconds, slowStart?.connections);
      }
    }
    const sampleWith = async (name: "baseline" | "after"): Promise<{ sample: HeapSample; file: string }> =>
      options.snapshots === false
        ? { sample: await requestGc(control), file: "" }
        : requestSnapshot(control, name, options.workDir);
    const baseline = await timed("baseline snapshot", () => sampleWith("baseline"));

    memorySamples.push(baseline.sample);
    baselineSnapshot = baseline.file;
    for (let cycle = 1; cycle <= cycles; cycle += 1) {
      // Warm-up is deliberately not polled: its memory is not a claim the
      // report makes, and the baseline is taken after it.
      await timed(`cycle ${cycle} load`, async () => {
        const poller = pollPeak(control, `cycle ${cycle}`, deps);
        try {
          await loadCycle(`cycle ${cycle}`, loadRequests);
        } finally {
          peaks.push(await poller.stop());
        }
      });
      // Read what the process holds before anything is collected. The wait
      // comes out of the idle below, not on top of it: `waitUntilSettled`
      // forces a GC on every poll, so this is the only point in the cycle
      // where the process can be observed holding its own memory.
      const unreclaimedSettleMs = unreclaimedSettleFor(idleMs);
      await timed(`cycle ${cycle} unreclaimed read`, async () => {
        await deps.sleep(unreclaimedSettleMs);
        try {
          unreclaimedSamples.push(await deps.readMemory(control));
        } catch {
          // A missed reading leaves a hole, and a hole makes every later delta
          // span two cycles instead of one. Drop the series rather than report
          // a trend over it; the verdict does not depend on it, and if the app
          // is actually gone the post-GC sample below says so properly.
          unreclaimedLost = true;
        }
      });

      const settle = await timed(`cycle ${cycle} settle`, () =>
        waitUntilSettled(control, idleMs - unreclaimedSettleMs, deps)
      );
      settleOutcomes.push({ phase: `cycle ${cycle}`, ...settle });

      if (cycle === cycles) {
        // The curve is complete except for this last point, so a failure here
        // must not cost the whole route. Fall back to a plain GC sample: the
        // verdict survives, only the diff — and with it the attribution — is
        // lost. Same trade the diff step already makes one stage later.
        try {
          const after = await timed("after snapshot", () => sampleWith("after"));
          afterSnapshot = after.file;
          memorySamples.push(after.sample);
        } catch (cause) {
          snapshotFailure = cause instanceof Error ? cause.message : String(cause);
          memorySamples.push(await requestGc(control));
        }
      } else {
        memorySamples.push(await requestGc(control));
      }
      cyclesCompleted = cycle;
    }

    const samples = memorySamples.map((sample) => sample.heapUsed);
    // The gate scales with the traffic each cycle served, so the verdict does
    // not change meaning when --requests does.
    const minGrowthPerCycle = minGrowthFor(loadRequests);
    const trendOptions = {
      minGrowthPerCycle,
      ...(options.cacheDriven === true && { cacheDriven: true }),
    };
    return {
      route: options.route,
      timings,
      loadOutcomes,
      settleOutcomes,
      samples,
      memorySamples,
      peaks,
      unreclaimedSamples: unreclaimedLost ? [] : unreclaimedSamples,
      // The first cycle plays the part the baseline plays for the post-GC
      // series, so both trends drop a warm-up delta and stay comparable.
      unreclaimedTrend: unreclaimedLost
        ? { verdict: "inconclusive", growthPerCycle: 0, deltas: [] }
        : classifyMemoryTrend(
            unreclaimedSamples.map((sample) => sample.heapUsed),
            unreclaimedSamples.map((sample) => sample.external),
            trendOptions
          ),
      baselineSnapshot,
      afterSnapshot,
      ...(snapshotFailure !== undefined && { snapshotFailure }),
      // A forced GC runs before every sample above, and production runs none.
      // The peaks are the only readings in this result taken under load, so
      // this is the one place that can tell a route which retains nothing from
      // a route which retains nothing and dies anyway.
      // External memory counts too: a flat heap with growing buffers still OOMs.
      trend: judgeTrend({
        memorySamples,
        peaks,
        requestsPerCycle: loadRequests,
        maxOldSpaceMb: options.maxOldSpaceMb ?? RITUAL_DEFAULTS.maxOldSpaceMb,
        ...(options.cacheDriven === true && { cacheDriven: true }),
      }),
      requestsPerCycle: loadRequests,
      minGrowthPerCycle,
      ...(slowStart !== undefined && { slowStart }),
    };
  } catch (cause) {
    // A dead child makes every later call fail with "fetch failed", which
    // reads like a bug in the tool. When the process is gone, its own exit is
    // the more useful error — and heap exhaustion is a finding, not noise.
    const death = await app.explainExit();
    if (death !== null) {
      if (death.heapExhausted || death.memoryExhausted) {
        // The outcome decides, the same way it does for a build worker: a
        // process that could not survive its own load leaked, whatever shape
        // the truncated curve has. Carrying the samples out means the report
        // can show the growth that led to the death.
        throw new HeapExhaustedError(death.reason, {
          memorySamples,
          peaks,
          unreclaimedSamples: unreclaimedLost ? [] : unreclaimedSamples,
          cyclesCompleted,
          cyclesRequested: cycles,
          requestsPerCycle: loadRequests,
          baselineSnapshot,
        }, death.heapExhausted ? "heap" : "memory");
      }
      throw new Error(death.reason);
    }
    const missing = explainMissingStandaloneFile(app.stderr?.() ?? "");
    if (missing !== null && cause instanceof Error && !(cause instanceof RenderRedirect) && !(cause instanceof PassDeferred)) {
      cause.message = `${cause.message} — ${missing}`;
    }
    throw cause;
  } finally {
    await app.close();
  }
}
