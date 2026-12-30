import os from "node:os";
import { HEADROOM_PER_PROCESS_MB, memoryLimitBytes } from "./environment.js";
import { RenderRedirect } from "./render-check.js";
import { LoadError } from "./load.js";
import { effectiveVerdict, resolveCycles, settleCycles, type WarningCode } from "./confidence.js";
import { paceNote, passSecondsAt } from "./eta.js";
import type { DiscoveredRoute } from "./manifests.js";
import { resolveRoutePath } from "./route-config.js";
import { prerenderedPathsFor } from "./route-guidance.js";
import type { NodeBinary } from "./node-binaries.js";
import { HeapExhaustedError, PassDeferred, RITUAL_DEFAULTS, SLOW_ROUTE_CONNECTIONS, type WarmupRate } from "./ritual.js";
import { ACQUITTAL_MAX_GROWTH_MULTIPLE, minGrowthFor, type TrendVerdict } from "./trend.js";
import { isRevalidationDriven, measureRoute, needsPeakCheck, remeasurePeaks } from "./route-measure.js";
import type {
  MeasuredRoute,
  MeasurementContext,
  NodeVersionResult,
  RepetitionSummary,
  RouteReport,
} from "./run-types.js";

/**
 * Milliseconds left in the run's time budget; infinite when it has none.
 *
 * Measured 2026-12-09 with `--quick` on 4 cores: a route took 58-253 s, and a
 * second pass costs about as much again, so a repetition started near the end
 * of the budget would overrun it by minutes.
 */
export function timeLeftMs(context: MeasurementContext): number {
  const budget = context.timeBudget;
  return budget === undefined ? Number.POSITIVE_INFINITY : budget.endsAtMs - clock(context)();
}

/** Whether a repetition projected to take `projectedMs` ends inside the time budget. */
function fitsTimeBudget(context: MeasurementContext, projectedMs: number): boolean {
  return projectedMs <= timeLeftMs(context);
}

/**
 * The route keeps the verdict it has, marked as not confirmed by a repetition
 * the time budget had no room for; `--fail-on` does not act on those.
 */
function unconfirmedFor(report: RouteReport, what: string): RouteReport {
  return report.status === "measured" && report.unconfirmed === undefined
    ? { ...report, unconfirmed: `${what} did not fit in the time budget` }
    : report;
}

function budgetMinutes(context: MeasurementContext): number {
  return context.timeBudget?.minutes ?? 0;
}

/**
 * Under a time budget, the share of it one route's first pass may take while
 * other routes still wait for theirs: one fifth, 6 min of 30. Measured
 * 2026-12-09 with `--ci`: chakra-ui www `/blog/[slug]` took 1271 s of 1402 and
 * left 23 of 26 routes unmeasured, nodejs.org `/[locale]/[...path]` about
 * 1500 s and left 6 of 7, against a mean first pass of 50.5 s (38-85 s) on the
 * 32 routes mui docs measured in 1762 s. A pass over a fifth of the budget is
 * put after the other routes; it runs then if it fits in what is left. The
 * route pays its server start and its warm-up twice.
 */
export const SLOW_FIRST_PASS_SHARE = 1 / 5;

/** Seconds of the budget one first pass may take while other routes wait. */
function slowFirstPassLimitSeconds(context: MeasurementContext): number {
  return budgetMinutes(context) * 60 * SLOW_FIRST_PASS_SHARE;
}

/** Seconds a pass spends idle between and after its cycles. */
function idleSeconds(context: MeasurementContext): number {
  const { options } = context;
  return ((options.cycles ?? RITUAL_DEFAULTS.cycles) * (options.idleMs ?? RITUAL_DEFAULTS.idleMs)) / 1000;
}

/**
 * Whether this first pass may be stopped after its warm-up: a budget, and a
 * first pass. With routes waiting it is put after them; with none waiting (the
 * last route, or a deferred one running after the others) it is not run when
 * it does not fit in what is left.
 */
function mayDeferPass(context: MeasurementContext, suffix: string, nodePath: string | undefined): boolean {
  return (
    context.timeBudget !== undefined &&
    context.deferSlowPasses !== undefined &&
    suffix === "" &&
    nodePath === undefined &&
    context.options.signal?.aborted !== true
  );
}

/**
 * Whether a first pass projected to take `projectedSeconds` is not run now.
 *
 * With routes waiting: over a fifth of the budget, it goes after them. With
 * none waiting there is nothing to go after, and a pass over what is left would
 * end after the budget: supabase www with d425c96 ran 80 minutes on a 30
 * minute budget for the last route, `/blog/[slug]` (3.1 req/s, projected 44
 * min). The run's only route is measured anyway, with one line saying so: a run
 * that measures nothing is worse.
 */
function passIsStopped(context: MeasurementContext, projectedSeconds: number, label: string): boolean {
  const waiting = context.deferSlowPasses;
  if (waiting === undefined) {
    return false;
  }
  if (waiting.othersWaiting()) {
    return projectedSeconds > slowFirstPassLimitSeconds(context);
  }
  const leftMs = timeLeftMs(context);
  if (projectedSeconds * 1000 <= leftMs) {
    return false;
  }
  if (waiting.onlyRoute()) {
    context.progress(
      `${label} is projected to take about ${Math.round(projectedSeconds / 60)} min, longer than the ` +
        `${budgetMinutes(context)} min budget: measuring it anyway, it is the only route`
    );
    return false;
  }
  return true;
}

/**
 * What the ritual asks after the warm-up (and once early in a slow one): the
 * pass projected at the rate the warm-up answered (cycles x requests per cycle
 * / rate, plus the idle time), stopped when `passIsStopped` says so.
 */
function projectAfterWarmup(
  context: MeasurementContext,
  label: string
): (warmup: WarmupRate) => { projectedSeconds: number } | null {
  // The only-route line is said once, not at the early check and again at the end.
  let said = false;
  return (warmup) => {
    const projectedSeconds =
      (warmup.cycles * warmup.loadRequests) / warmup.requestsPerSecond + (warmup.cycles * warmup.idleMs) / 1000;
    const once: MeasurementContext = {
      ...context,
      progress: (message) => {
        if (!said) {
          said = true;
          context.progress(message);
        }
      },
    };
    const stop = passIsStopped(once, projectedSeconds, label);
    return stop ? { projectedSeconds } : null;
  };
}

/**
 * A repetition a run with a time budget left for after every route has had its
 * first pass. Measured 2026-12-09 (`--quick`, 4 cores): on react.dev one route
 * spent ~13 of 17 minutes re-measuring, confirming and settling to refine a
 * `saturating` of +0.07 MB/1000 req, and on the heroui docs `/[lang]/about`
 * spent ~15 of 31 minutes in confirm and settle passes while 38 of 49 routes
 * were never started.
 */
export type PendingRepetition = {
  /** The first step of the chain still to run; confirmation and settling follow it as ever. */
  kind: "peak check" | "re-measurement" | "confirmation";
  reason: string;
  route: DiscoveredRoute;
  requestPath: string;
  index: number;
  label: string;
  /** The first pass, marked `unconfirmed` as a run.json written now must show it. */
  first: MeasuredRoute;
  /** What the first pass took: the projection for confirming it. */
  firstPassMs: number;
};

/** Called instead of running a repetition; the route is reported on its first pass. */
export type DeferRepetition = (pending: PendingRepetition) => void;

const pendingMarker = (kind: PendingRepetition["kind"]): string => `the ${kind} is pending`;

/** Whether a report carries the mark of a repetition queued and not yet run. */
export function isPendingRepetition(report: RouteReport): boolean {
  return report.status === "measured" && report.unconfirmed?.endsWith(" is pending") === true;
}

function defer(
  context: MeasurementContext,
  queue: DeferRepetition,
  pending: Omit<PendingRepetition, "first"> & { first: MeasuredRoute }
): MeasuredRoute {
  const marked: MeasuredRoute = { ...pending.first, unconfirmed: pendingMarker(pending.kind) };
  queue({ ...pending, first: marked });
  context.progress(
    `queued the ${pending.kind} of ${pending.label} (${pending.reason}): ` +
      `every route gets its first pass before any repetition`
  );
  return marked;
}

/**
 * How serious a queued first-pass verdict is, lowest first: a `leak` (its
 * confirmation guards an accusation), then `inconclusive`, then `saturating` or
 * `pressure` growing above the gate the report prints, then the rest.
 */
export function repetitionRank(pending: PendingRepetition, minGrowthPerCycle: number): number {
  const verdict = effectiveVerdict(pending.first);
  if (verdict === "leak") {
    return 0;
  }
  if (verdict === "inconclusive") {
    return 1;
  }
  if (verdict === "saturating" || verdict === "pressure") {
    return pending.first.trend.growthPerCycle > minGrowthPerCycle ? 2 : 3;
  }
  return 4;
}

function withoutUnconfirmed(report: MeasuredRoute): MeasuredRoute {
  const { unconfirmed: _pending, ...rest } = report;
  return rest;
}

/**
 * Runs one queued repetition through the same steps a run without a budget
 * takes after its first pass: re-measure, confirm, settle, each checked against
 * the time left. One whose first step is projected to end after the budget does
 * not start, and the route keeps its first-pass verdict, unconfirmed.
 */
export async function repeatQueued(
  context: MeasurementContext,
  pending: PendingRepetition,
  position: { n: number; total: number }
): Promise<RouteReport> {
  const { route, requestPath, index, label, kind, firstPassMs } = pending;
  const first = withoutUnconfirmed(pending.first);
  const cycles = resolveCycles(context.options.cycles ?? RITUAL_DEFAULTS.cycles);
  const projectedMs = kind === "re-measurement" ? (passSecondsAt(first.timings, cycles) ?? firstPassMs / 1000) * 1000 : firstPassMs;
  if (!fitsTimeBudget(context, projectedMs)) {
    context.progress(
      `not repeating ${route.path} (${position.n}/${position.total} queued): the ${kind} would end after the ` +
        `${budgetMinutes(context)} min time budget — raise --budget, or --all to measure without one`
    );
    return unconfirmedFor(first, `the ${kind}`);
  }
  context.progress(`repeating ${route.path} (${position.n}/${position.total} queued): ${pending.reason}`);
  const started = clock(context)();
  const checked = kind === "peak check" ? await checkPeaks(context, route, requestPath, index, first, "") : first;
  const resolved =
    kind === "confirmation"
      ? first
      : await resolveFurther(context, route, requestPath, index, label, checked, "", undefined, firstPassMs);
  if (isAborted(context)) {
    return resolved;
  }
  return confirmBorderline(context, route, requestPath, index, label, resolved, {
    suffix: "",
    firstPassMs: kind === "confirmation" ? firstPassMs : firstPassMs + (clock(context)() - started),
  });
}

/**
 * Why a route earns a second, longer pass — or null when the first one settles it.
 *
 * `inconclusive` means the evidence does not decide, and the report knows what
 * would: the same route, twice the cycles. Printing that command and stopping
 * asks someone whose pods are restarting to run the tool twice.
 *
 * `saturating` is the same problem wearing a verdict. Its shape requires every
 * cycle to clear the growth gate, so a decelerating curve always ends the
 * window still growing measurably — the bend is real, but where it settles is
 * outside what was measured. A longer window is the only thing that tells a
 * store that runs out from a leak that merely eased off.
 *
 * `pressure` is settled, not undecided: the run observed the peak it is
 * reporting. More cycles would only spend more traffic reaching the same
 * ceiling again.
 */
function reasonToResolve(verdict: TrendVerdict, promotedFrom?: TrendVerdict): string | null {
  switch (verdict) {
    case "inconclusive":
      return "the first pass could not call it";
    case "saturating":
      return "growth was still decelerating when the window ran out";
    case "pressure":
      // The finding is about peaks, but a curve still bending under it is the
      // shape a slow leak and a filling store share. On the vercel/next.js#97938
      // slug route, four cycles read as a bend; sixteen showed a leak.
      return promotedFrom === "saturating"
        ? "growth was still decelerating when the window ran out"
        : null;
    case "leak":
    case "stable":
      return null;
  }
}

/**
 * Measures a route `repeat` times, each from its own server, and judges it on
 * all of them.
 *
 * `resolveInconclusive` already re-measures with more cycles, but extra cycles
 * run inside the same process, so anything that varies with process startup is
 * held fixed across every one of them. The spreads that make a number
 * unpublishable are between processes: three runs of one build on
 * vercel/next.js#84648 peaked at 602, 826 and 875 MB, and a fourth was flat at
 * 39 MB.
 *
 * Each repetition runs the whole per-route measurement, its own inner
 * re-measurement included. Suppressing that would mean the repetitions are not
 * measuring what a normal run measures, so their agreement would say nothing
 * about a normal run.
 *
 * With `queue` (a run with a time budget) the re-measurement or confirmation a
 * first pass earns is handed to it instead of run. `--repeat` above 1 and
 * several `--node` binaries stay inline whatever `queue` is: their repetitions
 * are the measurement the user asked for, not a refinement of a verdict.
 */
export async function measureRepeatedly(
  context: MeasurementContext,
  route: DiscoveredRoute,
  requestPath: string,
  index: number,
  label: string,
  queue?: DeferRepetition
): Promise<RouteReport> {
  const binaries = context.options.nodeBinaries ?? [];
  if (binaries.length > 1) {
    return compareNodeVersions(context, route, requestPath, index, label, binaries);
  }
  const repeat = context.options.repeat ?? 1;
  if (repeat <= 1) {
    const started = clock(context)();
    let queued = false;
    const toQueue: DeferRepetition | undefined =
      queue === undefined
        ? undefined
        : (pending) => {
            queued = true;
            queue(pending);
          };
    const first = await measureWithResolution(context, route, requestPath, index, label, "", undefined, toQueue);
    if (queued) {
      return first;
    }
    return confirmBorderline(context, route, requestPath, index, label, first, {
      suffix: "",
      firstPassMs: clock(context)() - started,
      ...(toQueue !== undefined && { queue: toQueue }),
    });
  }

  const passes: RouteReport[] = [];
  for (let attempt = 1; attempt <= repeat; attempt += 1) {
    if (passes.length > 0) {
      // Every repetition so far, not only the last: a run killed in the
      // fourth of five keeps the three that finished.
      await context.checkpoint?.(aggregateRepetitions(passes));
    }
    context.progress(`repetition ${attempt}/${repeat} of ${label}`);
    const heapMb = passes.map(passHeapMb).find((mb) => mb !== undefined);
    passes.push(
      await measureWithResolution(context, route, requestPath, index, label, `-rep${attempt}`, undefined, undefined, heapMb)
    );
    // A Ctrl+C mid-way keeps what has been measured rather than discarding it;
    // the aggregate then judges the repetitions that actually ran.
    if (context.options.signal?.aborted === true) {
      break;
    }
  }
  return aggregateRepetitions(passes);
}

/**
 * Measures a route once per Node binary and reports the first, with every
 * version's result beside it.
 *
 * Each binary gets the follow-ups a single run on it would: re-measurement of
 * an undecided result and confirmation of a borderline leak. On the
 * vercel/next.js#97938 reproduction (16.3.6) Node 22.23 and Node 24.22 both came
 * out `stable`, one holding about 750 MB and the other under 100, so the
 * comparison records what each held as well as its verdict.
 */
async function compareNodeVersions(
  context: MeasurementContext,
  route: DiscoveredRoute,
  requestPath: string,
  index: number,
  label: string,
  binaries: readonly NodeBinary[]
): Promise<RouteReport> {
  const reports: Array<{ binary: NodeBinary; report: RouteReport }> = [];
  for (const [position, binary] of binaries.entries()) {
    context.progress(`measuring ${label} on Node ${binary.version}`);
    const suffix = `-node${position + 1}`;
    const started = clock(context)();
    const first = await measureWithResolution(
      context,
      route,
      requestPath,
      index,
      label,
      suffix,
      binary.path
    );
    const report = await confirmBorderline(context, route, requestPath, index, label, first, {
      suffix,
      nodePath: binary.path,
      firstPassMs: clock(context)() - started,
    });
    reports.push({ binary, report });
    if (context.options.signal?.aborted === true) {
      break;
    }
  }
  const headline = reports[0]?.report;
  if (headline === undefined) {
    return { route: route.path, status: "failed", reason: "no Node version produced a result" };
  }
  if (headline.status !== "measured") {
    return headline;
  }
  return {
    ...headline,
    nodeVersions: reports.map(({ binary, report }) => nodeVersionResult(binary, report)),
  };
}

function nodeVersionResult(binary: NodeBinary, report: RouteReport): NodeVersionResult {
  if (report.status !== "measured") {
    return { version: binary.version, status: report.status };
  }
  const last = report.memorySamples.at(-1);
  return {
    version: binary.version,
    status: report.status,
    verdict: effectiveVerdict(report),
    growthPer1000Requests: report.growthPer1000Requests,
    ...(last !== undefined && { heldBytes: last.heapUsed + last.external }),
  };
}

/**
 * Default for `confirmBudgetMs`: no run-wide cap.
 *
 * What bounds the cost is the shape of the passes, not a clock: each route gets
 * at most one confirmation and one longer pass to settle a disagreement. A
 * fixed half hour could not hold one slow route: on the vercel/next.js#97938
 * slug route (6.5 req/s) the first pass took 18 minutes, its confirmation 18
 * more, and the 16-cycle pass that settles them needed 15 of the 12 left.
 * `--confirm-budget` puts a cap back for runs that need one.
 */
export const DEFAULT_CONFIRM_BUDGET_MS = Number.POSITIVE_INFINITY;

/**
 * Warnings about this process's sample, which a second process can read
 * differently. Left out on purpose: the `abandon-*` pair describes the load
 * shape, `near-heap-ceiling` meets the same cap next time, `cache-residency`
 * needs a different experiment rather than the same one again, and
 * `repetitions-disagree` was already repeated.
 */
const PROCESS_VARIANCE_WARNINGS: ReadonlySet<WarningCode> = new Set<WarningCode>([
  "unsettled",
  "settle-unverified",
  "load-incomplete",
  "spiky-growth",
  "near-threshold",
  "thin-evidence",
  "warm-up-baseline",
  "first-cycle-step",
  "growth-acquitted",
]);

/** Verdicts a second process can contradict. */
const CONFIRMABLE_VERDICTS: ReadonlySet<TrendVerdict> = new Set<TrendVerdict>([
  "leak",
  "stable",
  "saturating",
]);

/**
 * Growth, in gates, past which a re-measured leak needs no confirmation: the
 * same 8x over which `trend.ts` stops acquitting a series for a flat cycle.
 */
const PLAIN_LEAK_GATE_MULTIPLE = ACQUITTAL_MAX_GROWTH_MULTIPLE;

type Confirmation = { reason: string; budgeted: boolean };

/**
 * Why a single measurement needs a second one from a fresh server, or null.
 *
 * A leak whose growth sits in the noise band is confirmed unconditionally: it
 * is an accusation, and it is the verdict that did not hold between processes.
 * On the vercel/next.js#97938 reproduction (16.3.6, Node 22.23, 300 requests
 * per cycle) one run came out `stable` with high confidence and the next
 * `leak` at +0.50 MB per cycle against a 0.25 MB gate.
 *
 * Any other `leak`, `stable` or `saturating` with a warning about its own
 * sample is confirmed within the run's budget. The same arm gave `stable`,
 * `leak`, `saturating`, `leak` across four runs; checking only the leak side
 * left half of that flip unseen.
 *
 * A leak called by a re-measurement is confirmed too: the first pass could not call it, so no two passes agree on
 * it. A blog route moving 3 MB a cycle either way came out `leak` at 2.2x the
 * gate over 8 cycles, just past `near-threshold`, `pressure` on the next run
 * of the same commit and `stable` over 20. A leak far over the gate is plain
 * without it.
 */
export function confirmationFor(report: RouteReport): Confirmation | null {
  if (report.status !== "measured") {
    return null;
  }
  const verdict = effectiveVerdict(report);
  const codes = report.confidence.warnings.map((warning) => warning.code);
  if (verdict === "leak" && codes.includes("near-threshold")) {
    return { reason: "its growth barely clears the threshold", budgeted: false };
  }
  if (
    verdict === "leak" &&
    report.resolvedWithCycles !== undefined &&
    report.trend.growthPerCycle < minGrowthFor(report.requestsPerCycle) * PLAIN_LEAK_GATE_MULTIPLE
  ) {
    return { reason: "only the re-measurement called it a leak", budgeted: false };
  }
  const variance = codes.filter((code) => PROCESS_VARIANCE_WARNINGS.has(code));
  if (!CONFIRMABLE_VERDICTS.has(verdict) || variance.length === 0) {
    return null;
  }
  return { reason: `low confidence (${variance.join(", ")})`, budgeted: true };
}

/** Whether the run was asked to spend a second pass on this first-pass verdict. */
function earnsSecondPass(context: MeasurementContext, first: RouteReport): boolean {
  const wanted = context.options.secondPassFor;
  return wanted === undefined || (first.status === "measured" && wanted.includes(effectiveVerdict(first)));
}

function clock(context: MeasurementContext): () => number {
  return context.deps.now ?? Date.now;
}

/**
 * Measures a low-confidence verdict once more from a fresh server and judges it
 * on both passes, by the same unanimity rule `--repeat` uses.
 *
 * A budgeted confirmation runs only when the first pass's wall time fits in
 * what is left of the budget, and what it really took is spent from it.
 *
 * A confirmation that fails to measure is a lost bonus, not a finding: the
 * first pass is kept. So is one that was interrupted or ran out of heap before
 * its first cycle, which come back as `skipped`. One that runs out of heap
 * later is the stronger evidence and is what gets reported.
 */
async function confirmBorderline(
  context: MeasurementContext,
  route: DiscoveredRoute,
  requestPath: string,
  index: number,
  label: string,
  first: RouteReport,
  pass: { suffix: string; nodePath?: string; firstPassMs: number; queue?: DeferRepetition }
): Promise<RouteReport> {
  const confirmation = confirmationFor(first);
  if (
    confirmation === null ||
    context.options.resolveInconclusive === false ||
    !earnsSecondPass(context, first) ||
    context.options.signal?.aborted === true
  ) {
    return first;
  }
  if (pass.queue !== undefined && first.status === "measured") {
    return defer(context, pass.queue, {
      kind: "confirmation",
      reason: confirmation.reason,
      route,
      requestPath,
      index,
      label,
      first,
      firstPassMs: pass.firstPassMs,
    });
  }
  const budget = context.confirmBudget;
  if (!fitsTimeBudget(context, pass.firstPassMs)) {
    context.progress(
      `not confirming ${label} (${confirmation.reason}): the confirmation would end after the ` +
        `${budgetMinutes(context)} min time budget — raise --budget, or --all to measure without one`
    );
    return unconfirmedFor(first, "the confirmation");
  }
  if (confirmation.budgeted && pass.firstPassMs > budget.remainingMs) {
    context.progress(
      `not confirming ${label} (${confirmation.reason}): the confirmation budget is spent — ` +
        `raise --confirm-budget to confirm it`
    );
    return first;
  }
  await checkpointFor(context, pass.suffix)?.(first);
  context.progress(
    `confirming ${label} from a fresh server: ${confirmation.reason}` +
      paceNote(pass.firstPassMs / 1000, "— what the first pass took")
  );
  const started = clock(context)();
  const second = await measureWithResolution(
    context,
    route,
    requestPath,
    index,
    label,
    `${pass.suffix}-confirm`,
    pass.nodePath,
    undefined,
    passHeapMb(first)
  );
  if (confirmation.budgeted) {
    budget.remainingMs -= clock(context)() - started;
  }
  if (second.status === "failed" || second.status === "skipped") {
    context.progress(`confirmation of ${label} did not measure — keeping the first pass`);
    return first;
  }
  const judged = aggregateRepetitions([first, second]);
  // Read again: a Ctrl+C during the confirmation must not start a third pass.
  if (isAborted(context) || judged.status !== "measured") {
    return judged;
  }
  if (!disagreed(judged) && !(acquittedGrowth(first) && acquittedGrowth(second))) {
    return judged;
  }
  const { queue: _queue, ...inline } = pass;
  const heapMb = Math.max(...[first, second].map((report) => passHeapMb(report) ?? 0));
  return settleDisagreement(context, route, requestPath, index, label, judged, {
    ...inline,
    ...(heapMb > 0 && { heapMb }),
    why: disagreed(judged)
      ? "the two passes disagreed"
      : "both passes were stable while growing over the threshold",
  });
}

/**
 * The checkpoint a single pass may write, or none.
 *
 * A pass's own result is the route's best only on a plain run. Under
 * `--repeat` or several `--node` binaries it is one of many: saving it would
 * overwrite the repetitions or versions already in hand, so those runs save
 * their aggregate between passes instead.
 */
function checkpointFor(
  context: MeasurementContext,
  suffix: string
): MeasurementContext["checkpoint"] {
  return suffix === "" ? context.checkpoint : undefined;
}

function heapLimitMb(context: MeasurementContext): number {
  return context.options.maxOldSpaceMb ?? RITUAL_DEFAULTS.maxOldSpaceMb;
}

/**
 * Whether the route is measured at a path the running app showed, a case the
 * runner announces with the source of the path before the pass starts.
 */
function pathAnnounced(context: MeasurementContext, route: DiscoveredRoute): boolean {
  return (
    resolveRoutePath(route.path, context.routeConfig) === null &&
    prerenderedPathsFor(context.target.prerender, route.path).length === 0 &&
    context.found?.get(route.path) !== undefined
  );
}

function isAborted(context: MeasurementContext): boolean {
  return context.options.signal?.aborted === true;
}

/**
 * A stable pass that grew above the gate. Two of them agreeing is no more
 * settled than two passes disagreeing: run 2 of the #97938 slug route measured
 * stable twice at 8 cycles, ~0.43 MB a cycle against a 0.25 MB gate.
 */
function acquittedGrowth(report: RouteReport): boolean {
  return (
    report.status === "measured" &&
    effectiveVerdict(report) === "stable" &&
    report.confidence.warnings.some((warning) => warning.code === "growth-acquitted")
  );
}

function disagreed(report: RouteReport): report is MeasuredRoute {
  return (
    report.status === "measured" &&
    report.confidence.warnings.some((warning) => warning.code === "repetitions-disagree")
  );
}

/**
 * The heap a pass was given when it was not the run's own. A later pass over
 * the same route needs it too: at the run's limit an app that did not fit dies
 * again, and that death would be read as the route's.
 */
function passHeapMb(report: RouteReport): number | undefined {
  return report.status === "measured" ? report.maxOldSpaceMb : undefined;
}

/**
 * Measures a route whose two passes disagreed once more, from a fresh server
 * and over four times the base cycles, and reports that pass.
 *
 * The two short passes already contradict each other, so neither gets a vote:
 * the longer look decides, judged as any pass is, warnings and all. On the
 * vercel/next.js#97938 slug route (16.3.6, Node 22) three of five runs ended
 * here at 4 and 8 cycles; the leak showed plainly over 16.
 *
 * It is a budgeted pass. One that does not fit, or does not measure, leaves the
 * disagreement as the honest answer.
 */
async function settleDisagreement(
  context: MeasurementContext,
  route: DiscoveredRoute,
  requestPath: string,
  index: number,
  label: string,
  judged: MeasuredRoute,
  pass: { suffix: string; nodePath?: string; firstPassMs: number; why: string; heapMb?: number }
): Promise<RouteReport> {
  // `judged` is the first pass with the disagreement attached: its timings are
  // the first pass's.
  const base = context.options.cycles ?? RITUAL_DEFAULTS.cycles;
  const cycles = settleCycles(base);
  // At the cycle cap the settling pass would be no longer than a
  // re-measurement already was, and could not outrank it.
  if (cycles <= resolveCycles(base)) {
    return judged;
  }
  const projectedMs = (passSecondsAt(judged.timings, cycles) ?? pass.firstPassMs / 1000) * 1000;
  const budget = context.confirmBudget;
  if (!fitsTimeBudget(context, projectedMs)) {
    context.progress(
      `not settling ${label} over ${cycles} cycles: it would end after the ` +
        `${budgetMinutes(context)} min time budget — raise --budget, or --all to measure without one`
    );
    return unconfirmedFor(judged, "the settling pass");
  }
  if (projectedMs > budget.remainingMs) {
    context.progress(
      `not settling ${label} over ${cycles} cycles: the confirmation budget is spent — ` +
        `raise --confirm-budget to settle it`
    );
    return judged;
  }
  await checkpointFor(context, pass.suffix)?.(judged);
  context.progress(
    `settling ${label} over ${cycles} cycles from a fresh server: ${pass.why}` +
      paceNote(projectedMs / 1000, "at the pace of the first pass")
  );
  const started = clock(context)();
  let settled: RouteReport;
  try {
    settled = await measureChecked(context, route, requestPath, index, {
      cycles,
      dirSuffix: `${pass.suffix}-settle`,
      ...(pass.heapMb !== undefined && { maxOldSpaceMb: pass.heapMb }),
      ...(pass.nodePath !== undefined && { nodePath: pass.nodePath }),
    });
  } catch (cause) {
    if (cause instanceof HeapExhaustedError && cause.evidence.cyclesCompleted === 0) {
      // No cycle finished, so there is nothing to say about growth: the verdict
      // in hand stands.
      context.progress(`settling ${label} ran out of heap before the first cycle finished — keeping the disagreement`);
      return judged;
    }
    if (cause instanceof HeapExhaustedError) {
      // The longer look ran out of heap: stronger than either short pass.
      context.progress(`leak ${label}: ${cause.message}`);
      return diedOfHeap(route, requestPath, cause);
    }
    context.progress(
      `settling ${label} did not measure (${cause instanceof Error ? cause.message : String(cause)}) — ` +
        `keeping the disagreement`
    );
    return judged;
  } finally {
    budget.remainingMs -= clock(context)() - started;
  }
  if (settled.status !== "measured") {
    return settled;
  }
  return {
    ...settled,
    settledBy: { cycles },
    repetitions: [
      ...(judged.repetitions ?? []),
      {
        verdict: effectiveVerdict(settled),
        growthPer1000Requests: (settled.trend.growthPerCycle / settled.requestsPerCycle) * 1000,
      },
    ],
  };
}

/**
 * Combines repeated measurements of one route into the verdict it earned.
 *
 * Unanimity or nothing. Taking the most severe would let one noisy repetition
 * in five accuse a healthy route, and a false accusation is the expensive
 * error; taking the majority would discard exactly the disagreement the
 * repetitions were run to find. When they disagree the honest report is that
 * the measurement did not settle, which is what `inconclusive` means and what
 * already routes to re-measurement and away from issue drafts.
 *
 * A skipped pass took no measurement (a Ctrl+C, a heap gone before the first
 * cycle), so it has no say while another pass did measure. The verdict is then
 * marked unconfirmed: it rests on fewer passes than were asked for.
 */
export function aggregateRepetitions(all: readonly RouteReport[]): RouteReport {
  const ran = all.filter((pass) => pass.status !== "skipped");
  const passes = ran.length === 0 ? all : ran;
  const first = passes[0];
  if (first === undefined) {
    return { route: "", status: "failed", reason: "no repetition produced a result" };
  }
  const measured = passes.filter((pass) => pass.status === "measured");
  // A repetition that failed or died of heap is not a disagreement to average
  // away — the first non-measured outcome is the finding, and it is returned
  // as it stands.
  if (measured.length !== passes.length || measured.length === 0) {
    return passes.find((pass) => pass.status !== "measured") ?? first;
  }

  // The verdict each pass supports, not the one its curve drew: a pass whose
  // audit withdrew a leak did not agree with one that stands.
  const repetitions: RepetitionSummary[] = measured.map((pass) => ({
    verdict: effectiveVerdict(pass),
    growthPer1000Requests: (pass.trend.growthPerCycle / pass.requestsPerCycle) * 1000,
  }));
  const verdicts = [...new Set(repetitions.map((entry) => entry.verdict))];
  const [best] = measured;
  if (best === undefined) {
    return first;
  }
  const winner =
    ran.length === all.length
      ? best
      : { ...best, unconfirmed: `${all.length - ran.length} of ${all.length} repetitions took no measurement` };
  if (verdicts.length === 1) {
    return { ...winner, repetitions };
  }

  const observed = verdicts.join(", ");
  return {
    ...winner,
    repetitions,
    confidence: {
      ...winner.confidence,
      level: "low",
      warnings: [
        ...winner.confidence.warnings,
        {
          code: "repetitions-disagree",
          detail:
            `${repetitions.length} repetitions of this route disagreed (${observed}) — ` +
            `the measurement did not settle, so no single verdict is reported`,
        },
      ],
      supersededVerdict: "inconclusive",
    },
  };
}

/** The first pass of a measurement: the defaults unless it is a repetition or on a chosen Node. */
function firstPass(
  suffix: string,
  nodePath: string | undefined,
  extra: {
    connections?: number;
    maxOldSpaceMb?: number;
    afterWarmup?: (warmup: WarmupRate) => { projectedSeconds: number } | null;
  } = {}
): {
  dirSuffix: string;
  nodePath?: string;
  connections?: number;
  maxOldSpaceMb?: number;
  afterWarmup?: (warmup: WarmupRate) => { projectedSeconds: number } | null;
} | undefined {
  if (
    suffix === "" &&
    nodePath === undefined &&
    extra.connections === undefined &&
    extra.maxOldSpaceMb === undefined &&
    extra.afterWarmup === undefined
  ) {
    return undefined;
  }
  return {
    dirSuffix: suffix,
    ...(nodePath !== undefined && { nodePath }),
    ...(extra.connections !== undefined && { connections: extra.connections }),
    ...(extra.maxOldSpaceMb !== undefined && { maxOldSpaceMb: extra.maxOldSpaceMb }),
    ...(extra.afterWarmup !== undefined && { afterWarmup: extra.afterWarmup }),
  };
}

function diedOfHeap(
  route: DiscoveredRoute,
  requestPath: string,
  cause: HeapExhaustedError
): RouteReport {
  const { evidence } = cause;
  return {
    route: route.path,
    status: cause.limit === "memory" ? "died-of-memory" : "died-of-heap",
    requestPath,
    reason: cause.message,
    memorySamples: evidence.memorySamples,
    peaks: evidence.peaks,
    cyclesCompleted: evidence.cyclesCompleted,
    cyclesRequested: evidence.cyclesRequested,
    requestsPerCycle: evidence.requestsPerCycle,
  };
}

/**
 * What follows a first pass: the re-measurement with more cycles an undecided
 * or still-bending verdict earns. `firstPassMs` is what that pass took, the
 * projection when its timings say nothing. With `queue` the re-measurement is
 * handed over instead of run, and the first pass is returned marked pending.
 */
async function resolveFurther(
  context: MeasurementContext,
  route: DiscoveredRoute,
  requestPath: string,
  index: number,
  label: string,
  first: RouteReport,
  repetitionSuffix: string,
  nodePath: string | undefined,
  firstPassMs: number,
  queue?: DeferRepetition
): Promise<RouteReport> {
  const { progress } = context;
  const reason =
    first.status === "measured"
      ? reasonToResolve(effectiveVerdict(first), first.trend.promotedFrom)
      : null;
  if (
    first.status !== "measured" ||
    context.options.resolveInconclusive === false ||
    reason === null ||
    !earnsSecondPass(context, first)
  ) {
    return first;
  }
  // A Ctrl+C that lands after the first pass must not start a second one:
  // the user asked the run to stop, and an inconclusive result is still a
  // result worth keeping.
  if (context.options.signal?.aborted === true) {
    return first;
  }
  if (queue !== undefined) {
    return defer(context, queue, {
      kind: "re-measurement",
      reason,
      route,
      requestPath,
      index,
      label,
      first,
      firstPassMs,
    });
  }
  const cycles = resolveCycles(context.options.cycles ?? RITUAL_DEFAULTS.cycles);
  const projectedMs = (passSecondsAt(first.timings, cycles) ?? firstPassMs / 1000) * 1000;
  if (!fitsTimeBudget(context, projectedMs)) {
    progress(
      `not re-measuring ${route.path} with ${cycles} cycles (${reason}): it would end after the ` +
        `${budgetMinutes(context)} min time budget — raise --budget, or --all to measure without one`
    );
    return unconfirmedFor(first, "the re-measurement");
  }
  await checkpointFor(context, repetitionSuffix)?.(first);
  progress(
    `re-measuring ${route.path} with ${cycles} cycles: ${reason}` +
      paceNote(passSecondsAt(first.timings, cycles), "at the pace of the first pass")
  );
  const heapMb = passHeapMb(first);
  try {
    return await measureChecked(context, route, requestPath, index, {
      cycles,
      dirSuffix: `${repetitionSuffix}-resolve`,
      ...(heapMb !== undefined && { maxOldSpaceMb: heapMb }),
      ...(nodePath !== undefined && { nodePath }),
    });
  } catch (cause) {
    // The second pass is a bonus, not a bet: losing it (port race lost
    // twice, the app dying under the longer run, an interrupt mid-pass)
    // must not discard the valid measurement already in hand.
    progress(
      `re-measurement of ${route.path} failed (${cause instanceof Error ? cause.message : String(cause)}) — keeping the first pass`
    );
    return first;
  }
}

const PEAK_CHECK_REASON = "its rss peaks were read after a heap snapshot, which raises them";

/**
 * Reads the peaks of an rss `pressure` again without a snapshot in the process
 * (see `needsPeakCheck`). It runs under `--ci` too: it corrects what the pass
 * measured rather than refining it. A check that does not fit or does not
 * measure leaves the verdict unconfirmed.
 */
async function checkPeaks(
  context: MeasurementContext,
  route: DiscoveredRoute,
  requestPath: string,
  index: number,
  report: RouteReport,
  suffix: string,
  nodePath?: string
): Promise<RouteReport> {
  if (!needsPeakCheck(context, report) || context.options.resolveInconclusive === false || isAborted(context)) {
    return report;
  }
  const seconds = passSecondsAt(report.timings, context.options.cycles ?? RITUAL_DEFAULTS.cycles);
  if (!fitsTimeBudget(context, (seconds ?? 0) * 1000)) {
    context.progress(
      `not checking the peaks of ${route.path}: it would end after the ${budgetMinutes(context)} min time budget — ` +
        `raise --budget, or --all to measure without one`
    );
    return unconfirmedFor(report, "the peak check");
  }
  await checkpointFor(context, suffix)?.(report);
  context.progress(
    `measuring the peaks of ${route.path} again in a process with no snapshot: ${PEAK_CHECK_REASON}` +
      paceNote(seconds, "at the pace of the first pass")
  );
  try {
    return await remeasurePeaks(context, route, requestPath, index, report, {
      dirSuffix: `${suffix}-peaks`,
      ...(nodePath !== undefined && { nodePath }),
    });
  } catch (cause) {
    context.progress(
      `the peak check of ${route.path} did not measure (${cause instanceof Error ? cause.message : String(cause)}) — ` +
        `keeping the first pass`
    );
    return { ...report, unconfirmed: "the peak check did not measure" };
  }
}

/** A pass with its rss peaks checked, for every pass that is not queued. */
async function measureChecked(
  context: MeasurementContext,
  route: DiscoveredRoute,
  requestPath: string,
  index: number,
  pass: NonNullable<Parameters<typeof measureRoute>[4]>
): Promise<RouteReport> {
  const report = await measureRoute(context, route, requestPath, index, pass);
  return checkPeaks(context, route, requestPath, index, report, pass.dirSuffix, pass.nodePath);
}

async function measureWithResolution(
  context: MeasurementContext,
  route: DiscoveredRoute,
  requestPath: string,
  index: number,
  label: string,
  repetitionSuffix = "",
  nodePath?: string,
  queue?: DeferRepetition,
  heapMb?: number
): Promise<RouteReport> {
  const { progress } = context;
  const startedMs = clock(context)();
  /** What the attempt in hand took: the projection for repeating it. */
  const elapsedMs = () => clock(context)() - startedMs;
  try {
    const asPath = requestPath === route.path ? "" : ` as ${requestPath}`;
    // A path the running app showed was already announced, with its source, by
    // the line that says where it came from.
    if (!(repetitionSuffix === "" && pathAnnounced(context, route))) {
      progress(`measuring ${label}${asPath}`);
    }
    const deferrable = mayDeferPass(context, repetitionSuffix, nodePath);
    const startAt = repetitionSuffix === "" ? context.startConnections?.get(route.path) : undefined;
    // A route deferred from its larger-heap retry starts at that heap: at the
    // run's it dies again before any sample. So does a later pass over a route
    // whose first one needed it.
    const startHeap = repetitionSuffix === "" ? context.startHeapMb?.get(route.path) : heapMb;
    const first = await measureRoute(
      context,
      route,
      requestPath,
      index,
      firstPass(repetitionSuffix, nodePath, {
        ...(startAt !== undefined && { connections: startAt }),
        ...(startHeap !== undefined && { maxOldSpaceMb: startHeap }),
        ...(deferrable && { afterWarmup: projectAfterWarmup(context, label) }),
      }),
      checkpointFor(context, repetitionSuffix)
    ).catch((cause: unknown) => {
      throw withHeap(cause, startHeap, startAt);
    });
    const firstPassMs = elapsedMs();
    if (queue !== undefined && needsPeakCheck(context, first) && context.options.resolveInconclusive !== false && !isAborted(context)) {
      return defer(context, queue, {
        kind: "peak check",
        reason: PEAK_CHECK_REASON,
        route,
        requestPath,
        index,
        label,
        first,
        firstPassMs,
      });
    }
    const checked = await checkPeaks(context, route, requestPath, index, first, repetitionSuffix, nodePath);
    return await resolveFurther(context, route, requestPath, index, label, checked, repetitionSuffix, nodePath, firstPassMs, queue);
  } catch (cause) {
    if (cause instanceof PassDeferred) {
      throw cause;
    }
    // Already at the larger heap (a deferred run, or a later pass): there is none larger to try.
    const startHeap = repetitionSuffix === "" ? context.startHeapMb?.get(route.path) : heapMb;
    const unmeasured = (why: unknown) =>
      unmeasuredReport(route, requestPath, label, why, progress, isAborted(context), startHeap ?? heapLimitMb(context));
    const deferrable = mayDeferPass(context, repetitionSuffix, nodePath);
    // The slower pass can be the first one to get far enough to run out of
    // heap: cal.com's /event-types timed out at 100 connections (541 of 2000)
    // and died at 512 MB with 10.
    const roomierAfterSlowPass = (slowDeath: unknown) => {
      const slowRoomier = startHeap === undefined ? roomierRetry(context, slowDeath) : null;
      if (slowRoomier === null || !retryFits("the roomier-heap pass")) {
        return unmeasured(slowDeath);
      }
      return measureWithRoomierHeap(context, route, requestPath, index, {
        ...slowRoomier,
        label,
        dirSuffix: `${repetitionSuffix}-slow-roomier`,
        nodePath,
        connections: SLOW_ROUTE_CONNECTIONS,
        deferrable,
      });
    };
    /** A retry that would end after the time budget is not started: the death or failure stands. */
    const retryFits = (what: string): boolean => {
      if (fitsTimeBudget(context, elapsedMs())) {
        return true;
      }
      progress(
        `not starting ${what} for ${label}: it would end after the ${budgetMinutes(context)} min time budget — ` +
          `raise --budget, or --all to measure without one`
      );
      return false;
    };
    const roomier = startHeap === undefined ? roomierRetry(context, cause) : null;
    if (roomier !== null && retryFits("the roomier-heap pass")) {
      return measureWithRoomierHeap(context, route, requestPath, index, {
        ...roomier,
        label,
        dirSuffix: `${repetitionSuffix}-roomier`,
        nodePath,
        deferrable,
      });
    }
    if (roomier !== null || !timedOutUnderLoad(context, cause) || !retryFits("the 10-connection pass")) {
      return unmeasured(withProjection(context, route, requestPath, cause));
    }
    // The same check as after the warm-up, on the rate the load phase managed
    // while it timed out: a pass over the share goes after the other routes.
    if (deferrable) {
      const projectedSeconds = slowPassSeconds(context, cause.result) + idleSeconds(context);
      if (passIsStopped(context, projectedSeconds, label)) {
        throw new PassDeferred(
          cause.result.ok2xx / cause.result.durationSeconds,
          projectedSeconds,
          SLOW_ROUTE_CONNECTIONS,
          startHeap
        );
      }
    }
    progress(
      `${label} timed out under ${RITUAL_DEFAULTS.connections} connections ` +
        `(${cause.result.timeouts} of ${cause.result.sent} requests): measuring it again with ` +
        `${SLOW_ROUTE_CONNECTIONS}`
    );
    return measureChecked(context, route, requestPath, index, {
      dirSuffix: `${repetitionSuffix}-slow`,
      connections: SLOW_ROUTE_CONNECTIONS,
      ...(startHeap !== undefined && { maxOldSpaceMb: startHeap }),
      ...(nodePath !== undefined && { nodePath }),
    }).catch(roomierAfterSlowPass);
  }
}

/**
 * Measures a route that ran out of heap at the run's limit once more with a
 * larger one, and with fewer connections after that if the load then times out.
 *
 * Both happened on cal.com's `/apps`: with 2048 MB it no longer died, and 1052
 * of 5000 requests timed out at 100 connections. A route that runs out of heap
 * again is reported as that death; one whose passes fail any other way was not
 * measured.
 */
async function measureWithRoomierHeap(
  context: MeasurementContext,
  route: DiscoveredRoute,
  requestPath: string,
  index: number,
  retry: {
    label: string;
    roomierMb: number;
    /** The heap the route held before any load, in bytes; null when no sample was taken. */
    baseline: number | null;
    dirSuffix: string;
    nodePath: string | undefined;
    /** Set when the route already timed out at the default: the pass starts there. */
    connections?: number;
    /** Whether the passes are held to the time budget like a first pass (see `mayDeferPass`). */
    deferrable?: boolean;
  }
): Promise<RouteReport> {
  const { progress } = context;
  const { label, roomierMb, dirSuffix, nodePath } = retry;
  const limitMb = RITUAL_DEFAULTS.maxOldSpaceMb;
  progress(
    `${label} ran out of heap at ${limitMb} MB ` +
      (retry.baseline === null ? "before any sample was taken: " : "with a baseline already over half of it: ") +
      `measuring it again with ${roomierMb} MB`
  );
  // Measured 2026-12-10 (heroui docs, 30 min budget): `/[lang]/docs/[[...slug]]`
  // ran its 2048 MB pass, timed out at 100 connections (597 of 2000) and ran
  // 4 cycles of 2000 at 6.2-7.3 req/s with 26 routes waiting: 1272 s. Under a
  // budget these passes are asked after their warm-up like a first pass, and a
  // deferred one starts at this heap (and these connections) after the others.
  const pass = (suffix: string, connections?: number) =>
    measureChecked(context, route, requestPath, index, {
      dirSuffix: `${dirSuffix}${suffix}`,
      maxOldSpaceMb: roomierMb,
      ...(connections !== undefined && { connections }),
      ...(nodePath !== undefined && { nodePath }),
      ...(retry.deferrable === true && { afterWarmup: projectAfterWarmup(context, label) }),
    }).catch((cause: unknown) => {
      throw withHeap(cause, roomierMb, connections);
    });
  try {
    return await pass("", retry.connections).catch((cause: unknown) => {
      if (retry.connections !== undefined || !timedOutUnderLoad(context, cause)) {
        throw cause;
      }
      // The same check as in `measureWithResolution` before the 10-connection pass.
      if (retry.deferrable === true) {
        const projectedSeconds = slowPassSeconds(context, cause.result) + idleSeconds(context);
        if (passIsStopped(context, projectedSeconds, label)) {
          throw new PassDeferred(
            cause.result.ok2xx / cause.result.durationSeconds,
            projectedSeconds,
            SLOW_ROUTE_CONNECTIONS,
            roomierMb
          );
        }
      }
      progress(
        `${label} timed out under ${RITUAL_DEFAULTS.connections} connections ` +
          `(${cause.result.timeouts} of ${cause.result.sent} requests): measuring it again with ` +
          `${SLOW_ROUTE_CONNECTIONS}`
      );
      return pass("-slow", SLOW_ROUTE_CONNECTIONS);
    });
  } catch (cause) {
    if (cause instanceof PassDeferred) {
      throw cause;
    }
    if (cause instanceof HeapExhaustedError && cause.limit === "heap") {
      return unmeasuredReport(route, requestPath, label, cause, progress, isAborted(context), retry.roomierMb);
    }
    // The death at the run's limit is not kept as the finding: with a baseline
    // already over half of that limit it says the app did not fit, not that it
    // leaks. cal.com's /settings/my-account/general died at 512 MB from a
    // 272.2 MB baseline and timed out at 2048 MB (1873 of 2000 requests).
    const why = cause instanceof Error ? cause.message : String(cause);
    const reason =
      `ran out of heap at ${limitMb} MB ` +
      (retry.baseline === null
        ? "before any sample was taken"
        : `with a baseline of ${(retry.baseline / MB).toFixed(1)} MB, already over half of it`) +
      `, and the ${roomierMb} MB pass did not measure (${why}). Neither is a verdict about the route: ` +
      `pass --max-old-space <mb> to match your deployment`;
    progress(`failed ${label}: ${reason}`);
    return { route: route.path, status: "failed", reason };
  }
}

/**
 * A deferral from a pass that runs with a heap or connections of its own
 * carries them, so the route starts there when its turn comes.
 */
function withHeap(cause: unknown, heapMb: number | undefined, connections: number | undefined): unknown {
  if (!(cause instanceof PassDeferred) || heapMb === undefined) {
    return cause;
  }
  return new PassDeferred(cause.requestsPerSecond, cause.projectedSeconds, cause.connections ?? connections, heapMb);
}

/** How many times the run's heap limit a route that could not fit in it is given. */
const ROOMIER_HEAP_FACTOR = 4;

/**
 * The heap limit to measure a route under again after it ran out of heap, or
 * null when the death is the answer.
 *
 * Running out of heap means a leak only when the app had room to begin with.
 * cal.com's `/apps` settles at 270.0 MB before any load, more than half of the
 * default 512 MB, and died in the first cycle with peaks of 393.4 and 422.8 MB;
 * at 2048 MB it is stable (291.5 → 383.1 → 321.2 → 322.4 → 277.9 MB). A limit
 * the user set is the deployment's and is not second-guessed, and the larger
 * one has to fit in the machine with the usual headroom.
 */
function roomierRetry(
  context: MeasurementContext,
  cause: unknown
): { roomierMb: number; baseline: number | null } | null {
  const { options, deps } = context;
  if (
    !(cause instanceof HeapExhaustedError) ||
    cause.limit !== "heap" ||
    options.maxOldSpaceMb !== undefined ||
    options.signal?.aborted === true
  ) {
    return null;
  }
  const limitMb = RITUAL_DEFAULTS.maxOldSpaceMb;
  const baseline = cause.evidence.memorySamples[0]?.heapUsed;
  // With no sample the baseline cannot be known, and a death before the first
  // cycle says the app may not fit: the roomier pass is what finds out.
  if (baseline === undefined ? cause.evidence.cyclesCompleted !== 0 : baseline <= (limitMb * MB) / 2) {
    return null;
  }
  const roomierMb = limitMb * ROOMIER_HEAP_FACTOR;
  const machineBytes = (deps.memoryLimit ?? memoryLimitBytes)() ?? os.totalmem();
  return (roomierMb + HEADROOM_PER_PROCESS_MB) * MB <= machineBytes ? { roomierMb, baseline: baseline ?? null } : null;
}

const MB = 1024 * 1024;

/**
 * Whether a first pass failed only because requests timed out at a concurrency
 * the user did not choose. Error responses are the route's fault and are not
 * retried; a `--connections` the user set is theirs to lower.
 */
function timedOutUnderLoad(context: MeasurementContext, cause: unknown): cause is LoadError {
  return (
    cause instanceof LoadError &&
    cause.result.timeouts > 0 &&
    cause.result.non2xx === 0 &&
    // A pass that already ran at 10 (the ritual started there) has nothing
    // fewer to be retried with.
    (cause.connections === undefined || cause.connections > SLOW_ROUTE_CONNECTIONS) &&
    context.options.connections === undefined &&
    context.routeConfig.abandonAfterMs === undefined &&
    context.options.signal?.aborted !== true &&
    slowPassSeconds(context, cause.result) <= SLOW_PASS_LIMIT_SECONDS
  );
}

/**
 * Adds to the failure of a revalidation-driven route what the 10-connection
 * pass would have cost, when that is the reason it was not started: the
 * 30-minute limit. Fewer connections do not make a render faster (chakra-ui
 * `/blog/[slug]`: 8000 renders at ~10 req/s), so the answer is fewer requests.
 */
export function withProjection(
  context: MeasurementContext,
  route: DiscoveredRoute,
  requestPath: string,
  cause: unknown
): unknown {
  if (
    !(cause instanceof LoadError) ||
    cause.result.timeouts === 0 ||
    cause.result.non2xx !== 0 ||
    context.options.connections !== undefined ||
    !isRevalidationDriven(context, route, requestPath)
  ) {
    return cause;
  }
  const seconds = slowPassSeconds(context, cause.result);
  if (!Number.isFinite(seconds) || seconds <= SLOW_PASS_LIMIT_SECONDS) {
    return cause;
  }
  cause.message =
    `${cause.message}. Measuring it again with ${SLOW_ROUTE_CONNECTIONS} connections was not started: at ` +
    `the pace it answered the pass would take about ${Math.round(seconds / 60)} min, over the ` +
    `${SLOW_PASS_LIMIT_SECONDS / 60} min limit — lower --requests`;
  return cause;
}

/**
 * The longest a slower pass may be expected to load for before it is not worth
 * starting. A route this slow needs a smaller `--requests`, which is the
 * user's call: it changes what the verdict is judged over.
 */
const SLOW_PASS_LIMIT_SECONDS = 30 * 60;

/**
 * How long the load of a whole pass would take at the rate the failed phase
 * answered. Fewer connections do not make a route faster, so the rate it
 * managed while timing out is the best it will do: tailwindcss.com's `/api/og`
 * draws an image in 0.6–1 s and answered 9 of 2000 requests before the rest
 * timed out, which projects to hours.
 */
function slowPassSeconds(context: MeasurementContext, failed: LoadError["result"]): number {
  if (failed.ok2xx === 0 || failed.durationSeconds <= 0) {
    return Number.POSITIVE_INFINITY;
  }
  const { options } = context;
  const requests =
    (options.cycles ?? RITUAL_DEFAULTS.cycles) * (options.loadRequests ?? RITUAL_DEFAULTS.loadRequests);
  return requests / (failed.ok2xx / failed.durationSeconds);
}

/** The report for a route whose first pass threw. */
function unmeasuredReport(
  route: DiscoveredRoute,
  requestPath: string,
  label: string,
  cause: unknown,
  progress: (message: string) => void,
  interrupted: boolean,
  limitMb: number
): RouteReport {
  // Measured on heroui docs: the heap starts at about 371 MB, the run caps it
  // at 512 MB, and `/[lang]/docs/[[...slug]]` was reported `leak` with `ran out
  // of heap after 0 of 4 cycles`; run again it had no sample at all. With no
  // completed cycle there is no growth series, so it is not evidence of a
  // leak, whatever the baseline: the app did not fit in the heap the run gave
  // it. `skipped` carries the reason; there is no status for it.
  if (cause instanceof HeapExhaustedError && cause.limit === "heap" && cause.evidence.cyclesCompleted === 0) {
    const baseline = cause.evidence.memorySamples[0]?.heapUsed;
    const reason =
      `the process ran out of heap at ${limitMb} MB before the first cycle finished, ` +
      (baseline === undefined ? "and no heap sample was taken" : `with a baseline of ${(baseline / MB).toFixed(1)} MB`) +
      `, so there is no growth to judge — not measured. Pass --max-old-space <mb> to match your deployment`;
    progress(`skipping ${label}: ${reason}`);
    return { route: route.path, status: "skipped", reason };
  }
  if (cause instanceof HeapExhaustedError) {
    // Not a failure: the route was measured right up to the point where it
    // stopped fitting, which is the strongest evidence a run can produce.
    progress(`leak ${label}: ${cause.message}`);
    return diedOfHeap(route, requestPath, cause);
  }
  if (cause instanceof LoadError && cause.notAFault !== undefined) {
    // The app turns this request away on purpose (a `redirects()` entry, an
    // i18n or auth redirect, a 401 without a session, a handler with no GET):
    // nothing here to measure as requested, and nothing went wrong.
    progress(`skipping ${label}: ${cause.notAFault}`);
    return { route: route.path, status: "skipped", reason: cause.notAFault };
  }
  if (cause instanceof RenderRedirect) {
    progress(`skipping ${label}: ${cause.message}`);
    return { route: route.path, status: "skipped", reason: cause.message };
  }
  // Ctrl+C reaches the measured process with the tool, so the pass in progress
  // ends with `the measured process exited mid-run`: it was interrupted, not
  // failed, and routes not reached are reported as `interrupted` the same way.
  if (interrupted) {
    progress(`interrupted ${label}`);
    return { route: route.path, status: "skipped", reason: "interrupted" };
  }
  const failure = cause instanceof Error ? cause.message : String(cause);
  progress(`failed ${label}: ${failure}`);
  return { route: route.path, status: "failed", reason: failure };
}
