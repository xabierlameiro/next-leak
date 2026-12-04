const PROBE_TIMEOUT_MS = 10_000;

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
  headers: Record<string, string> | undefined
): Promise<readonly string[]> {
  const kept: string[] = [];
  for (const path of paths) {
    try {
      const response = await fetch(`${origin}${path}`, {
        redirect: "manual",
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
        ...(headers !== undefined && { headers }),
      });
      await response.body?.cancel();
      if (response.ok) {
        kept.push(path);
      }
    } catch {
      // Unanswered counts as not answering.
    }
  }
  return kept.length === 0 ? paths : kept;
}
