import { probeInit, type RouteRequest } from "./route-config.js";

/** Generous on purpose: the probes go out together, and a slow page is not a missing one. */
const PROBE_TIMEOUT_MS = 30_000;

/**
 * The listed paths that answer 2xx, in order; all of them when none does.
 *
 * A build's prerendered paths are not all servable as they stand: on
 * tailwindcss.com, 2 of the 23 paths under
 * `/docs/installation/framework-guides/[...slug]` are sources of the app's own
 * `redirects()` and answer 307, which put 18 of 200 warm-up requests over the
 * error budget and failed a route whose other 21 paths serve fine. When nothing
 * answers, the list comes back whole so the load fails and explains why.
 */
export async function answeringPaths(
  origin: string,
  paths: readonly string[],
  headers: Record<string, string> | undefined,
  request?: RouteRequest
): Promise<readonly string[]> {
  const answers = await Promise.all(paths.map((path) => answers2xx(`${origin}${path}`, headers, request)));
  const kept = paths.filter((_, index) => answers[index] === true);
  return kept.length === 0 ? paths : kept;
}

async function answers2xx(
  url: string,
  headers: Record<string, string> | undefined,
  request: RouteRequest | undefined
): Promise<boolean> {
  try {
    const response = await fetch(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      // Asked the way the load will ask: a path that answers a GET says
      // nothing about whether it answers the POST the route is measured with.
      ...probeInit(request),
      ...(headers !== undefined && { headers }),
    });
    await response.body?.cancel();
    return response.ok;
  } catch {
    // Unanswered counts as not answering.
    return false;
  }
}
