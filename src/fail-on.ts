import { effectiveVerdict } from "./confidence.js";
import type { RunReport } from "./run-types.js";
import type { TrendVerdict } from "./trend.js";

/** Verdicts `--fail-on` can name. `stable` is the pass, so it is not one. */
export const FAIL_ON_VERDICTS = ["leak", "saturating", "pressure", "inconclusive"] as const;
export type FailOnVerdict = (typeof FAIL_ON_VERDICTS)[number];

/** Exit code when a route's verdict is one `--fail-on` named; 1 stays for errors. */
export const FAIL_ON_EXIT_CODE = 2;

export function parseFailOn(value: string): FailOnVerdict[] | string {
  const names = value.split(",").map((name) => name.trim()).filter((name) => name !== "");
  if (names.length === 0) {
    return `option "--fail-on" needs at least one verdict: ${FAIL_ON_VERDICTS.join(", ")}`;
  }
  const unknown = names.filter((name) => !(FAIL_ON_VERDICTS as readonly string[]).includes(name));
  if (unknown.length > 0) {
    return `option "--fail-on" takes ${FAIL_ON_VERDICTS.join(", ")} — got "${unknown.join(", ")}"`;
  }
  return [...new Set(names)] as FailOnVerdict[];
}

/** One route that matched, with the verdict that made it match. */
export type FailOnMatch = { route: string; verdict: TrendVerdict; node?: string };

/**
 * The routes whose reported verdict `--fail-on` named. A route that ran out
 * of heap or was killed for memory counts as a leak, as everywhere else; a
 * skipped or failed route has no verdict and never matches.
 */
export function failOnMatches(report: Pick<RunReport, "routes">, failOn: readonly FailOnVerdict[]): FailOnMatch[] {
  const wanted = new Set<TrendVerdict>(failOn);
  const matches: FailOnMatch[] = [];
  for (const route of report.routes) {
    if (route.status === "died-of-heap" || route.status === "died-of-memory") {
      if (wanted.has("leak")) matches.push({ route: route.route, verdict: "leak" });
      continue;
    }
    if (route.status !== "measured") continue;
    const verdict = effectiveVerdict(route);
    if (wanted.has(verdict)) matches.push({ route: route.route, verdict });
    // Several Node versions: any of them can fail the run, not only the first.
    for (const node of route.nodeVersions ?? []) {
      const nodeVerdict =
        node.status === "died-of-heap" || node.status === "died-of-memory" ? "leak" : node.verdict;
      if (nodeVerdict !== undefined && wanted.has(nodeVerdict) && nodeVerdict !== verdict) {
        matches.push({ route: route.route, verdict: nodeVerdict, node: node.version });
      }
    }
  }
  return matches;
}

export function failOnSummary(matches: readonly FailOnMatch[]): string {
  const list = matches
    .map((match) => `${match.route} (${match.verdict}${match.node === undefined ? "" : `, Node ${match.node}`})`)
    .join(", ");
  return `--fail-on: ${matches.length} route(s) matched — ${list}`;
}
