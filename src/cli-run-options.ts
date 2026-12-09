import type { CliRunOptions } from "./cli-args.js";
import type { RunOptions } from "./run-types.js";
import type { TrendVerdict } from "./trend.js";
import type { SelfCheckOptions } from "./self-check.js";

/**
 * How each route is loaded and judged, from the command line: everything a
 * run and a bisect share. Where to measure, which routes and on which Node
 * are each command's own business.
 */
export function measurementOptionsFrom(
  options: CliRunOptions
): Partial<Omit<RunOptions, "appDir" | "bootstrapPath">> {
  // The exact profile the real-app revalidation ran with (22 routes, zero
  // false positives): fast enough to finish over coffee. It matches the
  // default cycle count — what it trades away is traffic per cycle, so the
  // gate sits on its noise floor and the run is less sensitive to slow leaks.
  // Explicit flags override it, so `--quick --cycles 6` works.
  const quickPreset =
    options.quick || options.ci ? { loadRequests: 2000, cycles: 4, idleMs: 8000 } : {};
  // A CI job is read by its exit code, so a second pass is spent only where it
  // can change it: on a verdict the job fails on, and on one that could not be
  // called and may turn into it. A `saturating` or `stable` first pass is kept
  // as it is, which is where a slow leak that needs sixteen cycles is missed.
  const ciPreset = options.ci
    ? { secondPassFor: [...new Set<TrendVerdict>([...(options.failOn ?? ["leak"]), "inconclusive"])] }
    : {};
  return {
    ...quickPreset,
    ...ciPreset,
    ...(options.cycles !== null && { cycles: options.cycles }),
    ...(options.confirmBudgetMinutes !== null && {
      confirmBudgetMs: options.confirmBudgetMinutes * 60_000,
    }),
    ...(options.requests !== null && { loadRequests: options.requests }),
    ...(options.connections !== null && { connections: options.connections }),
    ...(options.idleSeconds !== null && { idleMs: options.idleSeconds * 1000 }),
    ...(options.warmupRequests !== null && { warmupRequests: options.warmupRequests }),
    ...(options.maxOldSpaceMb !== null && { maxOldSpaceMb: options.maxOldSpaceMb }),
    ...(options.readyTimeoutSeconds !== null && {
      readyTimeoutMs: options.readyTimeoutSeconds * 1000,
    }),
    ...(options.diffAll && { diffAll: true }),
    ...(options.keepSnapshots && { keepSnapshots: true }),
    ...(options.keepRuns !== null && { keepRuns: options.keepRuns }),
    ...(options.noResolve && { resolveInconclusive: false }),
  };
}

/**
 * The load the self-check plants its leak under: the run's own, presets such
 * as `--quick` included, so a run is vouched for under the load it measures
 * with.
 */
export function selfCheckOptionsFrom(
  options: CliRunOptions
): Omit<SelfCheckOptions, "bootstrapPath" | "appPort"> {
  const { loadRequests, connections, idleMs, warmupRequests, maxOldSpaceMb, cycles } =
    measurementOptionsFrom(options);
  return {
    ...(loadRequests !== undefined && { loadRequests }),
    ...(connections !== undefined && { connections }),
    ...(idleMs !== undefined && { idleMs }),
    ...(warmupRequests !== undefined && { warmupRequests }),
    ...(maxOldSpaceMb !== undefined && { maxOldSpaceMb }),
    ...(cycles !== undefined && { cycles }),
  };
}

/** Minutes a `--quick` or `--ci` run may take when no `--budget` says otherwise. */
export const DEFAULT_BUDGET_MINUTES = 30;

/**
 * The time budget of a run in minutes, or null for none.
 *
 * Measured 2026-12-09 with `--quick`: mui/material-ui docs (522 routes) printed
 * 3.8-10.8 h and did 21 routes in ~25 min; supabase www (104 measurable) did 6
 * in ~26 min. A CI job cannot take hours, so the presets get a default. `--all`
 * and `--budget 0` lift it. A run of `--routes` asked for exactly those routes,
 * so only an explicit `--budget` limits it.
 */
export function budgetMinutesFor(options: CliRunOptions): number | null {
  if (options.all) {
    return null;
  }
  if (options.budgetMinutes !== null) {
    return options.budgetMinutes > 0 ? options.budgetMinutes : null;
  }
  if (options.routes !== null) {
    return null;
  }
  return options.quick || options.ci ? DEFAULT_BUDGET_MINUTES : null;
}
