import { effectiveVerdict } from "./confidence.js";
import type { ProxyInfo } from "./proxy-detect.js";
import type { RunReport } from "./run-types.js";

/** One owner named as the culprit of several leaking routes. */
export type SharedCulprit = { label: string; routes: string[] };

/**
 * Culprits that more than one leaking route names. A route's own code leaks on
 * that route; a file that shows up on several is something they all run — a
 * shared module, a layout, or the proxy in front of them.
 */
export function sharedCulprits(report: Pick<RunReport, "routes">): SharedCulprit[] {
  const byLabel = new Map<string, string[]>();
  for (const route of report.routes) {
    if (route.status !== "measured" || effectiveVerdict(route) !== "leak" || route.attribution === null) {
      continue;
    }
    const { owner, source, packageName } = route.attribution.route;
    const name = owner === "app" ? source : packageName;
    if ((owner !== "app" && owner !== "dependency") || name === null) {
      continue;
    }
    const label = `${name} (${owner === "app" ? "your code" : "dependency"})`;
    byLabel.set(label, [...(byLabel.get(label) ?? []), route.route]);
  }
  return [...byLabel].filter(([, routes]) => routes.length > 1).map(([label, routes]) => ({ label, routes }));
}

function describeProxy(proxy: ProxyInfo): string {
  const runtime = proxy.runtime === null ? "" : ` on the ${proxy.runtime} runtime`;
  const matchers = proxy.matchers.length === 0 ? "" : `, matching ${proxy.matchers.join(" ")}`;
  return `this app has a proxy${runtime}${matchers}: it runs before every route it matches, so check what it imports`;
}

/** The lines both reports print under the routes. Empty when no culprit is shared. */
export function sharedCulpritNotes(report: Pick<RunReport, "routes" | "proxy">): string[] {
  const shared = sharedCulprits(report);
  if (shared.length === 0) {
    return [];
  }
  const notes = shared.map(
    ({ label, routes }) =>
      `${label} is the culprit on ${routes.length} routes (${routes.join(", ")}): the leak is in code they share, not in one route`
  );
  return report.proxy === undefined ? notes : [...notes, describeProxy(report.proxy)];
}
