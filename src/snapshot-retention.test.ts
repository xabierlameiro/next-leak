import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { renderHtmlReport } from "./html-report.js";
import { renderIssueMarkdown } from "./issue-report.js";
import { makeRunReport } from "./run-report.fixture.js";
import {
  keepsSnapshots,
  pruneRuns,
  diskShortfall,
  removeRouteSnapshots,
  snapshotNotice,
  snapshotsLeft,
} from "./snapshot-retention.js";

async function runDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "next-leak-retention-"));
  for (const sub of ["01-slug-201894", "01-slug-201894-resolve", "01-slug-201894-settle", "02-about-1a2b3c"]) {
    await mkdir(path.join(dir, sub));
    await writeFile(path.join(dir, sub, "baseline.heapsnapshot"), "x".repeat(1024));
    await writeFile(path.join(dir, sub, "after.heapsnapshot"), "x".repeat(2048));
  }
  await writeFile(path.join(dir, "01-slug-201894", "notes.txt"), "kept");
  return dir;
}

describe("keepsSnapshots", () => {
  it("keeps what a finding can use, drops what is never diffed", () => {
    expect(keepsSnapshots("leak", {})).toBe(true);
    expect(keepsSnapshots("saturating", {})).toBe(true);
    expect(keepsSnapshots("inconclusive", {})).toBe(true);
    expect(keepsSnapshots("stable", {})).toBe(false);
    expect(keepsSnapshots("pressure", {})).toBe(false);
  });

  it("keeps everything when asked", () => {
    expect(keepsSnapshots("stable", { keepSnapshots: true })).toBe(true);
    expect(keepsSnapshots("pressure", { diffAll: true })).toBe(true);
  });
});

describe("removeRouteSnapshots", () => {
  it("removes every pass's snapshots of one route and nothing else", async () => {
    const dir = await runDir();
    const removed = await removeRouteSnapshots(dir, "01-slug-201894");
    expect(removed).toBe(3 * 3072);
    expect(await readdir(path.join(dir, "01-slug-201894"))).toEqual(["notes.txt"]);
    expect(await readdir(path.join(dir, "01-slug-201894-settle"))).toEqual([]);
    expect((await readdir(path.join(dir, "02-about-1a2b3c"))).sort()).toEqual([
      "after.heapsnapshot",
      "baseline.heapsnapshot",
    ]);
  });

  it("does not take a route whose name only starts the same", async () => {
    const dir = await runDir();
    await mkdir(path.join(dir, "01-slug-2018940"));
    await writeFile(path.join(dir, "01-slug-2018940", "after.heapsnapshot"), "x");
    await removeRouteSnapshots(dir, "01-slug-201894");
    expect(await readdir(path.join(dir, "01-slug-2018940"))).toEqual(["after.heapsnapshot"]);
  });
});

describe("pruneRuns", () => {
  it("removes the oldest run directories beyond the limit, and only run directories", async () => {
    const out = await mkdtemp(path.join(tmpdir(), "next-leak-runs-"));
    const runs = [
      "2026-11-30T10-00-00-000Z",
      "2026-12-01T09-00-00-000Z",
      "2026-12-01T10-00-00-000Z",
      "2026-12-01T11-00-00-000Z",
    ];
    for (const name of [...runs, "bisect-16.4.2-16.4.3"]) await mkdir(path.join(out, name));
    await writeFile(path.join(out, "next-leak.config.json"), "{}");

    expect(await pruneRuns(out, 2)).toEqual(runs.slice(0, 2));
    expect((await readdir(out)).sort()).toEqual(
      [...runs.slice(2), "bisect-16.4.2-16.4.3", "next-leak.config.json"].sort()
    );
    expect(await pruneRuns(out, 5)).toEqual([]);
  });
});

describe("snapshotsLeft and snapshotNotice", () => {
  it("counts what is left and says it can hold secrets", async () => {
    const dir = await runDir();
    expect(await snapshotsLeft(dir)).toBe(8);
    const notice = snapshotNotice(8, dir);
    expect(notice).toContain(`8 heap snapshot(s) kept under ${dir}`);
    expect(notice).toContain("tokens, cookies, user data");
    expect(notice).toContain("Do not attach them to public issues");
  });
});

// The reports are written to be shared; a snapshot is not. Neither report may
// carry what a snapshot holds, only where it is.
describe("reports and snapshot content", () => {
  it("name the snapshot files but never include what is in them", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "next-leak-secret-"));
    const secret = "session=SECRET-COOKIE-4f2c";
    const baselineSnapshot = path.join(dir, "baseline.heapsnapshot");
    const afterSnapshot = path.join(dir, "after.heapsnapshot");
    await writeFile(baselineSnapshot, secret);
    await writeFile(afterSnapshot, secret);
    const run = makeRunReport();
    run.routes = run.routes.map((route) =>
      route.status === "measured" ? { ...route, baselineSnapshot, afterSnapshot } : route
    );
    const measured = run.routes.filter((route) => route.status === "measured");
    expect(measured.length).toBeGreaterThan(0);
    const issue = measured.map((route) => (route.status === "measured" ? renderIssueMarkdown(route, run) : "")).join("\n");
    expect(issue).toContain("after.heapsnapshot");
    expect(issue).not.toContain(secret);
    expect(renderHtmlReport(run)).not.toContain(secret);
  });
});

describe("diskShortfall", () => {
  const MB = 1024 * 1024;
  const free = (bytes: number) => () => ({ bavail: bytes / 4096, bsize: 4096 });

  it("lets a route run when two snapshots of the heap and a margin fit", () => {
    // cal.com: the server holds about 250 MB after a collection.
    expect(diskShortfall("/run", 250 * MB, free(800 * MB))).toBeNull();
    expect(diskShortfall("/run", 0, free(300 * MB))).toBeNull();
  });

  it("names the free space and what the next route needs when they do not", () => {
    const reason = diskShortfall("/run", 250 * MB, free(700 * MB));
    expect(reason).toContain("/run has 700 MB free");
    expect(reason).toContain("about 756 MB");
    expect(reason).toContain("--output");
  });

  it("does not stop a run over a volume it cannot read", () => {
    expect(
      diskShortfall("/run", 250 * MB, () => {
        throw new Error("ENOSYS");
      })
    ).toBeNull();
  });
});
