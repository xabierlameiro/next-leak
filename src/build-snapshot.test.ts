import { mkdir, mkdtemp, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  bracketedShare,
  clearPendingCapture,
  collectSnapshotPair,
  decideCapture,
  discardPendingSnapshotsSync,
  discardSnapshots,
  registerPendingCapture,
  snapshotsWrittenBy,
  PARSEABLE_WORKER_RSS_BYTES,
} from "./build-snapshot.js";

vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return { ...real, rename: vi.fn(real.rename) };
});

const MB = 1024 * 1024;

const tempDir = (): Promise<string> => mkdtemp(path.join(tmpdir(), "next-leak-snap-"));

// The capture window is not a preference, it is what the parse limit leaves:
// measured on the #97464 repro, a worker past ~1 GB writes a snapshot bigger
// than a V8 string can hold, so both captures have to happen below it.
describe("decideCapture", () => {
  it("waits until the worker has loaded its own module graph", () => {
    expect(decideCapture(40 * MB, "waiting", null)).toBe("wait");
    expect(decideCapture(200 * MB, "waiting", null)).toBe("take-baseline");
  });

  it("gives up on a worker first seen above the parse limit", () => {
    expect(decideCapture(PARSEABLE_WORKER_RSS_BYTES + 1, "waiting", null)).toBe("give-up");
  });

  // The second capture aims as late as the parse limit allows. Firing it at
  // the growth floor instead put both snapshots below the worker's first
  // sampled level on the #97464 repro, and the diff reported the worker
  // booting rather than generating pages.
  it("waits for the target rather than firing at the growth floor", () => {
    expect(decideCapture(340 * MB, "baseline-taken", 200 * MB)).toBe("wait");
    expect(decideCapture(PARSEABLE_WORKER_RSS_BYTES, "baseline-taken", 200 * MB)).toBe(
      "take-after"
    );
  });

  it("does not fire at the target when the pair would span too little", () => {
    const nearLimit = PARSEABLE_WORKER_RSS_BYTES - 1;
    expect(decideCapture(nearLimit, "baseline-taken", nearLimit - 1 * MB)).toBe("wait");
  });

  // Taking it anyway produced a 1.49 GB file on the #97464 repro and stalled
  // the build for ninety minutes writing it. Past the limit there is nothing
  // worth capturing, however much the pair would have spanned.
  it("gives up rather than capture past the parse limit", () => {
    expect(decideCapture(PARSEABLE_WORKER_RSS_BYTES + 1, "baseline-taken", 200 * MB)).toBe(
      "give-up"
    );
    expect(
      decideCapture(PARSEABLE_WORKER_RSS_BYTES + 1, "baseline-taken", PARSEABLE_WORKER_RSS_BYTES)
    ).toBe("give-up");
  });

  it("does nothing more once the pair is taken", () => {
    expect(decideCapture(3000 * MB, "pair-taken", 200 * MB)).toBe("wait");
    expect(decideCapture(3000 * MB, "missed", null)).toBe("wait");
  });
});

// V8 names the file after the pid, which is the only thing keeping two workers
// of the same build from overwriting each other.
describe("snapshotsWrittenBy", () => {
  const names = [
    "Heap.20260819.013329.17770.0.001.heapsnapshot",
    "Heap.20260819.013512.17770.0.002.heapsnapshot",
    "Heap.20260819.013400.99999.0.001.heapsnapshot",
    "notes.md",
  ];

  it("matches only the given worker, in capture order", () => {
    expect(snapshotsWrittenBy(17770, names)).toEqual([
      "Heap.20260819.013329.17770.0.001.heapsnapshot",
      "Heap.20260819.013512.17770.0.002.heapsnapshot",
    ]);
  });

  it("does not confuse one worker for another", () => {
    expect(snapshotsWrittenBy(99999, names)).toEqual([
      "Heap.20260819.013400.99999.0.001.heapsnapshot",
    ]);
    expect(snapshotsWrittenBy(1234, names)).toEqual([]);
  });
});

describe("collectSnapshotPair", () => {
  it("moves both files out of the project", async () => {
    const appDir = await tempDir();
    const outDir = await tempDir();
    await writeFile(path.join(appDir, "Heap.20260819.013329.500.0.001.heapsnapshot"), "a");
    await writeFile(path.join(appDir, "Heap.20260819.013512.500.0.002.heapsnapshot"), "b");

    const pair = await collectSnapshotPair(appDir, outDir, 500);

    expect(pair).not.toBeNull();
    expect(path.basename(pair?.baselineFile ?? "")).toBe("worker-500-baseline.heapsnapshot");
    // Nothing of ours is left behind in the user's source tree.
    expect((await readdir(appDir)).filter((n) => n.endsWith(".heapsnapshot"))).toEqual([]);
    expect((await readdir(outDir)).sort()).toEqual([
      "worker-500-after.heapsnapshot",
      "worker-500-baseline.heapsnapshot",
    ]);
  });

  // The first rename can succeed and the second fail. Whatever moved is then
  // outside the directory `discardSnapshots` sweeps, so this is the only
  // chance to take it back.
  it("takes back a half-moved pair when the second move fails", async () => {
    const appDir = await tempDir();
    const outDir = await tempDir();
    await writeFile(path.join(appDir, "Heap.20260819.013329.500.0.001.heapsnapshot"), "a");
    await writeFile(path.join(appDir, "Heap.20260819.013512.500.0.002.heapsnapshot"), "b");
    // A directory where the second file should go makes that rename fail while
    // the first has already happened.
    await mkdir(path.join(outDir, "worker-500-after.heapsnapshot"), { recursive: true });

    expect(await collectSnapshotPair(appDir, outDir, 500)).toBeNull();

    expect((await readdir(outDir)).filter((n) => n.endsWith("baseline.heapsnapshot"))).toEqual([]);
  });

  // What `rename` answers when `--output` is on another volume, which is where
  // the low-disk warning sends the run.
  describe("to another volume", () => {
    const crossDevice = Object.assign(new Error("EXDEV: cross-device link not permitted"), { code: "EXDEV" });
    afterEach(() => {
      vi.mocked(rename).mockReset();
    });

    it("copies the pair and leaves nothing in the project", async () => {
      vi.mocked(rename).mockRejectedValue(crossDevice);
      const appDir = await tempDir();
      const outDir = await tempDir();
      await writeFile(path.join(appDir, "Heap.20260819.013329.500.0.001.heapsnapshot"), "a");
      await writeFile(path.join(appDir, "Heap.20260819.013512.500.0.002.heapsnapshot"), "b");

      const pair = await collectSnapshotPair(appDir, outDir, 500);

      expect(await readFile(pair?.baselineFile ?? "", "utf8")).toBe("a");
      expect(await readFile(pair?.afterFile ?? "", "utf8")).toBe("b");
      expect(await readdir(appDir)).toEqual([]);
    });

    it("does not copy when the move failed for another reason", async () => {
      vi.mocked(rename).mockRejectedValue(Object.assign(new Error("EACCES"), { code: "EACCES" }));
      const appDir = await tempDir();
      const outDir = await tempDir();
      await writeFile(path.join(appDir, "Heap.20260819.013329.500.0.001.heapsnapshot"), "a");
      await writeFile(path.join(appDir, "Heap.20260819.013512.500.0.002.heapsnapshot"), "b");

      expect(await collectSnapshotPair(appDir, outDir, 500)).toBeNull();
      expect(await readdir(outDir)).toEqual([]);
    });
  });

  it("returns null when only one snapshot ever landed", async () => {
    const appDir = await tempDir();
    const outDir = await tempDir();
    await writeFile(path.join(appDir, "Heap.20260819.013329.500.0.001.heapsnapshot"), "a");

    expect(await collectSnapshotPair(appDir, outDir, 500)).toBeNull();
  });
});

describe("discardSnapshots", () => {
  it("removes what a failed capture left in the project", async () => {
    const appDir = await tempDir();
    await writeFile(path.join(appDir, "Heap.20260819.013329.500.0.001.heapsnapshot"), "a");
    await writeFile(path.join(appDir, "keep.txt"), "keep");

    await discardSnapshots(appDir, 500);

    expect((await readdir(appDir)).sort()).toEqual(["keep.txt"]);
  });
});

// The share is what stops a reader treating the attributed bytes as the whole
// curve, so it has to be honest at both ends.
describe("bracketedShare", () => {
  it("reports the fraction of observed growth the pair spans", () => {
    expect(bracketedShare(200 * MB, 1000 * MB, 3400 * MB)).toBeCloseTo(0.25, 2);
  });

  it("never exceeds one or falls below zero", () => {
    expect(bracketedShare(200 * MB, 3400 * MB, 3400 * MB)).toBe(1);
    expect(bracketedShare(200 * MB, 100 * MB, 3400 * MB)).toBe(0);
  });

  it("treats a flat worker as fully bracketed rather than dividing by zero", () => {
    expect(bracketedShare(200 * MB, 200 * MB, 200 * MB)).toBe(1);
  });
});

// A second Ctrl+C exits the process outright, skipping every await that would
// have removed these files.
describe("discardPendingSnapshotsSync", () => {
  it("sweeps the registered worker's snapshots and nothing else", async () => {
    const appDir = await tempDir();
    await writeFile(path.join(appDir, "Heap.20260819.013329.500.0.001.heapsnapshot"), "a");
    await writeFile(path.join(appDir, "Heap.20260819.013400.999.0.001.heapsnapshot"), "b");
    await writeFile(path.join(appDir, "keep.txt"), "keep");
    registerPendingCapture(appDir, 500);

    discardPendingSnapshotsSync();

    expect((await readdir(appDir)).sort()).toEqual([
      "Heap.20260819.013400.999.0.001.heapsnapshot",
      "keep.txt",
    ]);
  });

  it("does nothing when the capture already finished", async () => {
    const appDir = await tempDir();
    await writeFile(path.join(appDir, "Heap.20260819.013329.500.0.001.heapsnapshot"), "a");
    registerPendingCapture(appDir, 500);
    clearPendingCapture();

    discardPendingSnapshotsSync();

    expect((await readdir(appDir)).length).toBe(1);
  });

  it("survives a directory it cannot read", () => {
    registerPendingCapture("/definitely/not/a/directory", 500);

    expect(() => discardPendingSnapshotsSync()).not.toThrow();
  });
});
