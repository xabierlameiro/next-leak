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
  const growth = sharedSaturationNote(report);
  if (shared.length === 0) {
    return growth;
  }
  const notes = shared.map(
    ({ label, routes }) =>
      `${label} is the culprit on ${routes.length} routes (${routes.join(", ")}): the leak is in code they share, not in one route`
  );
  return [...notes, ...(report.proxy === undefined ? [] : [describeProxy(report.proxy)]), ...growth];
}

const MB = 1024 * 1024;
const MIN_SHARED_ROUTES = 3;
const GROWTH_TOLERANCE = 0.1;
const HEAP_TOLERANCE = 0.03;
const ROUTES_NAMED = 5;

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
};

/**
 * Says when several routes saturate along the same curve.
 *
 * A store that fills at the same rate, to the same level, whatever page is
 * requested is not in any of those pages: it is in the server they all run on.
 * Measured on umami (Next 16.4.6): 23 pages, from `/login` to `/settings/teams`,
 * each `saturating` at +0.39 to +0.43 MB/1000 req and ending between 107.7 and
 * 109.0 MB — 23 findings that are one. Routes that only share a verdict do not
 * qualify: timlrx/tailwind-nextjs-starter-blog has four saturating routes at
 * +0.17 to +0.35 MB/1000 req, each with its own cache.
 */
export function sharedSaturationNote(report: Pick<RunReport, "routes">): string[] {
  const saturating = report.routes.flatMap((route) =>
    route.status === "measured" && effectiveVerdict(route) === "saturating"
      ? [{ route: route.route, growth: route.growthPer1000Requests, heap: route.samples.at(-1) ?? 0 }]
      : []
  );
  const growth = median(saturating.map((entry) => entry.growth));
  const heap = median(saturating.map((entry) => entry.heap));
  const alike = saturating.filter(
    (entry) =>
      Math.abs(entry.growth - growth) <= growth * GROWTH_TOLERANCE &&
      Math.abs(entry.heap - heap) <= heap * HEAP_TOLERANCE
  );
  if (alike.length < MIN_SHARED_ROUTES) {
    return [];
  }
  const named = alike.slice(0, ROUTES_NAMED).map((entry) => entry.route).join(", ");
  const more = alike.length > ROUTES_NAMED ? ` and ${alike.length - ROUTES_NAMED} more` : "";
  return [
    `${alike.length} routes saturate along the same curve (about +${(growth / MB).toFixed(2)} MB/1000 req, ` +
      `ending near ${(heap / MB).toFixed(0)} MB: ${named}${more}): growth that does not change with the ` +
      `route is the server they share filling its own caches, one finding rather than ${alike.length}`,
  ];
}
