import path from "node:path";
import { describe, expect, it } from "vitest";
import type { DiscoveredRoute } from "./manifests.js";
import { measureRepeatedly, repeatQueued } from "./route-passes.js";
import { HeapExhaustedError, type RitualOptions, type RitualResult } from "./ritual.js";
import { makeRunReport } from "./run-report.fixture.js";
import type { MeasuredRoute, MeasurementContext } from "./run-types.js";
import type { TrendVerdict } from "./trend.js";

const MB = 1024 * 1024;
const route = { path: "/x" } as DiscoveredRoute;

const sample = (heap: number) => ({
  gcExposed: true,
  heapUsed: heap * MB,
  rss: 2 * heap * MB,
  external: 0,
  arrayBuffers: 0,
});

function pass(verdict: TrendVerdict, unsettledCycle: boolean): RitualResult {
  const memorySamples = [300, 302, 304, 306, 308].map(sample);
  const cycles = [1, 2, 3, 4].map((n) => `cycle ${n}`);
  return {
    route: "/x",
    timings: [],
    loadOutcomes: cycles.map((phase) => ({ phase, sent: 5000, ok2xx: 5000, non2xx: 0, errors: 0, timeouts: 0 })),
    settleOutcomes: cycles.map((phase, index) => ({
      phase,
      status: unsettledCycle && index === 0 ? "moving" : "settled",
      polls: 3,
    })),
    samples: memorySamples.map((entry) => entry.heapUsed),
    memorySamples,
    peaks: [],
    unreclaimedSamples: [],
    unreclaimedTrend: { verdict: "inconclusive", growthPerCycle: 0, deltas: [] },
    baselineSnapshot: "before",
    afterSnapshot: "after",
    requestsPerCycle: 5000,
    trend: { verdict, growthPerCycle: verdict === "leak" ? 20 * MB : 0, deltas: [], source: "heap" },
  } as unknown as RitualResult;
}

function contextWith(
  ritual: (options: RitualOptions) => Promise<RitualResult>,
  repeat?: number
): MeasurementContext {
  return {
    deps: {
      ritual,
      freePort: async () => 1,
      memoryLimit: () => null,
      diff: async () => {
        throw new Error("no snapshots here");
      },
    },
    options: { appDir: "/app", bootstrapPath: "b.js", dev: true, ...(repeat !== undefined && { repeat }) },
    target: { appDir: "/app", standaloneServer: "server.js" },
    workDir: "/work",
    routeConfig: {},
    registry: new Map(),
    nextVersion: null,
    progress: () => {},
    confirmBudget: { remainingMs: Number.POSITIVE_INFINITY },
  } as unknown as MeasurementContext;
}

describe("the heap of a pass that follows one given a larger heap", () => {
  it.each([
    [
      "the larger heap when only one of the two passes needed it",
      true,
      [["", undefined], ["-confirm", undefined], ["-confirm-roomier", 2048], ["-settle", 2048]],
    ],
    ["the run's own heap when neither needed more", false, [["", undefined], ["-confirm", undefined], ["-settle", undefined]]],
  ] as const)("settles at %s", async (_name, confirmationDies, expected) => {
    const passes: Array<[string, number | undefined]> = [];
    await measureRepeatedly(
      contextWith(async (options) => {
        const name = path.basename(options.workDir).replace(/^\d+-x/, "");
        passes.push([name, options.maxOldSpaceMb]);
        if (confirmationDies && name === "-confirm") {
          throw new HeapExhaustedError("ran out of heap", {
            memorySamples: [sample(300)],
            peaks: [],
            unreclaimedSamples: [],
            cyclesCompleted: 0,
            cyclesRequested: 4,
            requestsPerCycle: 5000,
            baselineSnapshot: "before",
          });
        }
        return name === "" ? pass("stable", true) : pass("leak", false);
      }),
      route,
      "/x",
      0,
      "/x"
    );

    expect(passes).toEqual(expected);
  });

  it.each([
    ["the confirmation", undefined, [["", undefined], ["-roomier", 2048], ["-confirm", 2048]]],
    ["every repetition", 3, [["-rep1", undefined], ["-rep1-roomier", 2048], ["-rep2", 2048], ["-rep3", 2048]]],
  ] as const)("gives %s the heap the first pass needed", async (_name, repeat, expected) => {
    const passes: Array<[string, number | undefined]> = [];
    const report = await measureRepeatedly(
      contextWith(async (options) => {
        passes.push([path.basename(options.workDir).replace(/^\d+-x/, ""), options.maxOldSpaceMb]);
        if (options.maxOldSpaceMb === undefined) {
          // The first death leaves a baseline over half the limit; a later one, a
          // little under it, would not earn a retry and would stand as the finding.
          const cyclesCompleted = passes.length === 1 ? 0 : 1;
          throw new HeapExhaustedError("ran out of heap", {
            memorySamples: [sample(cyclesCompleted === 0 ? 300 : 250), sample(400)].slice(0, cyclesCompleted + 1),
            peaks: [],
            unreclaimedSamples: [],
            cyclesCompleted,
            cyclesRequested: 4,
            requestsPerCycle: 5000,
            baselineSnapshot: "before",
          });
        }
        return pass("stable", passes.length === 2);
      }, repeat),
      route,
      "/x",
      0,
      "/x"
    );

    expect(passes).toEqual(expected);
    expect(report).toMatchObject({ status: "measured", trend: { verdict: "stable" } });
  });

  it.each([2048, undefined])("re-measures a queued route at the heap of its first pass (%s)", async (heapMb) => {
    const measured = makeRunReport().routes.find((entry) => entry.status === "measured") as MeasuredRoute;
    const first: MeasuredRoute = {
      ...measured,
      trend: { ...measured.trend, verdict: "inconclusive" },
      ...(heapMb !== undefined && { maxOldSpaceMb: heapMb }),
    };
    const limits: Array<number | undefined> = [];
    await repeatQueued(
      contextWith(async (options) => {
        limits.push(options.maxOldSpaceMb);
        return pass("stable", false);
      }),
      {
        kind: "re-measurement",
        reason: "the first pass could not call it",
        route,
        requestPath: "/x",
        index: 0,
        label: "/x",
        first,
        firstPassMs: 1000,
      },
      { n: 1, total: 1 }
    );

    expect(limits).toEqual([heapMb]);
  });
});
