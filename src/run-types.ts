import type { PreflightAnswer, PreflightInput } from "./preflight.js";
import type { AbandonOrigin } from "./abandon-load.js";
import type { AttributedDiff } from "./attribution.js";
import type { ConfidenceReport } from "./confidence.js";
import type { HeapSample } from "./control-server.js";
import type { MeasurementEnvironment } from "./environment.js";
import type { resolveCodeLocations } from "./code-locations.js";
import type { ProxyInfo } from "./proxy-detect.js";
import type { extractModuleRegistry } from "./module-registry.js";
import type { PrerenderManifest } from "./manifests.js";
import type { FoundPath } from "./sample-paths.js";
import type { NodeBinary } from "./node-binaries.js";
import type { diffSnapshotFiles, HeapDiff } from "./heap-diff.js";
import type { RequestMethod, RouteConfig } from "./route-config.js";
import type {
  LoadOutcome,
  PeakSample,
  PhaseTiming,
  runRitual,
  SettleOutcome,
} from "./ritual.js";
import type { KnownCauseInRange, MatchedSignature, readNextVersion } from "./signatures.js";
import type { ValidatedTarget } from "./target.js";
import type { TrendResult, TrendVerdict } from "./trend.js";

/** What one repetition of a route concluded, for disclosing the spread. */
export type RepetitionSummary = {
  verdict: TrendVerdict;
  /** Growth normalized by traffic, so repetitions stay comparable. */
  growthPer1000Requests: number;
};

/** One Node version's result for a route, when a run compared several. */
export type NodeVersionResult = {
  version: string;
  status: RouteReport["status"];
  /** The verdict as reported, after the audit. Absent when the route did not measure. */
  verdict?: TrendVerdict;
  growthPer1000Requests?: number;
  /** Heap plus external memory after the last cycle. */
  heldBytes?: number;
};

/** What a route that died mid-run left behind. */
export type DiedMidRun = {
  route: string;
  requestPath: string;
  reason: string;
  /** Post-GC readings up to the death; may be as short as the baseline. */
  memorySamples: HeapSample[];
  peaks: PeakSample[];
  cyclesCompleted: number;
  cyclesRequested: number;
  requestsPerCycle: number;
};

/** What a route came to; `RouteReport` adds the hash of its built code. */
export type RouteOutcome =
  | { route: string; status: "skipped"; reason: string }
  | { route: string; status: "failed"; reason: string }
  /**
   * The measured process ran out of heap partway through. This is a verdict,
   * not a failure: the route did not fit in the limit the run gave it, and the
   * outcome decides regardless of the shape of the truncated curve — the same
   * rule the build path applies to a static-generation worker that dies.
   *
   * Kept apart from `measured` because there is no after-snapshot and no
   * complete trend, and dressing it as a full measurement would claim data
   * that does not exist.
   *
   * `died-of-heap`: V8 stopped it at --max-old-space-size.
   */
  | ({ status: "died-of-heap" } & DiedMidRun)
  /**
   * The kernel's out-of-memory killer stopped it: memory outside the heap
   * (Buffers, native caches) outgrew the machine or container, which
   * --max-old-space-size does not bound. The same finding as a heap death.
   */
  | ({ status: "died-of-memory" } & DiedMidRun)
  /**
   * The route was reachable, but the load could not have exercised the code
   * path it represents — so no verdict is emitted. Measuring an ISR route
   * without driving revalidation reports a flat curve about the static cache,
   * which reads as health and is not.
   */
  | { route: string; status: "not-exercised"; reason: string }
  /**
   * The run did not reach this route: its time budget ended first, or it
   * ranked below the routes that fit. Not a verdict and not a failure, so it
   * is never read as `stable` and never compared against a base run.
   * `tier` says which kind of route the selection treated it as.
   */
  | {
      route: string;
      status: "not-selected";
      reason: string;
      tier?: "history" | "per-request" | "static-representative" | "static-member" | "unchanged";
    }
  | {
      route: string;
      status: "measured";
      /** Concrete path requested (differs from `route` for dynamic templates). */
      requestPath: string;
      /**
       * Where `requestPath` came from when no config or prerender entry named
       * it: the running app showed it (`param "lang" from /[lang]`,
       * `linked from /`, `redirect from /`, `from sitemap.xml`).
       */
      requestPathFrom?: string;
      samples: number[];
      /**
       * Full post-GC memory samples. RSS matters as much as the heap: a
       * process can hold gigabytes of RSS with a flat JS heap (allocator
       * behaviour, external buffers), which is a different diagnosis and a
       * different fix than a heap leak.
       */
      memorySamples: HeapSample[];
      /**
       * Highest memory reached *during* each load cycle. Every other number
       * here is post-GC; this is the one a container limit is judged against.
       */
      peaks: PeakSample[];
      /**
       * One reading per cycle taken before any forced collection, and the
       * trend over them. What a production process holds between full GCs is
       * not what this tool's verdict measures — see `unreclaimed-retention`.
       * Empty when a reading was lost: a hole would make every later delta
       * span two cycles.
       */
      unreclaimedSamples: HeapSample[];
      unreclaimedTrend: TrendResult;
      /** Requests each cycle served — what the growth rates normalize by. */
      requestsPerCycle: number;
      /**
       * Why a repetition the verdict needed did not run. The verdict is shown
       * with this reason and does not satisfy `--fail-on`: it was never
       * confirmed the way the run meant to confirm it.
       */
      unconfirmed?: string;
      /**
       * One entry per repetition when `repeat` was greater than 1, in the
       * order they ran. Absent for a single measurement, so `run.json` keeps
       * its existing shape unless repetition was asked for.
       */
      repetitions?: RepetitionSummary[];
      /**
       * Set when the first two passes disagreed and a longer pass, the last
       * of `repetitions`, decided the verdict.
       */
      settledBy?: { cycles: number };
      /** One entry per `--node` binary, in order, when the run compared several. */
      nodeVersions?: NodeVersionResult[];
      /**
       * The early-disconnect regime, when the route asked for one. Recorded
       * because a curve measured with cuts landing mid-stream and one measured
       * with cuts landing before the response are different experiments, and
       * the counters alone do not say which was intended.
       */
      abandon?: { afterMs: number; from: AbandonOrigin };
      /**
       * The method the route was requested with, when the config names one
       * other than GET. Absent otherwise, so `run.json` keeps its shape for
       * every run that does not use the key. The body is not recorded: it is
       * as likely to carry a credential as the headers are, and they are not
       * recorded either.
       */
      method?: Exclude<RequestMethod, "GET">;
      /**
       * Distinct keys the load cycled through, when the route asked for a
       * bounded set. A verdict about a cache depends on how many keys it saw,
       * so the number belongs on the record with the rest of the regime.
       */
      keyCardinality?: number;
      /**
       * Seconds of this route's ISR revalidation period. Absent on routes not
       * served from the ISR cache. Recorded because a curve measured against a
       * cache and one measured against a re-render are different experiments.
       */
      revalidatedEverySeconds?: number;
      /**
       * Set on every route served from the ISR cache, including a dynamic
       * template that caches each new key with no prerendered entry to carry
       * its period — the period is then absent, but the cache is in play.
       */
      servedFromIsrCache?: true;
      /**
       * Whether the load carried the build's own revalidation header. Set apart
       * from the period because the two answer different questions: the period
       * says the ISR cache is in play, this says which of Next's two paths
       * served the requests that produced the curve.
       */
      revalidationDriven?: true;
      /** RSS growth per 1000 requests, computed like the heap figure. */
      rssPer1000Requests: number;
      /** Wall-clock per phase — explains where a long run spent its time. */
      timings: PhaseTiming[];
      /** What each load phase actually did (sent, 2xx, abandoned…). */
      loadOutcomes: LoadOutcome[];
      /** Whether the heap held still before each sample. */
      settleOutcomes: SettleOutcome[];
      /**
       * Audit of the measurement against its own evidence. `trend` stays as
       * measured; when the evidence does not support it, `confidence`
       * carries the verdict that does — see `effectiveVerdict`.
       */
      confidence: ConfidenceReport;
      trend: TrendResult;
      growthPer1000Requests: number;
      baselineSnapshot: string;
      /**
       * Set when `peaks` come from a second process that took no heap snapshot,
       * with the highest rss the first one had reached (bytes).
       */
      peaksRemeasured?: { firstPassRss: number };
      afterSnapshot: string;
      /**
       * The route's snapshots were deleted when the run ended: its verdict
       * was `stable` or `pressure`, which are never diffed, and neither
       * `--diff-all` nor `--keep-snapshots` asked to keep them.
       */
      snapshotsRemoved?: true;
      /** Null when the verdict is stable and diffAll was not requested. */
      diff: HeapDiff | null;
      /**
       * Why this route has no attribution, when the diff was attempted and
       * could not run.
       *
       * An absent diff and an unreadable snapshot both surface as `diff: null`,
       * and they are opposite findings: one says nothing grew enough to name,
       * the other says the evidence could not be read. A report that conflates
       * them lets a leak with no attribution pass for a leak with nothing to
       * attribute.
       */
      attributionGap?: {
        /**
         * `snapshot-unreadable`: both snapshots exist, the diff refused them.
         * `snapshot-unavailable`: the final snapshot was never taken, so there
         * is nothing to diff. `interrupted`: both exist, and the run was
         * stopped before comparing them. Either way the verdict still stands.
         */
        reason: "snapshot-unreadable" | "snapshot-unavailable" | "interrupted";
        detail: string;
      };
      /** Null when there is no diff, or neither module ids nor sourcemaps to name owners with. */
      attribution: AttributedDiff | null;
      signatures: MatchedSignature[];
      /**
       * Cycles used by the second pass, when the first came back
       * `inconclusive` and the run went back for more evidence.
       */
      resolvedWithCycles?: number;
      /**
       * Concurrent connections this route was loaded with, when the run's own
       * setting timed out and it was measured again with fewer. Peaks under
       * load depend on it, so a route measured this way is not comparable on
       * `pressure` with the routes beside it.
       */
      connections?: number;
      /**
       * Set when the route was started at fewer connections because one
       * revalidation-driven render took this many ms, with no timeout first.
       */
      slowStartRenderMs?: number;
      /**
       * Heap limit this route was measured under, when it ran out of heap at
       * the run's own and its baseline already filled more than half of that:
       * an app that large needs more room before growth can be told from size.
       */
      maxOldSpaceMb?: number;
      /**
       * Set on a route saved while further passes were still to run: the
       * process was stopped before they finished, so this is the best
       * result in hand, not the route's final one.
       */
      incomplete?: true;
    };

/** `contentHash`: hex sha256 of the route's built code, on a Turbopack build that traced it. */
export type RouteReport = RouteOutcome & { contentHash?: string };

export type MeasuredRoute = Extract<RouteReport, { status: "measured" }>;

export type RunParameters = {
  warmupRequests: number;
  loadRequests: number;
  connections: number;
  cycles: number;
  idleMs: number;
  /**
   * Old-space cap of each measured process (MB). Part of the measurement
   * regime: a run near its ceiling is not the same experiment as one with
   * headroom, so it belongs on the record.
   */
  maxOldSpaceMb: number;
  /**
   * Per-cycle growth gate the verdicts were judged against (bytes). Derived
   * from `loadRequests`; recorded because a verdict whose threshold is not
   * printed cannot be audited or reproduced.
   */
  minGrowthPerCycle: number;
};

export type RunReport = {
  /** See `RUN_SCHEMA_VERSION`: the version of the fields `parseRun` checks. */
  schemaVersion: number;
  appDir: string;
  startedAt: string;
  workDir: string;
  /** `dev` when the run measured `next dev`; absent for a standalone server. */
  server?: "dev";
  /** The file `--server` named, relative to the app; absent for the standalone `server.js`. */
  customServer?: string;
  /** Carried so the report can suggest sample params the build already knows. */
  prerender?: PrerenderManifest;
  /** The app's proxy (middleware), when it has one: it runs before every route it matches. */
  proxy?: ProxyInfo;
  /**
   * Whether a leak of known size was detected in this environment during this
   * session.
   *
   * A `stable` verdict means either "the app does not leak" or "the
   * measurement did not work", and a flat curve looks the same both ways. When
   * this says verified, the second reading is excluded; when it does not, the
   * report must not imply otherwise. Absent verification is the ordinary case,
   * not a failure.
   */
  harness:
    | { verified: false }
    | {
        verified: true;
        growthPer1000Requests: number;
        /** The harness's own per-cycle noise and the gate, when the self-check measured them. */
        noisePerCycle?: number;
        gatePerCycle?: number;
      };
  environment: MeasurementEnvironment;
  parameters: RunParameters;
  routes: RouteReport[];
  /**
   * Known Next.js causes whose version range includes the app's and that no
   * measured route matched. Context, not a finding: nothing here was observed.
   */
  knownCausesInRange?: KnownCauseInRange[];
  bundle: {
    htmlReport: string;
    issues: Array<{ route: string; file: string }>;
  };
};

export type RunOptions = {
  appDir: string;
  /** Built bootstrap module for `--import` into measured processes. */
  bootstrapPath: string;
  /** Parent output directory. Default: `<appDir>/.next-leak`. */
  outputDir?: string;
  warmupRequests?: number;
  loadRequests?: number;
  connections?: number;
  cycles?: number;
  idleMs?: number;
  /** Old-space cap for each measured process (MB). Default 512. */
  maxOldSpaceMb?: number;
  /**
   * How long each measured process gets to start listening, in milliseconds.
   * Default: `DEFAULT_READY_TIMEOUT_MS`.
   */
  readyTimeoutMs?: number;
  /** Also diff routes with a stable verdict. Default false: diffs are slow. */
  diffAll?: boolean;
  /** Keep the snapshots of routes whose verdict is `stable` or `pressure`. */
  keepSnapshots?: boolean;
  /** Delete the oldest run directories beyond this many when the run ends. */
  keepRuns?: number;
  /** Only measure routes matching these templates or prefixes. */
  routeFilter?: string[];
  /**
   * Measure a route again, with more cycles, when the first pass could not
   * call it. Default true: the run should answer the question it was asked.
   */
  resolveInconclusive?: boolean;
  /**
   * First-pass verdicts worth measuring again. Default: all of them. A CI run
   * narrows it to the verdicts that decide its exit code.
   */
  secondPassFor?: TrendVerdict[];
  /**
   * How many times to measure each route, each from a fresh server. Default 1.
   *
   * Distinct from `cycles`, which watches a single process for longer. The
   * variance that makes a number unpublishable is between processes.
   */
  repeat?: number;
  /**
   * Wall time the low-confidence confirmations may take in all, in ms.
   * Default `DEFAULT_CONFIRM_BUDGET_MS`, no cap; 0 turns them off. A borderline
   * leak is confirmed regardless: that confirmation guards an accusation.
   */
  confirmBudgetMs?: number;
  /**
   * Wall-clock limit, in ms, for measuring routes, counted from the end of the
   * preflight. Undefined means no limit. A pass in progress is never cut; the
   * routes the limit leaves are reported as not selected.
   */
  budgetMs?: number;
  /**
   * Route -> verdict (or status) of a base run, for ordering: a route it
   * flagged or never saw is measured first.
   */
  history?: ReadonlyMap<string, string>;
  /** Route -> `contentHash` of the base run, for the routes that carry one. */
  baseContentHashes?: ReadonlyMap<string, string>;
  /**
   * Node binaries the measured server runs on, checked up front. Several
   * measure each route once per binary; the first is the headline.
   */
  nodeBinaries?: NodeBinary[];
  /**
   * Measure on `next dev` instead of a standalone build. Routes come from the
   * app's source, there is no ISR to drive and no production chunk set to name
   * owners from.
   */
  dev?: boolean;
  /** Extra arguments for `next dev`, e.g. `--webpack`. */
  devArgs?: string[];
  /**
   * A custom server file to run instead of the standalone `server.js`, from
   * the app directory. It must listen on `PORT` and `HOSTNAME`.
   */
  server?: string;
  /**
   * Growth the self-check measured on its planted leak, when one ran before
   * this measurement. Its presence is what lets the report say a `stable`
   * verdict was produced by a harness known to work.
   */
  harnessVerifiedAt?: number;
  /** The self-check's noise estimate and gate, in bytes a cycle. */
  harnessNoise?: { noisePerCycle: number; gatePerCycle: number };
  /** Abort between phases; remaining routes are reported as interrupted. */
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
};

export type RunnerDeps = {
  ritual: typeof runRitual;
  diff: typeof diffSnapshotFiles;
  freePort: () => Promise<number>;
  registry: typeof extractModuleRegistry;
  /** The app's proxy, read from the build or from source. Default: from disk. */
  proxy?: (appDir: string, dev: boolean) => Promise<ProxyInfo | null>;
  /** Source files for the functions in retainer chains. Default: from sourcemaps. */
  locations?: typeof resolveCodeLocations;
  nextVersion: typeof readNextVersion;
  /** Wall clock in ms, for the confirmation budget. Default `Date.now`. */
  now?: () => number;
  /** The container's memory limit in bytes, null when none. Default: what Node reads. */
  memoryLimit?: () => number | null;
  /** Why the disk cannot take another route's snapshots, null when it can. Default: statfs. */
  diskShortfall?: (workDir: string, heapBytes: number) => string | null;
  /**
   * Asks every planned route once before the first pass. Default: starts the
   * server once and sends the requests. Null when it could not.
   */
  preflight?: (input: PreflightInput) => Promise<PreflightAnswer[] | null>;
};

export type ProgressFn = (message: string) => void;

/** Everything a single route measurement needs, resolved once per run. */
export type MeasurementContext = {
  deps: RunnerDeps;
  options: RunOptions;
  target: ValidatedTarget;
  workDir: string;
  routeConfig: RouteConfig;
  registry: Awaited<ReturnType<typeof extractModuleRegistry>>;
  nextVersion: string | null;
  progress: ProgressFn;
  /** Paths the preflight found and validated for routes nothing else named, by route. */
  found?: ReadonlyMap<string, FoundPath>;
  /** What is left of the confirmation budget, spent as the run goes. */
  confirmBudget: { remainingMs: number };
  /** The run's time budget, when one applies. */
  timeBudget?: { endsAtMs: number; minutes: number };
  /**
   * Set under a time budget: whether another route still waits for its first
   * pass (then a pass over a fifth of the budget is put after them), and
   * whether this is the run's only route (then a pass over the time left is
   * measured anyway). With no route waiting, a pass projected over the time
   * left is not run.
   */
  deferSlowPasses?: { othersWaiting: () => boolean; onlyRoute: () => boolean };
  /** Connections a route deferred from its 10-connection retry starts at, by route path. */
  startConnections?: ReadonlyMap<string, number>;
  /** Heap limit (MB) a route deferred from its larger-heap retry starts at, by route path. */
  startHeapMb?: ReadonlyMap<string, number>;
  /** Saves the route's best result so far, before a further pass starts. */
  checkpoint?: (inProgress: RouteReport) => Promise<void>;
};
