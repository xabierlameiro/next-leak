import type { DiscoveredRoute } from "./manifests.js";
import type { RenderMode } from "./render-mode.js";

export type MeasureTier = "history" | "per-request" | "static-representative" | "static-member" | "unchanged";

export type OrderedRoute = DiscoveredRoute & { tier: MeasureTier };

export type MeasureOrderInput = {
  modeOf: (route: DiscoveredRoute) => RenderMode;
  /** Route → verdict of its last measurement in a base run. */
  history?: ReadonlyMap<string, string> | undefined;
  /** Paths with an entry in next-leak.config.json. */
  configured?: Iterable<string> | undefined;
  /** Route → content hash of this build, and of the base run's. */
  contentHashes?: ReadonlyMap<string, string> | undefined;
  baseContentHashes?: ReadonlyMap<string, string> | undefined;
};

/** Verdicts that make a route worth measuring again before any other. */
const WORTH_REMEASURING = new Set([
  "leak",
  "pressure",
  "saturating",
  "inconclusive",
  "died-of-heap",
  "died-of-memory",
]);

const byPath = (a: DiscoveredRoute, b: DiscoveredRoute): number =>
  a.path.localeCompare(b.path) || a.kind.localeCompare(b.kind);

/**
 * The first-segment group a static page belongs to, with `/` in a group of its
 * own. It only orders the members: one from each group before a second from
 * any. It does not pick representatives (see `orderForMeasuring`).
 */
function groupOf(route: DiscoveredRoute): string {
  const first = route.path.split("/")[1] ?? "";
  return `${route.kind}\u0000${first === "" ? "/" : first}`;
}

function inHistoryTier(route: DiscoveredRoute, history: ReadonlyMap<string, string> | undefined): boolean {
  if (history === undefined || history.size === 0) {
    return false;
  }
  const verdict = history.get(route.path);
  // A route the base run never saw is new, and nothing is known about it.
  return verdict === undefined || WORTH_REMEASURING.has(verdict);
}

/** The code is the one the base run measured, and that run read it as stable. */
function isUnchanged(route: DiscoveredRoute, input: MeasureOrderInput): boolean {
  const hash = input.contentHashes?.get(route.path);
  return hash !== undefined && input.history?.get(route.path) === "stable" && input.baseContentHashes?.get(route.path) === hash;
}

/**
 * The order to measure routes in, so that a run cut short by a time budget
 * drops the routes where a leak is least likely.
 *
 * Measured 2026-12-09: mui/material-ui docs has 522 routes (3.8-10.8 h with
 * `--quick`) and supabase www 134, of which 26 were visited in 26 minutes.
 *
 * 1. `history`: routes the base run flagged, and routes it never saw.
 * 2. `per-request`: routes whose code runs per request, revalidated ones
 *    included, each its own group.
 * 3. `static-representative`: one static route per route kind (page, route handler),
 *    the configured one if any, else the first by path. A page prerendered
 *    with no revalidation runs no app code per request, so a framework leak
 *    shows on any of them and the first path segment adds nothing to that.
 *    Measured 2026-12-10 (supabase www, 30 min budget, 4 cores): one
 *    representative per first segment made 41 groups of 75 static pages, 41
 *    first passes of about 65 s = 44 min, more than the budget, and none ran.
 * 4. `static-member`: every other static page, one from each first-segment
 *    group before a second from any.
 * 5. `unchanged`: routes whose content hash equals the base run's and that
 *    the base run read as `stable`. A route in tier 1 stays there.
 *
 * The result depends on the set of routes, not on the order they arrive in.
 */
export function orderForMeasuring(
  routes: readonly DiscoveredRoute[],
  input: MeasureOrderInput
): OrderedRoute[] {
  const configured = new Set(input.configured ?? []);
  const sorted = [...routes].sort(byPath);

  const flagged: OrderedRoute[] = [];
  const perRequest: OrderedRoute[] = [];
  const unchanged: OrderedRoute[] = [];
  const groups = new Map<string, DiscoveredRoute[]>();
  for (const route of sorted) {
    if (inHistoryTier(route, input.history)) {
      flagged.push({ ...route, tier: "history" });
    } else if (isUnchanged(route, input)) {
      unchanged.push({ ...route, tier: "unchanged" });
    } else if (input.modeOf(route) === "static") {
      const members = groups.get(groupOf(route));
      if (members === undefined) {
        groups.set(groupOf(route), [route]);
      } else {
        members.push(route);
      }
    } else {
      perRequest.push({ ...route, tier: "per-request" });
    }
  }

  // One representative per route kind; members keep the first-segment order.
  const byKind = new Map<string, DiscoveredRoute[]>();
  for (const members of groups.values()) {
    for (const route of members) {
      const all = byKind.get(route.kind);
      if (all === undefined) {
        byKind.set(route.kind, [route]);
      } else {
        all.push(route);
      }
    }
  }
  const chosenRoutes = new Set<DiscoveredRoute>();
  const representatives: OrderedRoute[] = [];
  for (const all of byKind.values()) {
    const ordered = [...all].sort(byPath);
    const chosen = ordered.find((route) => configured.has(route.path)) ?? ordered[0];
    if (chosen === undefined) {
      continue;
    }
    chosenRoutes.add(chosen);
    representatives.push({ ...chosen, tier: "static-representative" });
  }
  representatives.sort(byPath);

  const remaining: DiscoveredRoute[][] = [];
  for (const key of [...groups.keys()].sort((a, b) => a.localeCompare(b))) {
    remaining.push((groups.get(key) ?? []).filter((route) => !chosenRoutes.has(route)));
  }
  const members: OrderedRoute[] = [];
  for (let round = 0; remaining.some((queue) => queue.length > round); round += 1) {
    for (const queue of remaining) {
      const next = queue[round];
      if (next !== undefined) {
        members.push({ ...next, tier: "static-member" });
      }
    }
  }

  return [...flagged, ...perRequest, ...representatives, ...members, ...unchanged];
}
