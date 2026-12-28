import path from "node:path";
import { gapCause } from "./attribution-gap.js";
import type { FindingAttribution } from "./attribution.js";
import { alikeNote, enclosingNote, shownFindings } from "./finding-selection.js";
import { nodeComparisonText } from "./node-comparison.js";
import { assessPeakPressure, describePeakPressure, retainedAfterLoad } from "./peak-pressure.js";
import { pendingTimersText } from "./pending-timers.js";
import { abandonText } from "./report.js";
import type { MeasuredRoute, RunReport } from "./runner.js";

const MB = 1024 * 1024;

/**
 * A Markdown code span that its own content cannot close.
 *
 * Heap node names, retainer chains and source paths come from the measured
 * app, and this draft is written to be pasted into someone else's tracker. A
 * backtick in one of them would end the span and hand the rest of the string
 * to the renderer as Markdown. The fence is one backtick longer than the
 * longest run inside, which is how CommonMark lets a span carry backticks, and
 * line breaks are flattened because a blank line ends the span regardless.
 */
function codeSpan(text: string): string {
  const flat = text.replaceAll(/[\r\n]+/g, " ");
  const longestRun = Math.max(0, ...[...flat.matchAll(/`+/g)].map((run) => run[0].length));
  const fence = "`".repeat(longestRun + 1);
  const padding = flat.startsWith("`") || flat.endsWith("`") ? " " : "";
  return `${fence}${padding}${flat}${padding}${fence}`;
}

/**
 * The run's directory as it can be shown in public: relative to the app, or
 * its name alone when `--output` put it somewhere else. The absolute path
 * carries the user's home directory and adds nothing a reader can use.
 */
function publicWorkDir(run: RunReport): string {
  const relative = path.relative(run.appDir, run.workDir);
  return relative.startsWith("..") || path.isAbsolute(relative)
    ? path.basename(run.workDir)
    : relative;
}

/** How a finding's owner reads in the draft, or "unattributed". */
function ownerLabel(attribution: FindingAttribution | undefined): string {
  if (attribution === undefined || attribution.owner === "unattributed") {
    return "unattributed";
  }
  const source = attribution.source ? ` — ${codeSpan(attribution.source)}` : "";
  const packageName = attribution.packageName ? ` — ${codeSpan(attribution.packageName)}` : "";
  return `${attribution.owner}${source}${packageName}`;
}

/**
 * A failure message as it can be shown in public. These messages name the
 * file that failed by its absolute path, which carries the user's home
 * directory. The run directory goes first: it usually sits inside the app, and
 * replacing the app's path first would leave it half rewritten.
 */
function publicDetail(detail: string, run: RunReport): string {
  return detail
    .replaceAll(run.workDir, publicWorkDir(run))
    .replaceAll(run.appDir, "<app-dir>")
    .replaceAll(/[\r\n]+/g, " ");
}

/** Who the warning banner points at when the leak is not upstream's. */
function blamedParty(owner: string, culprit: { source?: string | null; packageName?: string | null } | undefined): string {
  if (owner === "app") {
    return `**your own code** (${codeSpan(culprit?.source ?? "app code")})`;
  }
  const packageName = culprit?.packageName;
  return `the dependency **${packageName ? codeSpan(packageName) : "a dependency"}**`;
}

/**
 * What the evidence section says when it has no rows to show.
 *
 * An empty diff and a diff that was never computed both arrive here as zero
 * findings, and they are opposite claims: one says nothing grew enough to
 * name, the other says the evidence could not be read. This draft gets pasted
 * into someone else's tracker, so reporting the second as "no findings" hands
 * a maintainer a negative the run never established — and it does so hardest
 * on the biggest leaks, which are exactly the snapshots too large to parse.
 */
function missingEvidence(route: MeasuredRoute, run: RunReport): string {
  if (route.attributionGap === undefined) {
    return "- (no findings above thresholds)";
  }
  const cause = gapCause(route.attributionGap.reason);
  return (
    `- **Attribution unavailable** — ${cause}, so this run cannot name what ` +
    `retains the memory. This is not a finding that nothing grew: the diff was ` +
    `never computed. The growth figure above is unaffected.\n` +
    `  - ${publicDetail(route.attributionGap.detail, run)}`
  );
}

function evidenceRows(route: MeasuredRoute): string {
  const findings = route.diff === null ? [] : shownFindings(route.diff);
  return findings
    .slice(0, 6)
    .map(({ finding, index, enclosing }) => {
      const attribution = route.attribution?.findings[index];
      const owner = ownerLabel(attribution);
      return (
        `- **${finding.kind}** ${codeSpan(`[${finding.nodeType}] ${finding.name}`)} ` +
        `${(finding.retainedBytes / MB).toFixed(2)} MB${alikeNote(finding)} retained (${owner})${enclosingNote(enclosing)}\n` +
        `  - retainers: ${codeSpan(finding.retainerChain || "(none)")}`
      );
    })
    .join("\n");
}

/**
 * What the reproduction asks for. The method is spelled out when it was not
 * GET: someone following the steps with the default request reaches another
 * handler, sees a flat curve and closes the issue as not reproducible.
 */
function requestLine(route: MeasuredRoute): string {
  return route.method === undefined ? route.requestPath : `${route.method} ${route.requestPath}`;
}

function nodeComparisonParagraph(route: MeasuredRoute): string {
  const text = nodeComparisonText(route.nodeVersions);
  return text === null ? "" : `\n\nMeasured on more than one Node version, ${text}.`;
}

/**
 * The server file as it can be shown in public. One outside the app is reached
 * through the directories above it, which can carry the user's home.
 */
function publicServer(customServer: string): string {
  return customServer.startsWith("..") || path.isAbsolute(customServer)
    ? `<path-to>/${path.basename(customServer)}`
    : `<app-dir>/${customServer}`;
}

/** What served the requests: `next dev`, the app's own server file or the standalone bundle. */
function deploymentLine(run: RunReport, maxOldSpaceMb: number): string {
  const flags = `--expose-gc --max-old-space-size=${maxOldSpaceMb}`;
  if (run.server === "dev") {
    return `next dev, NODE_OPTIONS=${flags}`;
  }
  return run.customServer === undefined
    ? `output "standalone", node ${flags}`
    : `custom server (${publicServer(run.customServer)}), node ${flags}`;
}

function reproductionSteps(route: MeasuredRoute, run: RunReport): string {
  const against = `against ${codeSpan(requestLine(route))}`;
  const command = (line: string): string => `   \`\`\`\n   ${line}\n   \`\`\`\n`;
  if (run.server === "dev") {
    return (
      `1. Install the app's dependencies and run:\n${command("npx next-leak dev <app-dir>")}` +
      `2. next-leak starts \`next dev\` in a fresh process per route, measures the server Next forks to render, and runs, ${against}:`
    );
  }
  if (run.customServer !== undefined) {
    const server = publicServer(run.customServer);
    const measure = command(`npx next-leak <app-dir> --server ${server}`);
    return (
      `1. Build the app and run:\n${measure}` +
      `2. next-leak starts ${codeSpan(server)} from the app directory in a fresh process per route and runs, ${against}:`
    );
  }
  return (
    `1. Build the app with \`output: "standalone"\` and run:\n${command("npx next-leak <app-dir>")}` +
    `2. next-leak boots \`.next/standalone/server.js\` in a fresh process per route and runs, ${against}:`
  );
}

/**
 * The early-disconnect regime. Without it the steps describe a client that
 * reads every response, and a leak of abandoned requests does not reproduce.
 */
function abandonNote(route: MeasuredRoute): string {
  if (route.abandon === undefined) {
    return "";
  }
  const { afterMs, from } = route.abandon;
  const config = `{ "abandonAfterMs": ${afterMs}, "abandonFrom": "${from}" }`;
  return (
    `\n   The requests of the cycles do not read the response to its end: each is ${abandonText(route.abandon)}` +
    ` (\`${config}\` in \`next-leak.config.json\`).`
  );
}

/**
 * Issue draft in the Next.js bug-template section order. The attribution
 * gates the preamble: app/dependency-owned leaks warn against filing
 * upstream; framework/unattributed leaks read as an upstream-ready draft.
 */
export function renderIssueMarkdown(route: MeasuredRoute, run: RunReport): string {
  const environment = run.environment;
  const parameters = run.parameters;
  const owner = route.attribution?.route.owner ?? "unattributed";
  const culprit = route.attribution?.route;

  const preamble =
    owner === "app" || owner === "dependency"
      ? `> [!WARNING]\n` +
        `> next-leak attributes this leak to ${blamedParty(owner, culprit)}. ` +
        `Fix or report it there — do **not** file this against Next.js.\n\n`
      : "";

  // Stated up front rather than left for a maintainer to discover. A draft
  // that hides what its own run could not establish is worth less than one
  // that says so: the first reviewer to spot it discounts everything else.
  // A cache being filled by the measurement is an alternative explanation for
  // the whole curve, so it goes above the caveats rather than inside them: a
  // reader who finds it further down has already read the growth figure as a
  // leak. Measured on a `use cache` route on 2026-08-27, this accounted for
  // +603 MB/1000 requests against +88 MB once the payload was removed.
  const cacheDisclosure =
    route.trend.cacheDriven === true
      ? `> [!IMPORTANT]\n` +
        `> The load drove this route with cache keys it had never served, so ` +
        `part of the growth below is the cache filling up rather than a leak. ` +
        `Re-measure with a bounded key set (\`{n%N}\` in \`next-leak.config.json\`) ` +
        `before filing this.\n\n`
      : "";

  const caveats =
    route.confidence.warnings.length === 0
      ? ""
      : `\n### Measurement caveats\n\n` +
        `next-leak audits its own run and reports these limits. They do not ` +
        `overturn the verdict above, but they bound how much weight it carries:\n\n` +
        route.confidence.warnings.map((warning) => `- ${warning.detail}`).join("\n") +
        `\n`;

  // Retention is the claim; the peak is what a container is sized against.
  // A maintainer reading a leak report is better served by both.
  const retained = retainedAfterLoad(route.memorySamples);
  const pressure =
    retained === undefined || route.peaks === undefined
      ? null
      : assessPeakPressure({
          peaks: route.peaks,
          ...retained,
          maxOldSpaceMb: route.maxOldSpaceMb ?? parameters.maxOldSpaceMb,
        });
  const peakSection =
    pressure === null
      ? ""
      : `\n### Peak memory under load\n\n` +
        `Sampled during the load phases, without forcing collection: ` +
        `${describePeakPressure(pressure)}. Per cycle:\n\n` +
        route.peaks
          .filter((peak) => peak.polls > 0)
          .map(
            (peak) =>
              `- ${peak.phase}: heap ${(peak.heapUsed / MB).toFixed(1)} MB, ` +
              `external ${(peak.external / MB).toFixed(1)} MB, ` +
              `arrayBuffers ${(peak.arrayBuffers / MB).toFixed(1)} MB, ` +
              `rss ${(peak.rss / MB).toFixed(1)} MB`
          )
          .join("\n") +
        `\n`;

  const curve = route.samples.map((sample) => (sample / MB).toFixed(1)).join(" → ");
  const deltas = route.trend.deltas.map((delta) => `+${(delta / MB).toFixed(2)}`).join(", ");
  const signatures = route.signatures
    .map(
      (signature) =>
        `- ${signature.historical ? "(historical) " : ""}${signature.title} — ${signature.issue}`
    )
    .join("\n");

  const timers = pendingTimersText(route.diff);
  const timersNote = timers === null ? "" : `\n**Pending timers:** ${timers}.\n`;

  return `${preamble}${cacheDisclosure}# Memory leak on route ${codeSpan(route.route)}

Report generated by \`next-leak\` — every number below is reproducible from
the raw heap snapshots referenced at the bottom.

### Provide environment information

\`\`\`
Node.js: ${environment.nodeVersion}${
    environment.comparedNodeVersions === undefined
      ? ""
      : ` (compared with ${environment.comparedNodeVersions.filter((version) => version !== environment.nodeVersion).join(", ")})`
  }
OS: ${environment.platform} ${environment.arch}${environment.cpuModel ? ` (${environment.cpuModel})` : ""}
Memory: ${(environment.totalMemoryBytes / (1024 * MB)).toFixed(0)} GB${
    environment.memoryLimitBytes === undefined
      ? ""
      : `\nMemory limit: ${Math.floor(environment.memoryLimitBytes / MB)} MB (container)`
  }
Next.js: ${environment.nextVersion ?? "unknown"}
next-leak: ${environment.nextLeakVersion}
Deployment: ${deploymentLine(run, route.maxOldSpaceMb ?? parameters.maxOldSpaceMb)}
\`\`\`

### To Reproduce

${reproductionSteps(route, run)}
   warm-up ${parameters.warmupRequests} requests → forced GC → baseline heap snapshot →
   ${parameters.cycles} × [${parameters.loadRequests} requests at ${parameters.connections} connections → ${(parameters.idleMs / 1000).toFixed(0)}s idle → forced GC → post-GC sample] → final snapshot.${abandonNote(route)}
3. A cycle counts as growing when it retains at least ${(parameters.minGrowthPerCycle / 1024).toFixed(0)} KiB
   (the gate for this run's ${parameters.loadRequests} requests per cycle); the warm-up cycle is excluded.

### Current vs. Expected behavior

**Current:** retained heap after forced GC keeps growing every cycle —
${curve} MB (per-cycle deltas ${deltas} MB), ≈ **${(route.growthPer1000Requests / MB).toFixed(2)} MB per 1000 requests**.
The first cycle is excluded from the verdict (engine warm-up).${nodeComparisonParagraph(route)}

**Expected:** retained heap flattens after warm-up (plateau), as measured on this app's healthy routes.

### Heap evidence

${evidenceRows(route) || missingEvidence(route, run)}
${timersNote}${signatures === "" ? "" : `\n**Matched known causes:**\n${signatures}\n`}${peakSection}${caveats}
### Verify it yourself

Raw snapshots (Chrome DevTools → Memory → Load, compare baseline vs after):

- ${codeSpan(path.basename(route.baselineSnapshot))} / ${codeSpan(path.basename(route.afterSnapshot))} in ${codeSpan(publicWorkDir(run))}
- machine-readable data: \`run.json\`, curves: \`report.html\`
`;
}
