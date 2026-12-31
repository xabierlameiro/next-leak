import path from "node:path";
import { sharedCulpritNotes } from "./shared-culprit.js";
import type { AbandonOrigin } from "./abandon-load.js";
import type { FindingAttribution } from "./attribution.js";
import { noiseSentence } from "./harness-noise.js";
import { gapCauseOfMany } from "./attribution-gap.js";
import type { HeapSample } from "./control-server.js";
import { classifyTrend, type TrendResult, type TrendVerdict } from "./trend.js";
import { alikeNote, enclosingNote, shownFindings } from "./finding-selection.js";
import { nodeComparisonText } from "./node-comparison.js";
import { stoppedByPreflight } from "./preflight.js";
import { stoppedForSecurityUpgrade } from "./security-stop.js";
import {
  effectiveVerdict,
  resolveCycles,
  warrantsIssueDraft,
  withdrawnByDisagreement,
} from "./confidence.js";
import { assessPeakPressure, describePeakPressure, retainedAfterLoad } from "./peak-pressure.js";
import { pendingTimersText } from "./pending-timers.js";
import { hasPlaceholders, renderConfigSkeleton } from "./route-guidance.js";
import {
  assessUnreclaimedRetention,
  describeUnreclaimedRetention,
} from "./unreclaimed-retention.js";
import type { RouteReport, RunParameters, RunReport } from "./runner.js";
import { terminalSafe } from "./terminal-text.js";

type MeasuredRouteView = Extract<RouteReport, { status: "measured" }>;

const MB = 1024 * 1024;

export const formatMb = (bytes: number): string => `${(bytes / MB).toFixed(1)} MB`;

export const formatGrowth = (bytes: number): string => {
  const sign = bytes >= 0 ? "+" : "";
  return `${sign}${(bytes / MB).toFixed(2)} MB/1000 req`;
};

export const VERDICT_ICON = {
  leak: "✖",
  stable: "✔",
  inconclusive: "?",
  saturating: "~",
  pressure: "▲",
} as const satisfies Record<TrendVerdict, string>;

/**
 * RSS is noisier than the heap, so it needs both a trend and a real size.
 *
 * Not the post-GC gate, which is ~256 KB: that one is calibrated on the
 * quietest reading a process gives. RSS carries allocator arenas and pages not
 * yet returned to the OS, and jitters in megabytes, so judging it against the
 * heap's gate would promote ordinary noise to a note.
 */
const RSS_MIN_GROWTH_PER_CYCLE = 16 * MB;
const RSS_MIN_TOTAL_GROWTH = 64 * MB;

function hasSustainedRssGrowth(rss: readonly number[]): boolean {
  const first = rss[1];
  const last = rss.at(-1);
  if (first === undefined || last === undefined || rss.length < 4) {
    return false;
  }
  // Same shape rule as the heap verdict (warm-up cycle excluded), plus an
  // absolute floor so ordinary jitter never triggers the note.
  return (
    classifyTrend(rss, { minGrowthPerCycle: RSS_MIN_GROWTH_PER_CYCLE }).verdict === "leak" &&
    last - first >= RSS_MIN_TOTAL_GROWTH
  );
}

/**
 * What the RSS note says of the heap, or null when there is no note.
 *
 * An `inconclusive` heap may be growing, and RSS grows with it: there the note
 * needs RSS to climb by itself, over what the heap and external memory add.
 */
function rssNote({ memorySamples, rssPer1000Requests }: MeasuredRouteView, verdict: string): string | null {
  const growth = formatGrowth(rssPer1000Requests);
  if (verdict === "inconclusive") {
    const unexplained = memorySamples.map((sample) => sample.rss - sample.heapUsed - sample.external);
    return hasSustainedRssGrowth(unexplained) ? `RSS grows ${growth}, more than the heap and external memory do` : null;
  }
  if (verdict !== "stable" && verdict !== "saturating" && verdict !== "pressure") {
    return null;
  }
  return hasSustainedRssGrowth(memorySamples.map((sample) => sample.rss)) ? `heap is flat but RSS grows ${growth}` : null;
}

export function ownerLabel(attribution: FindingAttribution): string | null {
  switch (attribution.owner) {
    case "app":
      return `${attribution.source ?? "your code"} (your code)`;
    case "dependency":
      return `${attribution.packageName ?? "a dependency"} (dependency)`;
    case "framework":
      return attribution.packageName === null
        ? "Next.js/runtime internals"
        : `${attribution.packageName} (framework)`;
    case "unattributed":
      return null;
  }
}

/** Says when a route was given a larger heap than the rest of the run, and why. */
function roomierHeapLines(route: MeasuredRouteView, runLimitMb: number): string[] {
  return route.maxOldSpaceMb === undefined
    ? []
    : [
        `      measured with a ${route.maxOldSpaceMb} MB heap limit: at the run's ${runLimitMb} MB it ran ` +
          `out of heap with a baseline already over half of that. Pass --max-old-space ` +
          `${runLimitMb} to hold it to the smaller limit`,
      ];
}

/** Says when a route got less concurrency than the rest of the run, and what that costs. */
function slowRouteLines(route: MeasuredRouteView): string[] {
  if (route.connections !== undefined && route.slowStartRenderMs !== undefined) {
    return [
      `      loaded with ${route.connections} connections: one revalidation-driven render took ` +
        `${route.slowStartRenderMs} ms, so 100 would queue each request past the 10 s request ` +
        `timeout. Retained growth reads the same; peaks under load are lower than they would be ` +
        `at full concurrency`,
    ];
  }
  return route.connections === undefined
    ? []
    : [
        `      loaded with ${route.connections} connections: the run's own setting timed out on ` +
          `this route. Retained growth reads the same; peaks under load are lower than they ` +
          `would be at full concurrency`,
      ];
}

/**
 * Which of Next's two paths served the requests behind the curve.
 *
 * An ISR route whose keys repeat serves its cache unless the load carries the
 * build's own revalidation header, so the header is the difference between a
 * verdict and a flat line that means nothing. But it is not free: Next serves a
 * revalidation request through a different path than a normal one, and a leak
 * that lives on the normal path is invisible there. Measured on the
 * vercel/next.js#99077 reproduction, the `partialPrefetching: true` and `false`
 * builds created 1.95 timers per request each when driven, and 3.80 and 0.99
 * when not. Whichever path ran, the reader has to be told which one.
 */
/** Where the request path came from when the running app showed it, not the config or the build. */
function sourceLines(route: MeasuredRouteView): string[] {
  return route.requestPathFrom === undefined
    ? []
    : [`      measured at ${route.requestPath} (${route.requestPathFrom}): no config or prerender entry named a path for it`];
}

function revalidationLines(route: MeasuredRouteView): string[] {
  if (route.servedFromIsrCache !== true) {
    return [];
  }
  const every =
    route.revalidatedEverySeconds === undefined
      ? "caches each new key on its first request"
      : `revalidates every ${route.revalidatedEverySeconds}s`;
  return route.revalidationDriven === true
    ? [
        `      driven through ISR revalidation (${every}; without it the load would ` +
          `serve the cache) — this is Next's revalidation path, so a leak that only ` +
          `happens on the path your users take is not in this number`,
      ]
    : [
        `      not driven (${every}), because every request asks for a key this route ` +
          `has never cached — the load reached the renderer through the path your ` +
          `users take`,
      ];
}

/**
 * What a bending curve means, and what a growing cache does to a verdict.
 *
 * Both lines answer the same question from opposite sides: how much of this
 * growth is the route storing what it was asked to store. A `use cache` route
 * driven with a fresh key per request measured +603 MB/1000 requests on
 * Next 16.3.3, all of it the cache; the same route with the payload removed
 * measured +88 MB. Without saying so, the first number reads as a leak.
 */
/**
 * What repeated measurements of this route came out as.
 *
 * Printed even when every repetition agreed, because agreeing on the verdict
 * is not agreeing on the number: vercel/next.js#97424 produced the same
 * verdict across runs whose retained-per-render differed by 2.5×. Publishing
 * the midpoint of that as a measurement is the error this exists to prevent.
 */
function agreementText(count: number, verdicts: readonly string[]): string {
  return verdicts.length === 1
    ? `all ${count} agreed on ${verdicts[0]}`
    : `they disagreed (${verdicts.join(", ")}), so no single verdict is reported`;
}

/** "the first two disagreed (stable, leak); a 16-cycle pass decided: leak" */
function settledText(
  repetitions: NonNullable<MeasuredRouteView["repetitions"]>,
  cycles: number
): string {
  const short = repetitions.slice(0, -1).map((entry) => entry.verdict);
  const decided = repetitions.at(-1)?.verdict ?? "inconclusive";
  const distinct = [...new Set(short)];
  const firstPasses =
    distinct.length === 1
      ? `the first ${short.length} were ${distinct[0]} while growing over the threshold`
      : `the first ${short.length} disagreed (${short.join(", ")})`;
  return `${firstPasses}; a ${cycles}-cycle pass decided: ${decided}`;
}

function repetitionLines(route: MeasuredRouteView): string[] {
  const repetitions = route.repetitions;
  if (repetitions === undefined || repetitions.length < 2) {
    return [];
  }
  const rates = repetitions.map((entry) => entry.growthPer1000Requests);
  const low = Math.min(...rates);
  const high = Math.max(...rates);
  const verdicts = [...new Set(repetitions.map((entry) => entry.verdict))];
  const agreement =
    route.settledBy === undefined
      ? agreementText(repetitions.length, verdicts)
      : settledText(repetitions, route.settledBy.cycles);
  const range = `${low >= 0 ? "+" : ""}${(low / MB).toFixed(2)} to ${formatGrowth(high)}`;
  return [`      across ${repetitions.length} repetitions: ${range} — ${agreement}`];
}

function nodeVersionLines(route: MeasuredRouteView): string[] {
  const text = nodeComparisonText(route.nodeVersions);
  return text === null ? [] : [`      ${text}`];
}

function cacheLines(route: MeasuredRouteView, minGrowthPerCycle: number): string[] {
  const lines: string[] = [];
  if (route.trend.verdict === "saturating") {
    // Measured: react.dev `saturating` at +0.07 MB/cycle, nodejs.org three at
    // +0.11..+0.12, supabase www five at +0.08..+0.31, while the footer prints
    // the minimum growth a cycle must retain. Without this a reader cannot
    // tell those do not count.
    const underGate =
      route.trend.growthPerCycle < minGrowthPerCycle
        ? ` (${(route.trend.growthPerCycle / MB).toFixed(2)} MB/cycle, under the ` +
          `${(minGrowthPerCycle / 1024).toFixed(0)} KiB/cycle growth gate this run measures against)`
        : "";
    lines.push(
      `      growth is decelerating, not linear${underGate} — the shape of a bounded store ` +
        `filling up rather than memory going missing`
    );
  }
  if (route.trend.cacheDriven === true && route.trend.growthPerCycle > 0) {
    lines.push(
      `      the load served keys this route had never cached, so some of this ` +
        `growth is cache residency; bound it with {n%N} in next-leak.config.json`
    );
    // On an ISR route the same advice buys a different measurement, not a
    // cleaner one: a bounded key set is served from the cache, so the run
    // drives revalidation to reach the renderer at all and lands on Next's
    // revalidation path. Measured on the vercel/next.js#99077 reproduction,
    // two builds retaining 7x apart came out at +1809.97 and +1815.05
    // MB/1000 req that way, and at +2.34 and +343.05 undriven.
    if (route.servedFromIsrCache === true) {
      lines.push(
        `      on this route {n%N} does not isolate that: a bounded key set is ` +
          `served from the ISR cache, so the run would drive revalidation and ` +
          `measure a different path. Compare the two runs rather than trusting ` +
          `either number alone`
      );
    }
  }
  return lines;
}

/**
 * Why a verdict sits next to a growth rate that does not support it.
 *
 * A `pressure` route is judged on what it reached while serving, not on its
 * post-GC curve. Printing the headline without this line would read as the
 * tool contradicting itself, and the reader would trust the number they
 * recognise over the verdict they do not.
 *
 * The curve under it is one of two shapes, and the line has to name the right
 * one. Promoted from `stable`, nothing was retained. Promoted from
 * `saturating`, something was and it levelled off: measured on the
 * vercel/next.js#100492 reproduction, 2026-11-23, external memory went
 * 5 → 337 MB across four cycles and the report said nothing was retained.
 */
function pressureLines(verdict: TrendVerdict, trend: TrendResult): string[] {
  if (verdict !== "pressure") {
    return [];
  }
  const curve =
    trend.promotedFrom === "saturating"
      ? `what it retains between cycles grows by less each time and is levelling ` +
        `off, so the rate above is not the finding: this `
      : `nothing was retained between cycles, so the rate above is flat: this `;
  return [
    `      ${curve}verdict is about what the process reached while serving, which every ` +
      `sample here hides behind a forced GC that production never runs`,
  ];
}

/**
 * Which early-disconnect experiment ran. The counters below say what the cuts
 * hit; this says what they were aiming at, and the two origins aim at
 * different leaks — mid-stream teardown against a client that was never there
 * at all.
 */
export function abandonText(abandon: { afterMs: number; from: AbandonOrigin }): string {
  return abandon.from === "request"
    ? `cut ${abandon.afterMs}ms after the request was sent, so the client is gone before the response starts`
    : `cut ${abandon.afterMs}ms after the first byte, so the cut lands mid-stream`;
}

function abandonLines(route: MeasuredRouteView): string[] {
  return route.abandon === undefined ? [] : [`      ${abandonText(route.abandon)}`];
}

/**
 * The method, when it was not GET. A curve belongs to the handler that
 * produced it, and a route can export several: without this line the report
 * reads as a measurement of the one a browser would have reached.
 */
function methodLines(route: MeasuredRouteView): string[] {
  return route.method === undefined
    ? []
    : [`      requested with ${route.method}, as "requests" sets it in next-leak.config.json`];
}

function confidenceLines(route: MeasuredRouteView): string[] {
  const lines: string[] = [];
  // What the instrument thinks of its own reading. Silence here would be the
  // worst outcome: confident numbers from a measurement that did not hold.
  //
  // Withheld when repetitions are what withdrew the verdict: this sentence
  // describes the audit, and saying it of a disagreement contradicts the
  // repetition line above and the warning below, both of which already name the
  // disagreement and list the verdicts it produced.
  if (
    route.confidence.supersededVerdict !== undefined &&
    !withdrawnByDisagreement(route.confidence)
  ) {
    lines.push(
      `      measured ${route.trend.verdict}, withdrawn: the run did not observe ` +
        `what that verdict needs`
    );
  }
  for (const warning of route.confidence.warnings) {
    lines.push(`      ⚠ low confidence: ${warning.detail}`);
  }
  return lines;
}

function memorySourceLines(route: MeasuredRouteView, verdict: string): string[] {
  const lines: string[] = [];
  // When the verdict came from external memory the heap curve above looks
  // innocent; say which memory is actually growing.
  if (route.trend.source === "external" && verdict !== "stable") {
    const externalCurve = route.memorySamples
      .map((sample) => formatMb(sample.external))
      .join(" → ");
    lines.push(
      `      verdict comes from EXTERNAL memory (buffers, streams, fetch bodies), ` +
        `not the JS heap: external ${externalCurve}`
    );
  }
  // A flat heap with climbing RSS is a different diagnosis (allocator,
  // external buffers, fragmentation) — but only when RSS actually trends
  // upward. A first attempt used the per-1000-request rate alone and fired
  // on 5 MB of ordinary jitter during short runs.
  // `pressure` belongs here too, and for the same reason: its heap is flat by
  // definition, so the RSS curve is the only thing in the report that shows
  // where the memory went. `saturating` too: its heap levels off, so RSS that
  // keeps climbing is not the bounded store the verdict describes.
  const note = rssNote(route, verdict);
  if (note !== null) {
    const rssCurve = route.memorySamples.map((sample) => formatMb(sample.rss)).join(" → ");
    lines.push(
      `      note: ${note} — ` +
        `not a JS-heap leak (allocator, external buffers or fragmentation): RSS ${rssCurve}`
    );
  }
  return lines;
}

/** What a finding block reads: a measured route, or a pair given to `analyze`. */
export type FindingView = Pick<MeasuredRouteView, "diff" | "attribution" | "signatures">;

function diffFindingLines(route: FindingView): string[] {
  if (route.diff === null) {
    return [];
  }
  return shownFindings(route.diff).slice(0, 3).map(({ finding, index, enclosing }) => {
    const size = `${formatMb(finding.retainedBytes)}${alikeNote(finding)}`;
    const attribution = route.attribution?.findings[index];
    const owner = attribution === undefined ? null : ownerLabel(attribution);
    const detail = owner ?? (finding.retainerChain === "" ? "" : finding.retainerChain);
    return `      ↳ ${finding.kind} [${finding.nodeType}] ${finding.name} ${size}${
      detail === "" ? "" : ` — ${detail}`
    }${enclosingNote(enclosing)}`;
  });
}

export function findingLines(route: FindingView): string[] {
  const lines: string[] = [];
  const culprit = route.attribution === null ? null : ownerLabel(route.attribution.route);
  if (culprit !== null) {
    lines.push(`      culprit: ${culprit}`);
  }
  lines.push(...diffFindingLines(route));
  const timers = pendingTimersText(route.diff);
  if (timers !== null) {
    lines.push(`      note: ${timers}`);
  }
  for (const signature of route.signatures) {
    const flag = signature.historical ? " (historical)" : "";
    lines.push(`      ⚠ known cause${flag}: ${signature.title} — ${signature.issue}`);
  }
  return lines;
}

/**
 * The peak is reported next to the verdict, never inside it: retention and
 * peak are different questions, and a process can be honestly `stable` and
 * still be OOM-killed for what it reached.
 */
function peakPressureLines(route: MeasuredRouteView, parameters: RunParameters): string[] {
  const retained = retainedAfterLoad(route.memorySamples);
  if (retained === undefined) {
    return [];
  }
  const pressure = assessPeakPressure({
    peaks: route.peaks,
    ...retained,
    maxOldSpaceMb: route.maxOldSpaceMb ?? parameters.maxOldSpaceMb,
  });
  return pressure === null ? [] : [`      ▲ peak pressure: ${describePeakPressure(pressure)}`];
}

/**
 * Memory held before collection is a third question again — not what survives
 * a GC, and not what the process reached under load, but what it is sitting on
 * between collections. Reported next to the verdict for the same reason.
 */
function unreclaimedLines(route: MeasuredRouteView, verdict: TrendVerdict): string[] {
  const retention = assessUnreclaimedRetention({
    unreclaimedSamples: route.unreclaimedSamples,
    memorySamples: route.memorySamples,
    verdict,
    verdictIsWellSupported: warrantsIssueDraft(route),
  });
  return retention === null
    ? []
    : [`      ▲ unreclaimed: ${describeUnreclaimedRetention(retention)}`];
}

/**
 * Why a route failed when Next stopped its server for a security upgrade.
 *
 * Each route runs on a fresh server, and each successful start consumes the
 * retry receipt, so an affected version run under an agent fails every other
 * route. Measured on the vercel/next.js#99983 reproduction on 16.4.0 under
 * `next dev`, 2026-11-25: `/` failed, `/dynamic` measured, `/` failed again.
 */
function securityStopLines(reason: string): string[] {
  if (!stoppedForSecurityUpgrade(reason)) {
    return [];
  }
  return [
    `      Next stopped this server to recommend a security upgrade: it does this when it`,
    `      detects an AI agent and the installed version has an advisory, and lets the next`,
    `      start through — re-run the routes that failed (--routes), or upgrade Next`,
  ];
}

/** What follows a verdict whose confirming repetition did not run. */
export function unconfirmedSuffix(route: { unconfirmed?: string | undefined }): string {
  return route.unconfirmed === undefined ? "" : ` unconfirmed: ${route.unconfirmed}`;
}

function routeLines(route: RouteReport, parameters: RunParameters): string[] {
  if (route.status === "skipped") {
    return [`  – ${route.route}  skipped: ${route.reason}`];
  }
  if (route.status === "failed") {
    return [`  ✖ ${route.route}  failed: ${route.reason}`, ...securityStopLines(route.reason)];
  }
  // Deliberately not `stable`: the load could not have exercised this route, so
  // the flat curve it would have produced says nothing about the app.
  if (route.status === "not-exercised") {
    return [`  – ${route.route}  not exercised: ${route.reason}`];
  }
  // Counted in the coverage line instead: at hundreds of routes a line each
  // would bury the ones that were measured.
  if (route.status === "not-selected") {
    return [];
  }
  // A process that could not survive its own load leaked, and says so with the
  // same word as any other leak. The curve is shown truncated because it is:
  // what makes this a verdict is the death, not the slope.
  if (route.status === "died-of-heap" || route.status === "died-of-memory") {
    const curve = route.memorySamples.map((sample) => formatMb(sample.heapUsed)).join(" → ");
    const death = route.status === "died-of-heap" ? "ran out of heap" : "killed for memory";
    return [
      `  ${VERDICT_ICON.leak} ${route.route}  leak  (${death} after ` +
        `${route.cyclesCompleted} of ${route.cyclesRequested} cycles)` +
        (curve === "" ? "" : `  heap ${curve}`),
      `      ${route.reason}`,
    ];
  }

  const verdict = effectiveVerdict(route);
  const curve = route.samples.map(formatMb).join(" → ");
  // A verdict the run had to go back for is not the same claim as one it got
  // first time; saying so is the difference between a number and its provenance.
  const resolved =
    route.resolvedWithCycles === undefined
      ? ""
      : `  (resolved at ${route.resolvedWithCycles} cycles)`;
  return [
    `  ${VERDICT_ICON[verdict]} ${route.route}  ${verdict}${unconfirmedSuffix(route)}  (${formatGrowth(
      route.growthPer1000Requests
    )})  heap ${curve}${resolved}`,
    ...repetitionLines(route),
    ...nodeVersionLines(route),
    ...slowRouteLines(route),
    ...roomierHeapLines(route, parameters.maxOldSpaceMb),
    ...sourceLines(route),
    ...revalidationLines(route),
    ...cacheLines(route, parameters.minGrowthPerCycle),
    ...pressureLines(verdict, route.trend),
    ...methodLines(route),
    ...abandonLines(route),
    ...confidenceLines(route),
    ...memorySourceLines(route, verdict),
    ...peakPressureLines(route, parameters),
    ...unreclaimedLines(route, verdict),
    ...findingLines(route),
  ];
}

/** Renders the terminal report. Pure: no I/O, no colors, stable output. */
/**
 * The config that would measure the routes this run had to skip.
 *
 * Naming a file and leaving the reader to work out its shape is the difference
 * between a run they fix in ten seconds and one they abandon. Values come from
 * the build's own prerendered paths where it knows them, so the fragment often
 * needs no editing at all.
 */
function skippedGuidanceLines(report: RunReport): string[] {
  const needConfig = report.routes
    .filter((route) => route.status === "skipped" && route.reason.includes("sample params"))
    .map((route) => route.route);
  const skeleton = renderConfigSkeleton(needConfig, report.prerender);
  if (skeleton === null) {
    return [];
  }
  const editing = hasPlaceholders(skeleton)
    ? ` Replace each ${"REPLACE-ME"} with the shape of a value that exists in ` +
      `your app, and keep the \`-{n}\` after it: a fixed value measures one ` +
      `cache entry and reads as flat whatever the route retains.`
    : ` The shapes come from paths your build already prerendered; \`{n}\` makes ` +
      `every request use a different one, because reusing a prerendered value ` +
      `serves the warm cache and reads as flat whatever the route retains. Use ` +
      `\`{n%200}\` instead to revisit a fixed set of 200 keys, and drop the marker ` +
      `only if the app 404s on params it never prerendered.`;
  return [
    "",
    `${needConfig.length} route(s) need sample params. Write this to ` +
      `next-leak.config.json in the app directory:${editing}`,
    ...skeleton.split("\n").map((line) => `  ${line}`),
  ];
}

/**
 * How much of the app the run actually covered.
 *
 * A listing of six routes where four were skipped reads, at a glance, like an
 * app that was measured. It was not, and the difference between "your app is
 * fine" and "we looked at a third of it" is the whole value of the number.
 */
export function coverageLine(report: RunReport): string {
  const total = report.routes.length;
  // A route that died of heap was measured: it produced a verdict, and the
  // summary must not tell the reader nothing was measured on the same screen
  // where the verdict says `leak`.
  const measured = report.routes.filter(
    (route) =>
      route.status === "measured" || route.status === "died-of-heap" || route.status === "died-of-memory"
  ).length;
  if (measured === total) {
    return `measured all ${total} discovered route(s)`;
  }
  const breakdown = (["skipped", "not-exercised", "failed", "not-selected"] as const)
    .map((status) => ({
      status,
      count: report.routes.filter((route) => route.status === status).length,
    }))
    .filter((entry) => entry.count > 0)
    .map((entry) => `${entry.count} ${entry.status.replace("-", " ")}`)
    .join(", ");
  // Routes the run chose not to reach are not a failure to measure them, and
  // the way to get a verdict for them is a flag, so the line says which.
  const budget = report.routes.some((route) => route.status === "not-selected")
    ? " (budget): --all measures them"
    : "";
  return `measured ${measured} of ${total} discovered route(s) — ${breakdown}${budget}; the rest is not a verdict about your app`;
}

/**
 * Routes that were measured but could not be attributed, and why.
 *
 * A verdict with no named retainer reads as a thin finding rather than a
 * missing one, so the count goes next to the coverage line: those routes have
 * a verdict, and the part that says what holds the memory is absent for a
 * reason worth acting on.
 */
function attributionGapLine(report: RunReport): string[] {
  const gaps = report.routes.filter(
    (route) => route.status === "measured" && route.attributionGap !== undefined
  );
  if (gaps.length === 0) {
    return [];
  }
  const names = gaps.map((route) => route.route).join(", ");
  // Different failures, and the difference tells the reader what to try
  // next: an unreadable snapshot is on disk and too big to parse, a missing
  // one was never written because the process would not hand it over, and an
  // interrupted run left both on disk for a later diff.
  const cause = gapCauseOfMany(
    gaps.flatMap((route) =>
      route.status === "measured" && route.attributionGap !== undefined
        ? [route.attributionGap.reason]
        : []
    )
  );
  return [
    `${gaps.length} route(s) finished without attribution because ${cause} ` +
      `(${names}) — the verdicts stand, what retains the memory is unnamed`,
  ];
}

/**
 * What vouched for the instrument, on the runs where it matters.
 *
 * A page of `stable` verdicts is the one output that reads the same whether
 * the app is healthy or the measurement never worked, so the absence of a
 * control is worth saying there. The control itself is reported on every run,
 * under leaks included — it was paid for, and a reader deciding how much to
 * trust a run should not have to infer whether it happened. What it is worth
 * is a separate question, which is why the line says what it establishes.
 */
function harnessLine(report: RunReport): string[] {
  const measured = report.routes.filter((route) => route.status === "measured");
  if (report.harness.verified) {
    const rate = formatGrowth(report.harness.growthPer1000Requests);
    // What a positive control establishes is sensitivity, not accuracy: it
    // says the instrument moves when memory is retained, and says nothing
    // about whether the figures above are the right size. Measured on the
    // #99077 reproduction 2026-09-23, the seal printed next to a route
    // reported at +1969 MB/1000 req that retained 0.55 MiB/req — both true of
    // the same run. A reader who takes the seal for a warranty on the numbers
    // beside it carries that error into someone else's tracker.
    const { noisePerCycle, gatePerCycle } = report.harness;
    return [
      `harness detected a planted leak this session at ${rate} — it can see ` +
        `retention here; that is not a check on the figures above`,
      ...(noisePerCycle !== undefined && gatePerCycle !== undefined
        ? [noiseSentence(noisePerCycle, gatePerCycle)]
        : []),
    ];
  }
  const allStable = measured.length > 0 && measured.every((route) => effectiveVerdict(route) === "stable");
  if (!allStable) {
    return [];
  }
  return [
    "nothing verified the harness this session — a flat curve reads the same " +
      "whether nothing leaks or nothing was measured; --self-check plants a leak and proves it",
  ];
}

const STOPPED_ROUTES_SHOWN = 3;

/**
 * The console report of a run the preflight stopped because no route answers.
 * Measured 2026-12-09 on lobe-chat without KEY_VAULTS_SECRET: the cause was
 * printed once, then 34 lines repeated its ~400 characters, a `judged over`
 * line for a run that judged nothing and a sample-params block for routes that
 * would not answer either way. The causes are already printed above; this is
 * how many routes each one covers. run.json and the reports keep every route.
 */
function stoppedLines(report: RunReport): string[] {
  const groups = new Map<string, string[]>();
  for (const route of report.routes) {
    if (route.status === "failed" || (route.status === "skipped" && route.reason.startsWith("the route "))) {
      // Redirects differ only by the query they carry: group them by the rest.
      const key = route.reason.replace(/"[^"]*"/g, "");
      groups.set(key, [...(groups.get(key) ?? []), route.route]);
    }
  }
  const lines = [...groups.values()]
    .sort((a, b) => b.length - a.length)
    .map(
      (routes) =>
        `${routes.length === 1 ? "1 route" : `${routes.length} routes`} (${routes.slice(0, STOPPED_ROUTES_SHOWN).join(", ")}` +
        `${routes.length > STOPPED_ROUTES_SHOWN ? ", …" : ""}): the cause is printed above`
    );
  return [
    `next-leak — ${report.appDir}${report.server === "dev" ? " · next dev" : ""}`,
    "",
    "no route answers 2xx, so nothing was measured",
    ...lines,
    "",
    coverageLine(report),
    `snapshots and run.json: ${report.workDir}`,
    `report: ${report.bundle.htmlReport}`,
  ];
}

/** `#97938` from an issue URL. */
export const causeNumber = (issue: string): string => `#${issue.slice(issue.lastIndexOf("/") + 1)}`;

/** "fixed in 16.3.5" or "open upstream". */
export const causeState = (cause: { fixedIn: string | null }): string =>
  cause.fixedIn === null ? "open upstream" : "fixed in " + cause.fixedIn;

/**
 * The heading of the known causes in range, or null when there are none to
 * list: context for the console and the Markdown report, never a finding.
 */
export function knownCausesHeading(report: RunReport): string | null {
  const causes = report.knownCausesInRange ?? [];
  const version = report.environment.nextVersion;
  return causes.length === 0 || version === null
    ? null
    : `Next ${version} is in the range of known causes this run did not observe:`;
}

function knownCauseLines(report: RunReport): string[] {
  const heading = knownCausesHeading(report);
  if (heading === null) {
    return [];
  }
  return [
    "",
    heading,
    ...(report.knownCausesInRange ?? []).map(
      (cause) => `  ${causeNumber(cause.issue)} ${cause.title} — ${cause.trigger}; ${causeState(cause)}`
    ),
  ];
}

export function formatReport(report: RunReport): string {
  if (stoppedByPreflight.has(report)) {
    return terminalSafe(stoppedLines(report).join("\n"));
  }
  const lines = [
    `next-leak — ${report.appDir}${report.server === "dev" ? " · next dev" : ""}`,
    ...(report.server === "dev"
      ? [
          `  measured on next dev: owners come from the sourcemaps of the dev server's chunks`,
        ]
      : []),
    "",
  ];
  for (const route of report.routes) {
    lines.push(...routeLines(route, report.parameters));
  }
  lines.push(...skippedGuidanceLines(report));
  const shared = sharedCulpritNotes(report);
  if (shared.length > 0) {
    lines.push("", ...shared.map((note) => `note: ${note}`));
  }
  // A verdict whose gate is not printed cannot be reproduced: the same route
  // judged against a different threshold is a different measurement.
  const { minGrowthPerCycle, loadRequests, cycles, maxOldSpaceMb } = report.parameters;
  // Routes that needed a second pass were judged over more cycles than the run
  // asked for; a footer quoting only the run's figure describes neither.
  const resolvedCycles = [
    ...new Set(
      report.routes.flatMap((route) =>
        route.status === "measured" && route.resolvedWithCycles !== undefined
          ? [route.resolvedWithCycles]
          : []
      )
    ),
  ].sort((a, b) => a - b);
  const cyclesLabel =
    resolvedCycles.length === 0
      ? `${cycles} cycles`
      : `${cycles} cycles (${resolvedCycles.join(", ")} where resolved)`;
  lines.push(
    ...knownCauseLines(report),
    "",
    coverageLine(report),
    ...attributionGapLine(report),
    ...harnessLine(report)
  );
  lines.push(
    `judged over ${cyclesLabel} × ${loadRequests} requests, growth gate ` +
      `${(minGrowthPerCycle / 1024).toFixed(0)} KiB/cycle ` +
      `(${formatGrowth((minGrowthPerCycle / loadRequests) * 1000)}), heap cap ${maxOldSpaceMb} MB`,
    `snapshots and run.json: ${report.workDir}`,
    `report: ${report.bundle.htmlReport}`,
    ...report.bundle.issues.map((issue) => `issue draft (${issue.route}): ${issue.file}`)
  );

  const inconclusive = report.routes.filter(
    (route) => route.status === "measured" && effectiveVerdict(route) === "inconclusive"
  );
  if (inconclusive.length > 0) {
    const routeList = inconclusive.map((route) => route.route).join(",");
    const moreCycles = resolveCycles(report.parameters.cycles);
    const server = report.customServer === undefined ? "" : ` --server ${path.join(report.appDir, report.customServer)}`;
    lines.push(
      "",
      "hint: inconclusive means sustained sub-threshold growth — measure longer to resolve it:",
      `  next-leak ${report.server === "dev" ? "dev " : ""}${report.appDir}` +
        `${server} --routes ${routeList} --cycles ${moreCycles}`
    );
  }
  return terminalSafe(lines.join("\n"));
}
