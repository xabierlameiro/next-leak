import type { Comparison } from "./compare.js";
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

/** A death at the limit is a leak verdict; anything else keeps its own. */
function verdictOf(status: string, verdict: TrendVerdict | undefined): TrendVerdict | undefined {
  return status === "died-of-heap" || status === "died-of-memory" ? "leak" : verdict;
}

type Route = RunReport["routes"][number];

/**
 * Whether a route's verdict may fail a run. A measured route whose verdict
 * needed a repetition that did not run was never confirmed, so it is reported
 * and does not count; a route that died at the limit counts as it always did.
 */
export function countsForFailOn(route: Route): boolean {
  return route.status !== "measured" || route.unconfirmed === undefined;
}

function routeMatches(route: Route, wanted: ReadonlySet<TrendVerdict>): FailOnMatch[] {
  if (!countsForFailOn(route)) {
    return [];
  }
  if (route.status !== "measured") {
    const verdict = verdictOf(route.status, undefined);
    return verdict !== undefined && wanted.has(verdict) ? [{ route: route.route, verdict }] : [];
  }
  const verdict = effectiveVerdict(route);
  const matches: FailOnMatch[] = wanted.has(verdict) ? [{ route: route.route, verdict }] : [];
  // Several Node versions: any of them can fail the run, not only the first.
  for (const node of route.nodeVersions ?? []) {
    const nodeVerdict = verdictOf(node.status, node.verdict);
    if (nodeVerdict !== undefined && nodeVerdict !== verdict && wanted.has(nodeVerdict)) {
      matches.push({ route: route.route, verdict: nodeVerdict, node: node.version });
    }
  }
  return matches;
}

/**
 * The routes whose reported verdict `--fail-on` named. A route that ran out
 * of heap or was killed for memory counts as a leak, as everywhere else; a
 * skipped, failed or not-selected route has no verdict and never matches, and
 * neither does a verdict that is unconfirmed.
 */
export function failOnMatches(report: Pick<RunReport, "routes">, failOn: readonly FailOnVerdict[]): FailOnMatch[] {
  const wanted = new Set<TrendVerdict>(failOn);
  return report.routes.flatMap((route) => routeMatches(route, wanted));
}

/** Changes that are the compared run's own doing: worse, more of the same, or a route the base never measured. */
const OWN = new Set(["regressed", "grew", "new"]);

/**
 * The matches a pull request answers for: routes that got worse than on the
 * base run. A leak the base branch already has is reported, and is not this
 * run's to fail for. Without a base to compare with, nothing can be told
 * apart and every match stands.
 */
export function onlyRegressions(matches: readonly FailOnMatch[], comparison: Comparison | undefined): FailOnMatch[] {
  if (comparison?.comparable !== true) {
    return [...matches];
  }
  const changes = new Map(comparison.changes.map((change) => [change.route, change.change]));
  // A route one of the runs did not select was not compared: it is neither new nor worse.
  const notCompared = new Set(comparison.notCompared ?? []);
  return matches.filter((match) => !notCompared.has(match.route) && OWN.has(changes.get(match.route) ?? "new"));
}

function describeMatch(match: FailOnMatch): string {
  const node = match.node === undefined ? "" : `, Node ${match.node}`;
  return `${match.route} (${match.verdict}${node})`;
}

export function failOnSummary(matches: readonly FailOnMatch[]): string {
  return `--fail-on: ${matches.length} route(s) matched — ${matches.map(describeMatch).join(", ")}`;
}
