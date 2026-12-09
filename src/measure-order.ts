import type { DiscoveredRoute } from "./manifests.js";
import type { RenderMode } from "./render-mode.js";

export type MeasureTier = "history" | "per-request" | "static-representative" | "static-member";

export type OrderedRoute = DiscoveredRoute & { tier: MeasureTier };

export type MeasureOrderInput = {
  modeOf: (route: DiscoveredRoute) => RenderMode;
  /** Route → verdict of its last measurement in a base run. */
  history?: ReadonlyMap<string, string> | undefined;
  /** Paths with an entry in next-leak.config.json. */
  configured?: Iterable<string> | undefined;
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
 * Router kind plus first path segment, with `/` in a group of its own.
 *
 * A leak in the app's own code lives where code runs on every request. A page
 * prerendered with no revalidation still travels the server's request path
 * (see `discoverPagesRoutes`), so a framework leak shows on any of them and one
 * representative per group sees it.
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
 * 3. `static-representative`: one per group of static routes, the configured
 *    one if any, else the first by path.
 * 4. `static-member`: the rest, one from each group before a second from any.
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
  const groups = new Map<string, DiscoveredRoute[]>();
  for (const route of sorted) {
    if (inHistoryTier(route, input.history)) {
      flagged.push({ ...route, tier: "history" });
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

  const representatives: OrderedRoute[] = [];
  const remaining: DiscoveredRoute[][] = [];
  for (const key of [...groups.keys()].sort((a, b) => a.localeCompare(b))) {
    const members = groups.get(key) ?? [];
    const chosen = members.find((member) => configured.has(member.path)) ?? members[0];
    if (chosen === undefined) {
      continue;
    }
    representatives.push({ ...chosen, tier: "static-representative" });
    remaining.push(members.filter((member) => member !== chosen));
  }
  representatives.sort(byPath);

  const members: OrderedRoute[] = [];
  for (let round = 0; remaining.some((queue) => queue.length > round); round += 1) {
    for (const queue of remaining) {
      const next = queue[round];
      if (next !== undefined) {
        members.push({ ...next, tier: "static-member" });
      }
    }
  }

  return [...flagged, ...perRequest, ...representatives, ...members];
}
