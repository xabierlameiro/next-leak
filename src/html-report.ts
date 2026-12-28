import { sharedCulpritNotes } from "./shared-culprit.js";
import { effectiveVerdict, withdrawnByDisagreement } from "./confidence.js";
import { gapCause } from "./attribution-gap.js";
import { alikeNote, enclosingNote, shownFindings } from "./finding-selection.js";
import { nodeComparisonText } from "./node-comparison.js";
import { assessPeakPressure, describePeakPressure, retainedAfterLoad } from "./peak-pressure.js";
import { abandonText } from "./report.js";
import type { RouteReport, RunParameters, RunReport } from "./runner.js";
import type { TrendVerdict } from "./trend.js";

const MB = 1024 * 1024;

const VERDICT_COLOR = {
  leak: "#c0392b",
  stable: "#27ae60",
  inconclusive: "#e67e22",
  saturating: "#2980b9",
  // Its own colour, not the leak red: nothing was retained, and nothing is
  // green about a process that reached a ceiling it cannot come back from.
  pressure: "#8e44ad",
} as const satisfies Record<TrendVerdict, string>;

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/** Inline-SVG line chart of post-GC heap samples. No scripts, no assets. */
function heapCurveSvg(samples: number[], color: string): string {
  const width = 320;
  const height = 96;
  const pad = 8;
  const min = Math.min(...samples);
  const max = Math.max(...samples);
  const span = Math.max(max - min, 1);
  const points = samples
    .map((sample, index) => {
      const x = pad + (index * (width - 2 * pad)) / Math.max(samples.length - 1, 1);
      const y = height - pad - ((sample - min) * (height - 2 * pad)) / span;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
  const labels =
    `<text x="${pad}" y="10" class="axis">${(max / MB).toFixed(1)} MB</text>` +
    `<text x="${pad}" y="${height - 1}" class="axis">${(min / MB).toFixed(1)} MB</text>`;
  return (
    `<svg viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" role="img">` +
    `${labels}<polyline points="${points}" fill="none" stroke="${color}" stroke-width="2"/>` +
    samples
      .map((sample, index) => {
        const x = pad + (index * (width - 2 * pad)) / Math.max(samples.length - 1, 1);
        const y = height - pad - ((sample - min) * (height - 2 * pad)) / span;
        return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="2.5" fill="${color}"/>`;
      })
      .join("") +
    `</svg>`
  );
}

/** Owner column for a finding row, already HTML-escaped. */
function ownerCell(attribution: { owner: string; source?: string | null; packageName?: string | null } | undefined): string {
  if (attribution === undefined || attribution.owner === "unattributed") {
    return "—";
  }
  const source = attribution.source ? `: ${escapeHtml(attribution.source)}` : "";
  const packageName = attribution.packageName ? ` (${escapeHtml(attribution.packageName)})` : "";
  return `${attribution.owner}${source}${packageName}`;
}

/**
 * Peak block, rendered next to the verdict rather than inside it. Absent
 * `peaks` (a run.json written before this existed) degrades to silence.
 */
function peakBlock(
  route: Extract<RouteReport, { status: "measured" }>,
  parameters: RunParameters
): string {
  const retained = retainedAfterLoad(route.memorySamples);
  if (retained === undefined || route.peaks === undefined) {
    return "";
  }
  const pressure = assessPeakPressure({
    peaks: route.peaks,
    ...retained,
    maxOldSpaceMb: route.maxOldSpaceMb ?? parameters.maxOldSpaceMb,
  });
  const peakRows = route.peaks
    .filter((peak) => peak.polls > 0)
    .map(
      (peak) =>
        `<tr><td>${escapeHtml(peak.phase)}</td>` +
        `<td>${(peak.heapUsed / MB).toFixed(1)} MB</td>` +
        `<td>${(peak.external / MB).toFixed(1)} MB</td>` +
        `<td>${(peak.arrayBuffers / MB).toFixed(1)} MB</td>` +
        `<td>${(peak.rss / MB).toFixed(1)} MB</td></tr>`
    )
    .join("");
  if (peakRows === "") {
    return "";
  }
  const note =
    pressure === null
      ? ""
      : `<p class="warn">Peak pressure: ${escapeHtml(describePeakPressure(pressure))}</p>`;
  return (
    note +
    `<table><tr><th>peak during</th><th>heap</th><th>external</th>` +
    `<th>arrayBuffers</th><th>rss</th></tr>${peakRows}</table>`
  );
}

/**
 * Why a measured route shows no findings table.
 *
 * An empty table reads as "nothing grew enough to name". When the diff never
 * ran, that reading is wrong in the one direction that matters: the snapshots
 * that go unread are the ones from the largest leaks, so silence here is
 * loudest exactly where the evidence is worth the most.
 */
function attributionGapBlock(route: RouteReport): string {
  if (route.status !== "measured" || route.attributionGap === undefined) {
    return "";
  }
  const cause = gapCause(route.attributionGap.reason);
  return (
    `<p class="warn">No attribution: ${cause}, so this run cannot name what ` +
    `retains the memory. The curve above is unaffected. ` +
    `${escapeHtml(route.attributionGap.detail)}</p>`
  );
}

function measuredSection(route: RouteReport, parameters: RunParameters): string {
  if (route.status !== "measured") {
    return "";
  }
  const verdict = effectiveVerdict(route);
  const color = VERDICT_COLOR[verdict];
  // Only the audited withdrawal is phrased this way. When repetitions withdrew
  // the verdict the run did observe what it needed, and the warning list below
  // already carries the disagreement and the verdicts it produced.
  const withdrawn =
    route.confidence.supersededVerdict === undefined ||
    withdrawnByDisagreement(route.confidence)
      ? ""
      : `<p class="warn">Measured <strong>${route.trend.verdict}</strong>, withdrawn: ` +
        `the run did not observe what that verdict needs.</p>`;
  const warnings =
    route.confidence.warnings.length === 0
      ? ""
      : `<ul class="warn">${route.confidence.warnings
          .map((warning) => `<li>${escapeHtml(warning.detail)}</li>`)
          .join("")}</ul>`;
  const curve = route.samples.map((sample) => (sample / MB).toFixed(1)).join(" → ");
  const findings = route.diff === null ? [] : shownFindings(route.diff);
  const findingRows = findings
    .slice(0, 6)
    .map(({ finding, index, enclosing }) => {
      const attribution = route.attribution?.findings[index];
      const owner = ownerCell(attribution);
      return (
        `<tr><td>${finding.kind}</td><td>${escapeHtml(finding.nodeType)}</td>` +
        `<td>${escapeHtml(finding.name)}${escapeHtml(enclosingNote(enclosing))}</td>` +
        `<td>${(finding.retainedBytes / MB).toFixed(2)} MB${alikeNote(finding)}</td>` +
        `<td>${owner}</td></tr>`
      );
    })
    .join("");
  return (
    `<section><h2><span class="badge" style="background:${color}">${verdict}</span> ` +
    (route.unconfirmed === undefined ? "" : `<span class="meta">unconfirmed: ${escapeHtml(route.unconfirmed)}</span> `) +
    `<code>${escapeHtml(route.route)}</code></h2>` +
    heapCurveSvg(route.samples, color) +
    (route.unconfirmed === undefined
      ? ""
      : `<p class="warn">Unconfirmed: ${escapeHtml(route.unconfirmed)}</p>`) +
    `<p class="curve">heap ${curve} MB · ${(route.growthPer1000Requests / MB).toFixed(2)} MB/1000 req</p>` +
    (route.abandon === undefined ? "" : `<p class="curve">load requests ${escapeHtml(abandonText(route.abandon))}</p>`) +
    nodeComparisonBlock(route) +
    withdrawn +
    warnings +
    peakBlock(route, parameters) +
    (findingRows === ""
      ? attributionGapBlock(route)
      : `<table><tr><th>kind</th><th>type</th><th>node</th><th>retained</th><th>owner</th></tr>${findingRows}</table>`) +
    `</section>`
  );
}

/** Self-contained report page: renders offline, from file://, no requests. */
function nodeComparisonBlock(route: Extract<RouteReport, { status: "measured" }>): string {
  const text = nodeComparisonText(route.nodeVersions);
  return text === null ? "" : `<p class="curve">${escapeHtml(text)}</p>`;
}

const DEATH_CAUSE = {
  "died-of-heap": "Ran out of heap",
  "died-of-memory": "Killed by the system's out-of-memory killer",
} as const;

function reasonList(title: string, routes: RouteReport[]): string {
  if (routes.length === 0) {
    return "";
  }
  const items = routes.map(
    (route) =>
      `<li><code>${escapeHtml(route.route)}</code> — ${escapeHtml("reason" in route ? route.reason : "")}</li>`
  );
  return `<h2>${title}</h2><ul>${items.join("")}</ul>`;
}

/** What was measured, when it was not the standalone build. */
function servedBy(run: RunReport): string {
  if (run.server === "dev") {
    return `\n<p class="meta">measured on next dev: owners come from the sourcemaps of the dev server's chunks</p>`;
  }
  return run.customServer === undefined
    ? ""
    : `\n<p class="meta">measured on the app's own server: <code>${escapeHtml(run.customServer)}</code></p>`;
}

export function renderHtmlReport(run: RunReport): string {
  const measured = run.routes.filter((route) => route.status === "measured");
  const skipped = run.routes.filter((route) => route.status === "skipped");
  const failed = run.routes.filter((route) => route.status === "failed");
  const notExercised = run.routes.filter((route) => route.status === "not-exercised");
  const notSelected = run.routes.filter((route) => route.status === "not-selected");
  // Its own section rather than a row among the measured ones: there is no
  // after-snapshot and no complete curve to draw, and leaving it out of the
  // page altogether would drop a leak verdict on the floor.
  const exhausted = run.routes.filter(
    (route) => route.status === "died-of-heap" || route.status === "died-of-memory"
  );
  const environment = run.environment;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<title>next-leak — ${escapeHtml(run.appDir)}</title>
<style>
body{font:14px/1.5 system-ui,sans-serif;max-width:760px;margin:2rem auto;padding:0 1rem;color:#222;background:#fff}
h1{font-size:1.3rem} h2{font-size:1rem;margin:1.5rem 0 .3rem}
.badge{color:#fff;border-radius:4px;padding:1px 8px;font-size:.8rem}
table{border-collapse:collapse;font-size:.85rem;margin:.5rem 0}
td,th{border:1px solid #ddd;padding:2px 8px;text-align:left}
.curve,.meta{color:#555;font-size:.85rem} .axis{font-size:9px;fill:#888}
.warn{color:#8a5a00;background:#fff8e6;border-left:3px solid #e67e22;padding:.4rem .7rem;font-size:.85rem}
code{background:#f4f4f4;padding:0 4px;border-radius:3px}
</style></head><body>
<h1>next-leak report${run.server === "dev" ? " · next dev" : ""}</h1>${servedBy(run)}
<p class="meta">${escapeHtml(run.appDir)} · ${escapeHtml(run.startedAt)} · node ${escapeHtml(
    environment.comparedNodeVersions?.join(" vs ") ?? environment.nodeVersion
  )} · ${escapeHtml(environment.platform)}/${escapeHtml(environment.arch)} · next ${escapeHtml(
    environment.nextVersion ?? "unknown"
  )} · next-leak ${escapeHtml(environment.nextLeakVersion)}</p>
<p class="meta">${run.parameters.cycles} cycles × ${run.parameters.loadRequests} requests · heap cap ${
    run.parameters.maxOldSpaceMb
  } MB · growth gate ${(run.parameters.minGrowthPerCycle / 1024).toFixed(0)} KiB/cycle</p>
${measured.map((route) => measuredSection(route, run.parameters)).join("\n")}
${sharedCulpritNotes(run)
  .map((note) => `<p class="warn">${escapeHtml(note)}</p>`)
  .join("\n")}
${exhausted
  .map((route) =>
    route.status !== "died-of-heap" && route.status !== "died-of-memory"
      ? ""
      : `<h2><span class="badge" style="background:#c0392b">leak</span> <code>${escapeHtml(
          route.route
        )}</code></h2>
<p class="curve">${DEATH_CAUSE[route.status]} after ${route.cyclesCompleted} of ${
          route.cyclesRequested
        } cycles × ${route.requestsPerCycle} requests. Post-GC heap up to the death: ${route.memorySamples
          .map((sample) => `${(sample.heapUsed / MB).toFixed(1)} MB`)
          .join(" → ")}</p>
<p class="warn">${escapeHtml(route.reason)}</p>`
  )
  .join("\n")}
${
  skipped.length === 0
    ? ""
    : `<h2>Skipped</h2><ul>${skipped
        .map((route) => `<li><code>${escapeHtml(route.route)}</code> — ${escapeHtml(route.status === "skipped" ? route.reason : "")}</li>`)
        .join("")}</ul>`
}
${
  failed.length === 0
    ? ""
    : `<h2>Failed</h2><ul>${failed
        .map((route) => `<li><code>${escapeHtml(route.route)}</code> — ${escapeHtml(route.status === "failed" ? route.reason : "")}</li>`)
        .join("")}</ul>`
}
${reasonList("Not exercised", notExercised)}
${reasonList("Not selected", notSelected)}
<p class="meta">Raw snapshots and run.json live next to this file — verify in Chrome DevTools → Memory → Load.</p>
</body></html>`;
}
