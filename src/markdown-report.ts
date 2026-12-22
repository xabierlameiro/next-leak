import { type Comparison, describeChange } from "./compare.js";
import { effectiveVerdict } from "./confidence.js";
import { pendingTimersText } from "./pending-timers.js";
import {
  causeNumber,
  causeState,
  coverageLine,
  formatGrowth,
  formatMb,
  knownCausesHeading,
  ownerLabel,
  unconfirmedSuffix,
  VERDICT_ICON,
} from "./report.js";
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
      `${VERDICT_ICON[verdict]} ${verdict}${unconfirmedSuffix(route)}`,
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

function pendingTimers(report: RunReport): string[] {
  return report.routes.flatMap((route) => {
    const text = route.status === "measured" ? pendingTimersText(route.diff) : null;
    return text === null ? [] : [`- ${code(route.route)}: ${text}`];
  });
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

function inRange(report: RunReport): string[] {
  const heading = knownCausesHeading(report);
  if (heading === null) {
    return [];
  }
  return [
    "",
    heading,
    "",
    ...(report.knownCausesInRange ?? []).map(
      (cause) =>
        `- [${causeNumber(cause.issue)}](${cause.issue}) ${cell(cause.title)} — ${cell(cause.trigger)}; ${causeState(cause)}`
    ),
  ];
}

function unmeasured(report: RunReport): string[] {
  const rest = report.routes.flatMap((route) =>
    route.status === "skipped" || route.status === "failed" || route.status === "not-exercised"
      ? [`- ${code(route.route)} ${route.status.replace("-", " ")}: ${cell(route.reason)}`]
      : []
  );
  return rest.length === 0 ? [] : ["", "<details><summary>Routes without a verdict</summary>", "", ...rest, "", "</details>"];
}

/** Longest list of not-selected routes written out; a run can leave hundreds. */
const NOT_SELECTED_LISTED = 50;

function notSelected(report: RunReport): string[] {
  const rest = report.routes.flatMap((route) =>
    route.status === "not-selected"
      ? [`- ${code(route.route)}${route.tier === undefined ? "" : ` (${route.tier})`}: ${cell(route.reason)}`]
      : []
  );
  if (rest.length === 0) {
    return [];
  }
  const listed = rest.slice(0, NOT_SELECTED_LISTED);
  const more = rest.length - listed.length;
  return [
    "",
    `<details><summary>Routes not selected (${rest.length})</summary>`,
    "",
    ...listed,
    ...(more > 0 ? [`- … and ${more} more`] : []),
    "",
    "</details>",
  ];
}

const REPOSITORY = "https://github.com/xabierlameiro/next-leak";
const LOGO = "https://raw.githubusercontent.com/xabierlameiro/next-leak/main/docs/logo.svg";

const plural = (count: number): string => (count === 1 ? "route" : "routes");

const HEADLINE_ORDER = ["stable", "saturating", "pressure", "inconclusive"] as const;

/** The run in one line: what a reader takes away without opening the table. */
export function headline(report: Pick<RunReport, "routes">): string {
  const verdicts = report.routes.flatMap((route) => {
    if (route.status === "measured") {
      return [effectiveVerdict(route)];
    }
    return route.status === "died-of-heap" || route.status === "died-of-memory" ? ["leak" as const] : [];
  });
  const leaks = verdicts.filter((verdict) => verdict === "leak").length;
  if (leaks > 0) {
    return `${VERDICT_ICON.leak} ${leaks} of ${verdicts.length} ${plural(verdicts.length)} ${leaks === 1 ? "leaks" : "leak"}`;
  }
  if (verdicts.length === 0) {
    return "no verdict";
  }
  if (verdicts.every((verdict) => verdict === "stable")) {
    return `${VERDICT_ICON.stable} no leak in ${verdicts.length} ${plural(verdicts.length)}`;
  }
  const counts = HEADLINE_ORDER.flatMap((name) => {
    const count = verdicts.filter((verdict) => verdict === name).length;
    return count > 0 ? [`${count} ${name}`] : [];
  });
  return `no leak · ${counts.join(", ")}`;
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
    ...pendingTimers(report),
    ...knownCauses(report),
  ];
  const { cycles, loadRequests } = report.parameters;
  const environment = report.environment;
  const footer =
    `${coverageLine(report)} · ${cycles} cycles × ${loadRequests} requests · ` +
    `next ${environment.nextVersion ?? "unknown"}${report.server === "dev" ? " (next dev)" : ""} · ` +
    `node ${environment.nodeVersion} · [next-leak](${REPOSITORY}) ${environment.nextLeakVersion}`;
  return [
    `### <img src="${LOGO}" width="22" height="22" align="top" alt=""> next-leak · ${headline(report)}`,
    "",
    ...table,
    ...(notes.length === 0 ? [] : ["", ...notes]),
    ...inRange(report),
    ...unmeasured(report),
    ...notSelected(report),
    "",
    `<sub>${footer}</sub>`,
    "",
  ].join("\n");
}
