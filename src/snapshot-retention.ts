import { readdir, rm, stat } from "node:fs/promises";
import path from "node:path";

/**
 * Heap snapshots hold whatever was in the measured process: tokens, cookies
 * from configured headers, user data. A route that comes back `stable` or
 * `pressure` is never diffed, so its snapshots are tens of MB per pass (53 MB
 * on the #97938 slug route) that only add risk; runs accumulate them forever.
 */

const SNAPSHOT = ".heapsnapshot";

/** A run directory name: the ISO start time with `:` and `.` replaced. */
const RUN_DIR = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/;

/** Whether a route's snapshots are worth keeping once its verdict is known. */
export function keepsSnapshots(
  verdict: string,
  options: { diffAll?: boolean; keepSnapshots?: boolean }
): boolean {
  if (options.diffAll === true || options.keepSnapshots === true) {
    return true;
  }
  return verdict !== "stable" && verdict !== "pressure";
}

/**
 * Deletes the snapshots of every pass of one route: its directory
 * (`01-slug-…`) and its pass directories (`01-slug-…-resolve`, `-settle`).
 * Returns the bytes removed. Nothing but `.heapsnapshot` files is touched.
 */
export async function removeRouteSnapshots(workDir: string, routeDir: string): Promise<number> {
  let removed = 0;
  const entries = await readdir(workDir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || (entry.name !== routeDir && !entry.name.startsWith(`${routeDir}-`))) {
      continue;
    }
    const dir = path.join(workDir, entry.name);
    for (const file of await readdir(dir)) {
      if (!file.endsWith(SNAPSHOT)) {
        continue;
      }
      const target = path.join(dir, file);
      removed += (await stat(target)).size;
      await rm(target, { force: true });
    }
  }
  return removed;
}

/**
 * Deletes the oldest run directories under `outputDir` beyond the `keep` most
 * recent. Only directories named like a run's start time are counted or
 * removed: bisect workspaces, configs and anything else there stay.
 */
export async function pruneRuns(outputDir: string, keep: number): Promise<string[]> {
  const runs = (await readdir(outputDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && RUN_DIR.test(entry.name))
    .map((entry) => entry.name)
    .sort();
  const stale = runs.slice(0, Math.max(0, runs.length - keep));
  for (const name of stale) {
    await rm(path.join(outputDir, name), { recursive: true, force: true });
  }
  return stale;
}

/** The snapshots left under a run directory, for the closing notice. */
export async function snapshotsLeft(workDir: string): Promise<number> {
  let count = 0;
  for (const entry of await readdir(workDir, { withFileTypes: true, recursive: true })) {
    if (entry.isFile() && entry.name.endsWith(SNAPSHOT)) {
      count += 1;
    }
  }
  return count;
}

/** What the CLI says when a run kept snapshots. */
export function snapshotNotice(count: number, workDir: string): string {
  return (
    `${count} heap snapshot(s) kept under ${workDir}: they hold what was in the process's memory ` +
    `(tokens, cookies, user data). Do not attach them to public issues; run.json is enough`
  );
}
