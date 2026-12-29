import path from "node:path";
import { describe, expect, it } from "vitest";
import { judgeTrend } from "./judge.js";
import type { DiscoveredRoute } from "./manifests.js";
import { measureRepeatedly, repeatQueued, type PendingRepetition } from "./route-passes.js";
import { HeapExhaustedError, type RitualOptions, type RitualResult } from "./ritual.js";
import type { MeasuredRoute, MeasurementContext, RunOptions } from "./run-types.js";

const MB = 1024 * 1024;
const route = { path: "/x" } as DiscoveredRoute;
const cycles = [1, 2, 3, 4].map((n) => `cycle ${n}`);
const FLAT = [43, 39, 39, 39, 39];
/** Decelerating growth over the gate: `saturating` once the peaks stop hiding it. */
const BENDING = [40, 40, 42, 43, 43.5];

function pass(rssMb: number, options: { heaps?: number[]; peakHeapMb?: number } = {}): RitualResult {
  const memorySamples = (options.heaps ?? FLAT).map((heap) => ({
    gcExposed: true,
    heapUsed: heap * MB,
    rss: 400 * MB,
    external: 5 * MB,
    arrayBuffers: 0,
  }));
  const peaks = cycles.map((phase, index) => ({
    phase,
    heapUsed: (options.peakHeapMb ?? 120) * MB,
    external: 5 * MB,
    arrayBuffers: 0,
    rss: (rssMb + index) * MB,
    polls: 20,
  }));
  return {
    route: "/x",
    timings: cycles.map((phase) => ({ phase: `${phase} load`, seconds: 10 })),
    loadOutcomes: cycles.map((phase) => ({ phase, sent: 2000, ok2xx: 2000, non2xx: 0, errors: 0, timeouts: 0 })),
    settleOutcomes: cycles.map((phase) => ({ phase, status: "settled", polls: 3 })),
    samples: memorySamples.map((entry) => entry.heapUsed),
    memorySamples,
    peaks,
    unreclaimedSamples: [],
    unreclaimedTrend: { verdict: "inconclusive", growthPerCycle: 0, deltas: [] },
    baselineSnapshot: "before",
    afterSnapshot: "after",
    requestsPerCycle: 2000,
    trend: judgeTrend({ memorySamples, peaks, requestsPerCycle: 2000, maxOldSpaceMb: 512 }),
  } as unknown as RitualResult;
}

const outOfHeap = (heaps: number[]) =>
  new HeapExhaustedError("gone", {
    memorySamples: heaps.map((heap) => ({ gcExposed: true, heapUsed: heap * MB, rss: 0, external: 0, arrayBuffers: 0 })),
    peaks: [],
    unreclaimedSamples: [],
    cyclesCompleted: 0,
    cyclesRequested: 4,
    requestsPerCycle: 2000,
    baselineSnapshot: "",
  });

function harness(
  second: () => RitualResult,
  options: {
    first?: RitualResult;
    run?: Partial<RunOptions>;
    budgetLeftMs?: number;
    diesUnderMb?: number;
  } = {}
) {
  const passes: Array<{ name: string; snapshots: boolean; heapMb: number | undefined }> = [];
  const asked: RitualOptions[] = [];
  const lines: string[] = [];
  const diffs: string[] = [];
  const context = {
    deps: {
      ritual: async (ritual: RitualOptions) => {
        const name = path.basename(ritual.workDir).replace(/^\d+-x/, "");
        passes.push({ name, snapshots: ritual.snapshots !== false, heapMb: ritual.maxOldSpaceMb });
        asked.push(ritual);
        if (options.diesUnderMb !== undefined && (ritual.maxOldSpaceMb ?? 512) < options.diesUnderMb) {
          throw outOfHeap([300]);
        }
        return ritual.snapshots === false ? second() : (options.first ?? pass(540));
      },
      freePort: async () => 1,
      memoryLimit: () => null,
      now: () => 0,
      diff: async (before: string, after: string) => {
        diffs.push(`${before} ${after}`);
        throw new Error("no snapshots here");
      },
    },
    options: { appDir: "/app", bootstrapPath: "b.js", dev: true, secondPassFor: ["leak", "inconclusive"], ...options.run },
    target: { appDir: "/app", standaloneServer: "server.js" },
    workDir: "/work",
    routeConfig: {},
    registry: new Map(),
    nextVersion: null,
    progress: (line: string) => lines.push(line),
    confirmBudget: { remainingMs: Number.POSITIVE_INFINITY },
    ...(options.budgetLeftMs !== undefined && { timeBudget: { minutes: 1, endsAtMs: options.budgetLeftMs } }),
  } as unknown as MeasurementContext;
  return { context, passes, asked, lines, diffs };
}

const measure = async (context: MeasurementContext, queue?: (pending: PendingRepetition) => void) =>
  (await measureRepeatedly(context, route, "/x", 0, "/x", queue)) as MeasuredRoute;

describe("rss pressure is judged on peaks read without a snapshot", () => {
  it("is dropped when a process with no snapshot stays under the ceiling", async () => {
    const { context, passes } = harness(() => pass(350));
    const report = await measure(context);

    expect(passes).toEqual([
      { name: "", snapshots: true, heapMb: undefined },
      { name: "-peaks", snapshots: false, heapMb: undefined },
    ]);
    expect(report.trend.verdict).toBe("stable");
    expect(report.trend).not.toHaveProperty("promotedFrom");
    expect(report.peaks.map((peak) => peak.rss / MB)).toEqual([350, 351, 352, 353]);
    expect(report.peaksRemeasured).toEqual({ firstPassRss: 543 * MB });
    expect(report.unconfirmed).toBeUndefined();
  });

  it("stands when the process with no snapshot reaches the ceiling too", async () => {
    const { context, passes } = harness(() => pass(1300));
    const report = await measure(context);

    expect(passes).toHaveLength(2);
    expect(report.trend).toMatchObject({ verdict: "pressure", promotedFrom: "stable" });
    expect(report.peaks[0]?.rss).toBe(1300 * MB);
  });

  it("keeps the retention evidence of the first pass, and diffs the verdict it was hiding", async () => {
    const { context, diffs } = harness(() => pass(350, { heaps: [10, 10, 10, 10, 10] }), {
      first: pass(540, { heaps: BENDING }),
    });
    const report = await measure(context);

    expect(report.trend.verdict).toBe("saturating");
    expect(report.samples).toEqual(BENDING.map((heap) => heap * MB));
    expect(report.baselineSnapshot).toBe("before");
    expect(diffs).toEqual(["before after"]);
  });

  it.each([
    ["a stable route", pass(350), {}],
    ["pressure on the JS heap, which a snapshot does not raise", pass(300, { peakHeapMb: 450 }), {}],
    ["a run told not to measure again", pass(540), { resolveInconclusive: false }],
  ] as const)("runs no check for %s", async (_name, first, run) => {
    const { context, passes } = harness(() => pass(350), { first, run });
    const report = await measure(context);

    expect(passes).toHaveLength(1);
    expect(report.trend).toEqual(first.trend);
  });

  it("checks every repetition of --repeat, so none disagrees over its own snapshot", async () => {
    const { context, passes } = harness(() => pass(350), { run: { repeat: 2 } });
    const report = await measure(context);

    expect(passes.map((entry) => entry.name)).toEqual(["-rep1", "-rep1-peaks", "-rep2", "-rep2-peaks"]);
    expect(report.repetitions?.map((entry) => entry.verdict)).toEqual(["stable", "stable"]);
  });

  it("measures the peaks under the heap limit of the pass it checks", async () => {
    const { context, passes } = harness(() => pass(350), { run: { maxOldSpaceMb: 1024 } });
    await measure(context);
    expect(passes.map((entry) => entry.heapMb)).toEqual([1024, 1024]);
  });

  it("starts from the connections a slow render moved the first pass to", async () => {
    const { context, asked } = harness(() => pass(350), {
      first: { ...pass(540), slowStart: { connections: 10, renderMs: 900 } } as RitualResult,
    });
    await measure(context);
    expect(asked.map((ritual) => ritual.connections)).toEqual([undefined, 10]);
  });

  it("sets no connections of its own when the first pass ran at the default", async () => {
    const { context, asked } = harness(() => pass(350));
    await measure(context);
    expect(asked[1]).not.toHaveProperty("connections");
    expect(asked[1]).not.toHaveProperty("maxOldSpaceMb");
    expect(asked[1]).not.toHaveProperty("nodePath");
  });

  it("keeps the larger heap a route needed to be measured at all", async () => {
    const { context, passes } = harness(() => pass(350), { diesUnderMb: 1024 });
    const report = await measure(context);
    expect(passes).toEqual([
      { name: "", snapshots: true, heapMb: undefined },
      { name: "-roomier", snapshots: true, heapMb: 2048 },
      { name: "-roomier-peaks", snapshots: false, heapMb: 2048 },
    ]);
    expect(report.trend.verdict).toBe("stable");
  });

  it("checks each Node binary on itself", async () => {
    const binaries = [
      { path: "/node22", version: "22" },
      { path: "/node24", version: "24" },
    ];
    const { context, asked } = harness(() => pass(350), { run: { nodeBinaries: binaries } as Partial<RunOptions> });
    await measure(context);
    expect(asked.map((ritual) => ritual.nodePath)).toEqual(["/node22", "/node22", "/node24", "/node24"]);
  });

  it("does not diff a first pass whose final snapshot failed", async () => {
    const { context, diffs } = harness(() => pass(350), {
      first: { ...pass(540, { heaps: BENDING }), snapshotFailure: "disk full" } as RitualResult,
    });
    const report = await measure(context);
    expect(report.trend.verdict).toBe("saturating");
    expect(report.attributionGap).toEqual({ reason: "snapshot-unavailable", detail: "disk full" });
    expect(diffs).toEqual([]);
  });

  it("queues nothing for a run told not to measure again", async () => {
    const { context } = harness(() => pass(350), { run: { resolveInconclusive: false }, budgetLeftMs: 60_000 });
    const queued: PendingRepetition[] = [];
    const report = await measure(context, (pending) => queued.push(pending));
    expect(queued).toEqual([]);
    expect(report.unconfirmed).toBeUndefined();
  });

  it("keeps the first pass, unconfirmed, when the check does not measure", async () => {
    const { context, lines } = harness(() => {
      throw outOfHeap([]);
    });
    const report = await measure(context);

    expect(report.trend.verdict).toBe("pressure");
    expect(report.unconfirmed).toBe("the peak check did not measure");
    expect(lines.slice(-2)).toEqual([
      "measuring the peaks of /x again in a process with no snapshot: its rss peaks were read after a heap " +
        "snapshot, which raises them (≈ 40s at the pace of the first pass)",
      "the peak check of /x did not measure (gone) — keeping the first pass",
    ]);
  });

  it("does not start a check that would end after the time budget", async () => {
    const { context, passes, lines } = harness(() => pass(350), { budgetLeftMs: 39_000 });
    const report = await measure(context);

    expect(passes).toHaveLength(1);
    expect(report.unconfirmed).toBe("the peak check did not fit in the time budget");
    expect(lines.at(-1)).toBe(
      "not checking the peaks of /x: it would end after the 1 min time budget — " +
        "raise --budget, or --all to measure without one"
    );
  });

  it("waits for the other routes under a time budget, then runs from the queue", async () => {
    const { context, passes } = harness(() => pass(350), { budgetLeftMs: 60_000 });
    const queued: PendingRepetition[] = [];
    const first = await measure(context, (pending) => queued.push(pending));

    expect(passes).toHaveLength(1);
    expect(first.unconfirmed).toBe("the peak check is pending");
    expect(queued.map((pending) => pending.kind)).toEqual(["peak check"]);

    const report = (await repeatQueued(context, queued[0]!, { n: 1, total: 1 })) as MeasuredRoute;
    expect(passes.map((entry) => entry.name)).toEqual(["", "-peaks"]);
    expect(report.trend.verdict).toBe("stable");
    expect(report.unconfirmed).toBeUndefined();
  });
});
