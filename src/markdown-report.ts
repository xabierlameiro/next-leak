import { type Comparison, describeChange } from "./compare.js";
import { effectiveVerdict } from "./confidence.js";
import { coverageLine, formatGrowth, formatMb, ownerLabel, VERDICT_ICON } from "./report.js";
import type { RouteReport, RunReport } from "./run-types.js";
import { sharedCulpritNotes } from "./shared-culprit.js";

/** A value inside a table cell: a pipe would end the cell, a newline the row. */
const cell = (value: string): string =>
  value
    .replaceAll("|", String.raw`\|`)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .join(" ");

/** A route as inline code. Routes hold brackets and stars that Markdown would read. */
const code = (value: string): string => `\`${value.replaceAll("`", "'")}\``;

const DEATHS = { "died-of-heap": "ran out of heap", "died-of-memory": "killed for memory" } as const;

function row(route: RouteReport): string[] | null {
  if (route.status === "measured") {
    const verdict = effectiveVerdict(route);
    const culprit = route.attribution === null ? null : ownerLabel(route.attribution.route);
    return [
      code(route.route),
      `${VERDICT_ICON[verdict]} ${verdict}`,
      formatGrowth(route.growthPer1000Requests),
      formatMb(route.samples.at(-1) ?? 0),
      culprit ?? "",
    ];
  }
  if (route.status === "died-of-heap" || route.status === "died-of-memory") {
    const last = route.memorySamples.at(-1);
    return [
      code(route.route),
      `${VERDICT_ICON.leak} leak`,
      `${DEATHS[route.status]} after ${route.cyclesCompleted} of ${route.cyclesRequested} cycles`,
      last === undefined ? "" : formatMb(last.heapUsed),
      "",
    ];
  }
  return null;
}

function knownCauses(report: RunReport): string[] {
  const seen = new Map<string, string>();
  for (const route of report.routes) {
    for (const signature of route.status === "measured" ? route.signatures : []) {
      const flag = signature.historical ? " (fixed upstream)" : "";
      seen.set(signature.id, `- Known cause${flag}: [${signature.title}](${signature.issue})`);
    }
  }
  return [...seen.values()];
}

function unmeasured(report: RunReport): string[] {
  const rest = report.routes.flatMap((route) =>
    route.status === "skipped" || route.status === "failed" || route.status === "not-exercised"
      ? [`- ${code(route.route)} ${route.status.replace("-", " ")}: ${cell(route.reason)}`]
      : []
  );
  return rest.length === 0 ? [] : ["", "<details><summary>Routes without a verdict</summary>", "", ...rest, "", "</details>"];
}

/**
 * The run as GitHub-flavoured Markdown: what a job summary or a pull request
 * comment shows. One row per route that produced a verdict; the full report
 * stays in `report.html` and `run.json`.
 */
export function formatMarkdown(report: RunReport, comparison?: Comparison): string {
  const changes = new Map(comparison?.comparable === true ? comparison.changes.map((change) => [change.route, change]) : []);
  const compared = comparison?.comparable === true;
  const rows = report.routes.flatMap((route) => {
    const cells = row(route);
    if (cells === null) {
      return [];
    }
    const change = changes.get(route.route);
    const all = compared ? [...cells, change === undefined ? "" : describeChange(change)] : cells;
    return [`| ${all.map(cell).join(" | ")} |`];
  });
  const headers = ["Route", "Verdict", "Growth", "Heap after the last cycle", "Culprit", ...(compared ? ["Against the base run"] : [])];
  const table =
    rows.length === 0
      ? ["No route produced a verdict."]
      : [`| ${headers.join(" | ")} |`, `| ${headers.map(() => "---").join(" | ")} |`, ...rows];
  const notes = [
    ...(comparison?.comparable === false ? [`- Not compared with the base run: ${comparison.reason}`] : []),
    ...sharedCulpritNotes(report).map((note) => `- ${note}`),
    ...knownCauses(report),
  ];
  const { cycles, loadRequests } = report.parameters;
  const environment = report.environment;
  const footer =
    `${coverageLine(report)} · ${cycles} cycles × ${loadRequests} requests · ` +
    `next ${environment.nextVersion ?? "unknown"}${report.server === "dev" ? " (next dev)" : ""} · ` +
    `node ${environment.nodeVersion} · next-leak ${environment.nextLeakVersion}`;
  return [
    "### next-leak",
    "",
    ...table,
    ...(notes.length === 0 ? [] : ["", ...notes]),
    ...unmeasured(report),
    "",
    `<sub>${footer}</sub>`,
    "",
  ].join("\n");
}
