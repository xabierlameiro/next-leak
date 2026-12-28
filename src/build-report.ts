import {
  isAttributionGap,
  type BuildAttribution,
  type BuildAttributionGap,
} from "./build-attribution.js";
import type { BuildRunResult, TreeSample } from "./build-run.js";
import { stoppedForSecurityUpgrade } from "./security-stop.js";
import { terminalSafe } from "./terminal-text.js";

const MB = 1024 * 1024;

const mb = (bytes: number): string => `${(bytes / MB).toFixed(1)} MB`;

/**
 * Per-page retention is a small number that carries the whole finding — the
 * difference between 0.97 and 1.0 MB per page is 75 MB over a 2500-page site,
 * so it gets a decimal place the gigabyte-scale figures do not need.
 */
const mbPrecise = (bytes: number): string => `${(bytes / MB).toFixed(2)} MB`;

const VERDICT_ICON: Record<string, string> = {
  leak: "✖",
  stable: "✔",
  inconclusive: "?",
};

function curveLine(levels: readonly number[]): string {
  return levels.map((level) => mb(level)).join(" → ");
}

function growthLine(result: BuildRunResult): string {
  const perPage =
    result.retentionPerPageBytes === null
      ? ""
      : `  (${mbPrecise(result.retentionPerPageBytes)}/page over ${result.pagesGenerated} pages)`;
  return `      grew ${mb(result.netGrowthBytes)} across the generation phase${perPage}`;
}

const MAX_REPORTED_FINDINGS = 3;

/**
 * Names what the worker retained between the two snapshots.
 *
 * The bracketed share leads, because it bounds everything below it. The parse
 * limit forces both snapshots low on the curve — a snapshot past roughly a
 * gigabyte of worker memory cannot be read back — so on a build that peaks at
 * several gigabytes the pair explains a minority of the growth. Printing the
 * findings without that number invites the reader to treat them as the whole
 * story.
 */
function attributionLines(attribution: BuildAttribution | BuildAttributionGap | null): string[] {
  if (attribution === null) {
    return [];
  }
  // Silence belongs to the run that never asked. A run that asked and came
  // back empty has a finding of its own, and it is not "nothing grew".
  if (isAttributionGap(attribution)) {
    return [
      "",
      `  no attribution: ${attribution.detail}.`,
      `  This does not say nothing grew — the comparison was never made.`,
    ];
  }
  const { diff, attributed, bracketed } = attribution;
  const findings = [...diff.grownNodes, ...diff.newNodes];
  if (findings.length === 0) {
    return ["", `  nothing grew between the two snapshots`];
  }
  const lines = [
    "",
    `  what it retained, between ${mb(attribution.baselineRssBytes)} and ` +
      `${mb(attribution.afterRssBytes)} of worker rss —`,
    `  ${(bracketed * 100).toFixed(0)}% of the growth this run observed. The rest is not`,
    `  attributed: a snapshot taken higher up cannot be parsed back.`,
  ];
  if (attribution.registrySize === 0) {
    lines.push(
      `      no module registry resolved, so no owner is named below — only`,
      `      where the bytes hang`
    );
  }
  lines.push(
    `      snapshots: ${attribution.baselineFile} / ${attribution.afterFile}`
  );
  for (const [index, finding] of findings.slice(0, MAX_REPORTED_FINDINGS).entries()) {
    const owner = attributed.findings[index];
    const name = owner?.source ?? owner?.packageName ?? owner?.owner ?? "unattributed";
    lines.push(
      `      ↳ ${finding.name === "" ? "(anonymous)" : finding.name} ` +
        `${mb(finding.retainedBytes)} · ${name}`,
      `          ${finding.retainerChain}`
    );
  }
  return lines;
}

/**
 * Renders the build report.
 *
 * Says "worker rss" everywhere rather than "heap" or "retained": these samples
 * are resident memory with no forced collection behind them, and calling them
 * retention would borrow a precision the measurement does not have. RSS is
 * still the honest axis here — it is what a CI runner's limit is enforced
 * against and what the OOM killer reads.
 */
function buildReportText(
  result: BuildRunResult,
  attribution: BuildAttribution | BuildAttributionGap | null = null
): string {
  const lines: string[] = [`next-leak build · ${result.appDir}`, ""];

  if (result.strippedCapWarning !== null) {
    lines.push(`  ▲ ${result.strippedCapWarning}`, "");
  }
  if (result.warmCacheWarning !== null) {
    lines.push(`  ▲ ${result.warmCacheWarning}`, "");
  }

  if (result.status === "build-failed") {
    lines.push(
      ...(result.heapExhausted
        ? [
            `  ✖ the build ran out of heap before any static-generation worker ran (exit ${result.exitCode ?? "?"})`,
            `      no verdict: the curve this command judges is a worker's, and there was none;`,
            `      the build's own output follows`,
          ]
        : [
            `  ✖ the build failed for a reason that is not memory (exit ${result.exitCode ?? "?"})`,
            `      no memory claim is made; the build's own output follows`,
          ]),
      ...securityStopLines(result),
      ...treePeakLines(result),
      "",
      ...result.output.trimEnd().split("\n").slice(-20).map((line) => `      ${line}`)
    );
    return lines.join("\n");
  }

  if (result.status === "cannot-sample") {
    lines.push(
      `  ✖ could not read the process table, so the build was not measured`,
      `      ${result.samplingFailure ?? "unknown reason"}`,
      `      this is not a clean run: an unreadable table and a build with no`,
      `      workers look identical from here, and only one of them is good news`
    );
    return lines.join("\n");
  }

/**
 * What the build's own process reached, reported next to the worker's figure
 * and never mixed into it.
 *
 * The parent was already sampled and then thrown away — the type called it
 * "reported but never judged" while no report touched it. Two real cases need
 * it: the compilation phase of vercel/next.js#97802 dies before any worker
 * exists, and the file-tracing phase of vercel/next.js#76704 runs entirely in
 * the parent after static generation has finished. In both, everything the
 * worker figure describes is absent at the moment of the failure.
 *
 * Kept separate on purpose. The parent sheds memory while the worker climbs —
 * 1.43 GB down to 0.10 GB over the same window on the #97464 reproduction — so
 * summing the two cancels the finding the worker verdict is built on.
 */
function parentPeakLines(result: BuildRunResult): string[] {
  const peak = result.parentSamples.reduce(
    (highest, sample) => Math.max(highest, sample.rssBytes),
    0
  );
  if (peak === 0) {
    return [];
  }
  const last = result.parentSamples[result.parentSamples.length - 1];
  const ended = last === undefined ? 0 : last.rssBytes;
  return [
    `      the build's own process peaked at ${mb(peak)} (ended at ${mb(ended)}) — ` +
      `reported, not judged:`,
    `      it sheds while workers climb, so it is never added to the figure above`,
  ];
}

/**
 * What the whole process tree reached, next to the two figures above and never
 * mixed into them.
 *
 * Compilation does not happen in a worker. On the vercel/next.js#100064
 * reproduction, 16.4.0 spawned a Turbopack Node.js pool per loader chain and
 * context: 104 processes and 7.56 GiB across the tree on four cores, while the
 * workers peaked at 115.9 MB and the run said the build was too short to judge.
 * The tree figure is what a CI runner's limit is enforced against.
 */
function treePeakLines(result: BuildRunResult): string[] {
  const peak = result.treeSamples.reduce<TreeSample | null>(
    (highest, sample) => (highest === null || sample.rssBytes > highest.rssBytes ? sample : highest),
    null
  );
  if (peak === null || peak.rssBytes === 0) {
    return [];
  }
  const lines = [
    `      the whole build tree peaked at ${mb(peak.rssBytes)} across ${peak.processes} ` +
      `processes — reported, not judged`,
  ];
  const mostPools = result.treeSamples.reduce<TreeSample | null>(
    (most, sample) =>
      sample.poolProcesses > 0 && (most === null || sample.poolProcesses > most.poolProcesses)
        ? sample
        : most,
    null
  );
  if (mostPools !== null) {
    lines.push(
      `      up to ${mostPools.poolProcesses} of them were Turbopack Node.js pools ` +
        `(webpack loaders, PostCSS), holding ${mb(mostPools.poolRssBytes)} between them`
    );
  }
  return lines;
}

/**
 * Next refuses a clean build once when it detects an AI agent and the
 * installed version has a security advisory, and lets the same command through
 * on a retry while a receipt in `.next/cache/next-agentic-upgrade-retries`
 * survives. Deleting `.next` between runs, which a clean measurement wants,
 * deletes the receipt, so the build fails every time. Measured on the
 * vercel/next.js#100064 reproduction on 16.4.0, 2026-11-25.
 */
function securityStopLines(result: BuildRunResult): string[] {
  if (!stoppedForSecurityUpgrade(result.output)) {
    return [];
  }
  return [
    `      Next stopped the build to recommend a security upgrade: it does this once`,
    `      per clean build when it detects an AI agent, and lets a retry through while`,
    `      .next/cache/next-agentic-upgrade-retries survives — re-run without deleting`,
    `      .next/cache`,
  ];
}

  if (result.status === "nothing-to-measure") {
    lines.push(
      `  – no static-generation worker ran, so there was nothing to measure`,
      `      a build with no prerendered pages does not exercise this path`,
      ...treePeakLines(result)
    );
    return lines.join("\n");
  }

  const verdict = result.verdict ?? "inconclusive";
  const icon = VERDICT_ICON[verdict] ?? "?";
  lines.push(`  ${icon} static-generation worker  ${verdict}`);

  if (result.levels.length > 0) {
    lines.push(`      worker rss ${curveLine(result.levels)}`);
  }
  if (result.netGrowthBytes > 0) {
    lines.push(growthLine(result));
  }
  if (verdict === "inconclusive" && result.levels.length === 0) {
    lines.push(`      the build was too short to judge — not a sign of health`);
  }
  if (result.heapExhausted) {
    lines.push(
      `      the worker ran out of heap and the build died with it after ` +
        `${result.pagesGenerated ?? "?"} pages, reaching ${mb(result.peakWorkerRssBytes)}`,
      `      no per-page figure for a crashed build: the curve is truncated where`,
      `      the worker died, so any denominator would be guesswork`,
      `      that outcome is the verdict here, whatever shape the curve above has:`,
      `      raising the cap moves the wall; it does not remove it`
    );
  }
  if (result.workers.length > 1) {
    lines.push(`      ${result.workers.length} workers ran; the verdict is the worst of them`);
  }

  lines.push(
    ...attributionLines(attribution),
    ...parentPeakLines(result),
    ...treePeakLines(result),
    "",
    `  peak worker rss ${mb(result.peakWorkerRssBytes)} · sampled from the process tree, so a`,
    `  spike shorter than the polling interval is not observed`
  );
  return lines.join("\n");
}

/**
 * The report as it is written to the terminal. The build's output and the
 * names in the attribution come from the measured app, so the text goes
 * through `terminalSafe` whichever branch produced it.
 */
export function formatBuildReport(
  result: BuildRunResult,
  attribution: BuildAttribution | BuildAttributionGap | null = null
): string {
  return terminalSafe(buildReportText(result, attribution));
}
