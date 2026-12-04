import { statfsSync } from "node:fs";
import { readdir, rm, stat } from "node:fs/promises";
import path from "node:path";

/**
 * Heap snapshots hold whatever was in the measured process: tokens, cookies
 * from configured headers, user data. A route that comes back `stable` or
 * `pressure` is never diffed, so its snapshots are tens of MB per pass (53 MB
 * on the #97938 slug route) that only add risk; runs accumulate them forever.
 */

const SNAPSHOT = ".heapsnapshot";

const MB = 1024 * 1024;

/** A route takes a baseline and an after snapshot, each about the size of the heap. */
const SNAPSHOTS_PER_ROUTE = 2;

/** Room kept beyond the snapshots themselves, for run.json and the report. */
const DISK_MARGIN_BYTES = 256 * MB;

type FreeSpace = (directory: string) => { bavail: number; bsize: number };

/**
 * Why the next route cannot be measured for lack of disk, or null when there
 * is room. Measured on cal.com: with a 250 MB heap the run wrote snapshots
 * until the volume had 0 MB, every later route failed, and saving run.json
 * threw ENOSPC.
 */
export function diskShortfall(
  workDir: string,
  heapBytes: number,
  statfs: FreeSpace = statfsSync
): string | null {
  let free: number;
  try {
    const { bavail, bsize } = statfs(workDir);
    free = bavail * bsize;
  } catch {
    return null;
  }
  const needed = heapBytes * SNAPSHOTS_PER_ROUTE + DISK_MARGIN_BYTES;
  if (free >= needed) {
    return null;
  }
  return (
    `the disk holding ${workDir} has ${Math.round(free / MB)} MB free and the next route needs about ` +
    `${Math.round(needed / MB)} MB for its heap snapshots — free space or point --output at another volume`
  );
}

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
  const passDirs = (await readdir(workDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .filter((entry) => entry.name === routeDir || entry.name.startsWith(`${routeDir}-`))
    .map((entry) => path.join(workDir, entry.name));
  const snapshots = (
    await Promise.all(
      passDirs.map(async (dir) =>
        (await readdir(dir)).filter((file) => file.endsWith(SNAPSHOT)).map((file) => path.join(dir, file))
      )
    )
  ).flat();
  const sizes = await Promise.all(
    snapshots.map(async (file) => {
      const { size } = await stat(file);
      await rm(file, { force: true });
      return size;
    })
  );
  return sizes.reduce((total, size) => total + size, 0);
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
    // Fixed-width ISO times: lexical order is time order.
    .sort((a, b) => a.localeCompare(b));
  const stale = runs.slice(0, Math.max(0, runs.length - keep));
  await Promise.all(stale.map((name) => rm(path.join(outputDir, name), { recursive: true, force: true })));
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
