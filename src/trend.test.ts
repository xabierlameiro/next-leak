import { describe, expect, it } from "vitest";
import {
  classifyMemoryTrend,
  classifyTrend,
  minGrowthFor,
  MIN_GROWTH_NOISE_FLOOR,
  theilSenSlope, isLongSeriesLeak, mannKendallP } from "./trend.js";

const MB = 1024 * 1024;
const KIB = 1024;

// The fixtures below are real measurements from the phase-0 manual validation
// (2026-07-20): Next.js 16.0.1 standalone, 5000 requests per cycle, forced GC
// and 25-30s idle before each sample.

describe("classifyTrend", () => {
  it("flags the deliberately leaky route (module-level array) as a leak", () => {
    // /leaky route: baseline, then three cycles.
    const samples = [29.1 * MB, 30.5 * MB, 33.6 * MB, 35.9 * MB];
    const result = classifyTrend(samples);
    expect(result.verdict).toBe("leak");
    expect(result.growthPerCycle).toBeGreaterThan(2 * MB);
  });

  it("classifies a healthy fetch route as stable despite warm-up growth", () => {
    // / route on macOS/Node 24: +2.1 MB on cycle 1 (JIT warm-up), then flat.
    const samples = [29.4 * MB, 31.5 * MB, 32.3 * MB, 32.1 * MB];
    expect(classifyTrend(samples).verdict).toBe("stable");
  });

  it("classifies a healthy route in a Linux container as stable", () => {
    // / route in Docker (node:22-alpine): cycle 3 has transient external noise.
    const samples = [28.0 * MB, 32.3 * MB, 32.1 * MB, 33.2 * MB];
    expect(classifyTrend(samples).verdict).toBe("stable");
  });

  it("returns inconclusive when there are fewer than three cycles", () => {
    const samples = [29.4 * MB, 31.5 * MB, 32.3 * MB];
    expect(classifyTrend(samples).verdict).toBe("inconclusive");
  });

  it("respects a custom growth threshold", () => {
    const samples = [10 * MB, 11 * MB, 11.2 * MB, 11.4 * MB];
    expect(classifyTrend(samples, { minGrowthPerCycle: 0.1 * MB }).verdict).toBe("leak");
    expect(classifyTrend(samples, { minGrowthPerCycle: MB }).verdict).toBe("stable");
  });
});

// The gate used to be a flat 256 KiB per cycle while the headline was
// normalized per 1000 requests. That made the verdict a function of
// `--requests` — a flag advertised as affecting duration — while the number
// printed next to it stayed identical. Same route, same reported rate, two
// different verdicts.
describe("minGrowthFor", () => {
  it("keeps the validated 256 KiB gate at the default 5000 requests per cycle", () => {
    expect(minGrowthFor(5000)).toBe(MIN_GROWTH_NOISE_FLOOR);
    expect(minGrowthFor(5000)).toBe(256 * KIB);
  });

  it("scales with traffic above the default cycle size", () => {
    expect(minGrowthFor(20_000)).toBe(4 * 256 * KIB);
    expect(minGrowthFor(10_000)).toBe(2 * 256 * KIB);
  });

  it("never drops below the noise floor, however little traffic ran", () => {
    // Under ~5000 requests a cycle the run is noise-limited: the instrument
    // cannot resolve growth smaller than its own jitter, so a lower gate would
    // report GC noise as a leak.
    expect(minGrowthFor(2000)).toBe(MIN_GROWTH_NOISE_FLOOR);
    expect(minGrowthFor(300)).toBe(MIN_GROWTH_NOISE_FLOOR);
    expect(minGrowthFor(1)).toBe(MIN_GROWTH_NOISE_FLOOR);
  });

  it("gives one verdict for one leak rate, whatever --requests was", () => {
    // A route retaining ~1 MB per 1000 requests, measured at three cycle
    // sizes. The per-cycle deltas differ by 10x; the leak does not.
    const series = (requestsPerCycle: number): number[] => {
      const perCycle = (requestsPerCycle / 1000) * MB;
      return [10 * MB, 10 * MB + perCycle, 10 * MB + 2 * perCycle, 10 * MB + 3 * perCycle];
    };
    for (const requests of [2000, 5000, 20_000]) {
      const verdict = classifyTrend(series(requests), {
        minGrowthPerCycle: minGrowthFor(requests),
      }).verdict;
      expect(verdict, `${requests} requests per cycle`).toBe("leak");
    }
  });

  it("calls sub-threshold drift stable at every cycle size", () => {
    // 10 KiB per 1000 requests: real drift, but under the gate everywhere.
    const series = (requestsPerCycle: number): number[] => {
      const perCycle = (requestsPerCycle / 1000) * 10 * KIB;
      return [10 * MB, 10 * MB + perCycle, 10 * MB + 2 * perCycle, 10 * MB + 3 * perCycle];
    };
    for (const requests of [2000, 5000, 20_000]) {
      const verdict = classifyTrend(series(requests), {
        minGrowthPerCycle: minGrowthFor(requests),
      }).verdict;
      expect(verdict, `${requests} requests per cycle`).toBe("stable");
    }
  });
});

// The mutation run exposed that no unit test ever produced `inconclusive` —
// the verdict real users get (14 routes on a production app) had no coverage,
// and thresholds were never exercised at their exact boundaries.
describe("classifyTrend boundaries", () => {
  const MIN = 256 * 1024; // DEFAULT_MIN_GROWTH

  it("returns inconclusive on irregular growth: never flat, mean above threshold", () => {
    // The real-world shape (measured on a production app): every cycle grows,
    // none reaches the leak threshold on its own, but the mean does.
    const samples = [10 * MB, 11 * MB, 11 * MB + 3 * MIN, 11 * MB + 3.5 * MIN];
    const result = classifyTrend(samples);
    expect(result.verdict).toBe("inconclusive");
    expect(result.deltas).toHaveLength(2);
  });

  it("treats small consistent growth below the threshold as stable noise", () => {
    const samples = [10 * MB, 11 * MB, 11 * MB + 0.4 * MIN, 11 * MB + 0.8 * MIN];
    expect(classifyTrend(samples).verdict).toBe("stable");
  });

  it("treats a perfectly flat cycle (delta exactly 0) as stable", () => {
    const samples = [10 * MB, 11 * MB, 11 * MB, 11 * MB + 5 * MIN];
    expect(classifyTrend(samples).verdict).toBe("stable");
  });

  it("counts growth exactly at the threshold as leaking", () => {
    const samples = [10 * MB, 11 * MB, 11 * MB + MIN, 11 * MB + 2 * MIN];
    expect(classifyTrend(samples).verdict).toBe("leak");
  });

  it("stays inconclusive when the mean sits exactly at the threshold", () => {
    // deltas: MIN/2 and 3*MIN/2 → mean exactly MIN, and no flat/down cycle.
    const samples = [10 * MB, 11 * MB, 11 * MB + MIN / 2, 11 * MB + 2 * MIN];
    const result = classifyTrend(samples);
    expect(result.growthPerCycle).toBe(MIN);
    expect(result.verdict).toBe("inconclusive");
  });

  it("reports the arithmetic mean of the post-warm-up deltas", () => {
    const samples = [10 * MB, 20 * MB, 24 * MB, 30 * MB];
    // deltas: 4 MB and 6 MB → mean 5 MB
    expect(classifyTrend(samples).growthPerCycle).toBe(5 * MB);
  });

  it("uses 256 KiB as the default threshold", () => {
    const justUnder = [10 * MB, 11 * MB, 11 * MB + MIN - 1, 11 * MB + 2 * MIN - 2];
    const justAt = [10 * MB, 11 * MB, 11 * MB + MIN, 11 * MB + 2 * MIN];
    // One byte below the threshold on every cycle is not a leak…
    expect(classifyTrend(justUnder).verdict).not.toBe("leak");
    // …exactly at it, on every cycle, is.
    expect(classifyTrend(justAt).verdict).toBe("leak");
  });
});

// vercel/next.js#92287 reports 4.3 GB of arrayBuffers with a healthy heap.
// Judging the heap alone would have called that process "stable" on its way
// to an OOM kill.
describe("classifyMemoryTrend", () => {
  const MIN = 256 * 1024;
  const flat = [10 * MB, 11 * MB, 11 * MB, 11 * MB];
  const growing = [1 * MB, 2 * MB, 2 * MB + 5 * MIN, 2 * MB + 10 * MIN];

  it("reports a leak when external memory grows and the heap does not", () => {
    const result = classifyMemoryTrend(flat, growing);
    expect(result.verdict).toBe("leak");
    expect(result.source).toBe("external");
  });

  it("keeps the heap verdict when the heap is the one leaking", () => {
    const result = classifyMemoryTrend(growing, flat);
    expect(result.verdict).toBe("leak");
    expect(result.source).toBe("heap");
  });

  it("stays stable only when both memories are stable", () => {
    const result = classifyMemoryTrend(flat, flat);
    expect(result.verdict).toBe("stable");
  });

  it("takes the worse of the two verdicts", () => {
    // heap inconclusive, external leaking → leak wins.
    const irregular = [10 * MB, 11 * MB, 11 * MB + 3 * MIN, 11 * MB + 3.5 * MIN];
    expect(classifyMemoryTrend(irregular, growing).verdict).toBe("leak");
    // heap stable, external inconclusive → inconclusive wins.
    const externalIrregular = [1 * MB, 2 * MB, 2 * MB + 3 * MIN, 2 * MB + 3.5 * MIN];
    const mixed = classifyMemoryTrend(flat, externalIrregular);
    expect(mixed.verdict).toBe("inconclusive");
    expect(mixed.source).toBe("external");
  });

  it("reports the larger rate when both memories carry the same verdict", () => {
    // Both leak, but the buffers grow four times faster. Headlining the heap's
    // smaller rate is how a route's arrayBuffers never reach the user — the
    // number in the verdict has to be the one that fills the container.
    const slowHeap = [10 * MB, 11 * MB, 12 * MB, 13 * MB];
    const fastExternal = [1 * MB, 5 * MB, 9 * MB, 13 * MB];
    const result = classifyMemoryTrend(slowHeap, fastExternal);

    expect(result.verdict).toBe("leak");
    expect(result.source).toBe("external");
    expect(result.growthPerCycle).toBe(4 * MB);
  });

  it("keeps the heap on a tie when the heap is the faster of the two", () => {
    const fastHeap = [1 * MB, 5 * MB, 9 * MB, 13 * MB];
    const slowExternal = [10 * MB, 11 * MB, 12 * MB, 13 * MB];
    const result = classifyMemoryTrend(fastHeap, slowExternal);

    expect(result.verdict).toBe("leak");
    expect(result.source).toBe("heap");
    expect(result.growthPerCycle).toBe(4 * MB);
  });
});

// vercel/next.js#95094 — "stepwise heap growth". Measured against the real
// reproduction: the heap climbs in steps and pauses, never giving anything
// back. Judging per-cycle deltas alone called this `stable` because three of
// the seven deltas landed on zero, hiding a 110 MB leak.
describe("stepwise growth", () => {
  const MIN = 256 * 1024;

  it("calls a heap that climbs in steps and never recovers a leak", () => {
    // Real measurement: 8 cycles against the #95094 reproduction.
    const samples = [28.7, 40.3, 59.1, 75.9, 75.9, 101.2, 101.2, 139.0, 139.0].map(
      (mb) => mb * MB
    );
    const result = classifyTrend(samples);

    expect(result.verdict).toBe("leak");
    expect(result.growthPerCycle).toBeGreaterThan(10 * MB);
  });

  it("leaves an oscillating route undecided once the dip is dwarfed by the climb", () => {
    // A healthy route gives back a real share of what it took, and this one
    // draws down 20% of net growth — but it also averages 6 MB per cycle,
    // 24x the gate. Give-back only acquits while the growth around it is
    // small; every healthy route ever measured here averaged under 2x.
    const samples = [10 * MB, 20 * MB, 30 * MB, 28 * MB, 38 * MB];
    expect(classifyTrend(samples).verdict).toBe("inconclusive");
  });

  it("still calls a modest oscillating route stable, however small the dip", () => {
    // Same shape, scaled to the magnitude of a real healthy route: 0.3 MB per
    // cycle against the 256 KiB gate.
    const samples = [10 * MB, 20 * MB, 20.5 * MB, 20.4 * MB, 20.9 * MB];
    expect(classifyTrend(samples).verdict).toBe("stable");
  });

  it("needs more than one cycle above the threshold to call it stepwise", () => {
    // One step and one flat cycle is not a pattern — it is a single bump.
    const samples = [10 * MB, 11 * MB, 11 * MB, 11 * MB + 5 * MIN];
    expect(classifyTrend(samples).verdict).toBe("stable");
  });

  it("does not call a flat series a leak just because it never dips", () => {
    const samples = [10 * MB, 11 * MB, 11 * MB, 11 * MB, 11 * MB];
    expect(classifyTrend(samples).verdict).toBe("stable");
  });

  it("ignores a dip smaller than a tenth of the net growth", () => {
    // 100 MB of net growth against a 1 MB give-back is a pause, not a plateau.
    const samples = [10 * MB, 20 * MB, 60 * MB, 59 * MB, 120 * MB];
    expect(classifyTrend(samples).verdict).toBe("leak");
  });

  it("keeps external memory judged by the same rule", () => {
    const flat = [10 * MB, 11 * MB, 11 * MB, 11 * MB];
    const stepwise = [10 * MB, 20 * MB, 40 * MB, 40 * MB, 70 * MB];
    const result = classifyMemoryTrend(flat, stepwise);

    expect(result.verdict).toBe("leak");
    expect(result.source).toBe("external");
  });
});

// An app that dies of OOM must not come back `stable`. The acquittal for a
// flat or negative cycle is bounded by how much the series grew around it.
describe("withdrawn acquittal on large oscillating series", () => {
  // Real measurement, 2026-08-17: the repro of vercel/next.js#97424 measured
  // at 300 requests per cycle. The process was killed at a 512 MB heap cap and
  // again at 1024 MB, and peaked at 4577 MB RSS; this run reported `stable`.
  const ISSUE_97424 = [861.7, 129.4, 253.0, 179.1, 107.1, 184.1, 235.5].map((mb) => mb * MB);
  const GATE_AT_300_REQUESTS = minGrowthFor(300);

  it("leaves the #97424 series undecided instead of calling it stable", () => {
    const result = classifyTrend(ISSUE_97424, { minGrowthPerCycle: GATE_AT_300_REQUESTS });
    expect(result.verdict).toBe("inconclusive");
  });

  it("does not turn the #97424 series into an accusation", () => {
    // A magnitude is not a shape: the evidence defeats the acquittal without
    // supporting a leak verdict.
    const result = classifyTrend(ISSUE_97424, { minGrowthPerCycle: GATE_AT_300_REQUESTS });
    expect(result.verdict).not.toBe("leak");
  });

  it("keeps the measured healthy routes on the acquitted side of the line", () => {
    // The phase-0 fixtures that do reach this branch: both dip, and both
    // average well under 2x the gate. The 8x line has to clear them by a wide
    // margin or the July false positives come back through another door.
    const macos = [29.4 * MB, 31.5 * MB, 32.3 * MB, 32.1 * MB];
    const linux = [28.0 * MB, 32.3 * MB, 32.1 * MB, 33.2 * MB];

    expect(classifyTrend(macos).verdict).toBe("stable");
    expect(classifyTrend(linux).verdict).toBe("stable");
  });

  it("withdraws the acquittal from the same shape scaled up tenfold", () => {
    // Identical curve shape to the healthy Linux fixture, ten times the
    // magnitude. Shape alone no longer decides it.
    const samples = [280 * MB, 323 * MB, 321 * MB, 332 * MB];
    expect(classifyTrend(samples).verdict).toBe("inconclusive");
  });

  it("acquits a large oscillation that ends where it started", () => {
    // Net growth of zero over the analyzed window is a transient, however big
    // the swings: the series has to be going somewhere.
    const samples = [10 * MB, 40 * MB, 90 * MB, 30 * MB, 40 * MB];
    expect(classifyTrend(samples).verdict).toBe("stable");
  });

  it("acquits a large oscillation that ends below where it started", () => {
    const samples = [10 * MB, 40 * MB, 90 * MB, 30 * MB, 35 * MB];
    expect(classifyTrend(samples).verdict).toBe("stable");
  });

  it("withdraws the acquittal on external memory too", () => {
    const flatHeap = [10 * MB, 11 * MB, 11 * MB, 11 * MB, 11 * MB];
    const result = classifyMemoryTrend(flatHeap, ISSUE_97424, {
      minGrowthPerCycle: GATE_AT_300_REQUESTS,
    });

    expect(result.verdict).toBe("inconclusive");
    expect(result.source).toBe("external");
  });
});

describe("saturating growth", () => {
  // Shape taken from the `use cache` route measured on 2026-08-27 against
  // Next 16.3.3: a fresh cache key per request grows every cycle, so `allGrow`
  // alone called it a leak at +603 MB/1000 requests while nothing was leaking.
  it("calls a decelerating series saturating rather than a leak", () => {
    const samples = [28 * MB, 30 * MB, 38 * MB, 42 * MB, 43.5 * MB];
    const result = classifyTrend(samples);
    expect(result.verdict).toBe("saturating");
    expect(result.deltas).toEqual([8 * MB, 4 * MB, 1.5 * MB]);
  });

  it("keeps a linear series a leak", () => {
    const samples = [28 * MB, 30 * MB, 34 * MB, 38 * MB, 42 * MB];
    expect(classifyTrend(samples).verdict).toBe("leak");
  });

  it("keeps a stepwise series a leak, which saturation cannot reach", () => {
    // Cycles below the gate keep this out of `allGrow` entirely.
    const samples = [28 * MB, 30 * MB, 40 * MB, 40 * MB, 50 * MB];
    expect(classifyTrend(samples).verdict).toBe("leak");
  });

  it("keeps a series that stops dead a leak, not saturating", () => {
    // [8, 3, 0] MB. Growth that halts without handing anything back is a
    // staircase, and stepwise detection owns it: a cache that stops is
    // indistinguishable from a leak pausing. Saturation is for curves that
    // bend, not for ones that hit a wall.
    const samples = [28 * MB, 30 * MB, 38 * MB, 41 * MB, 41 * MB];
    expect(classifyTrend(samples).verdict).toBe("leak");
  });

  it("stays a leak when deltas decrease but the last stays above half the first", () => {
    // [8, 6, 5] MB: decelerating, but nowhere near running out.
    const samples = [28 * MB, 30 * MB, 38 * MB, 44 * MB, 49 * MB];
    expect(classifyTrend(samples).verdict).toBe("leak");
  });

  it("needs three cycles before calling a bend", () => {
    // [8, 2] MB decelerates hard, but two deltas are a pair, not a trend.
    const samples = [28 * MB, 30 * MB, 38 * MB, 40 * MB];
    expect(classifyTrend(samples).verdict).toBe("leak");
  });

  it("ranks saturating between inconclusive and stable across memory sources", () => {
    const saturatingSamples = [28 * MB, 30 * MB, 38 * MB, 42 * MB, 43.5 * MB];
    const stableSamples = [10 * MB, 11 * MB, 11.1 * MB, 11.0 * MB, 11.2 * MB];
    const result = classifyMemoryTrend(stableSamples, saturatingSamples);
    expect(result.verdict).toBe("saturating");
    expect(result.source).toBe("external");
  });
});

describe("saturation reached at the tail", () => {
  // Field series, Next 16.3.4 on 2026-09-03: a `use cache` route at 3000
  // requests per cycle, gate 262 144 B. Deltas
  // [598048, 677536, 465744, 435992, 892616, 447464, 252504]. The closing
  // cycle is 96% of the gate, so `allGrow` was false, saturation was never
  // evaluated, and stepwise detection claimed it — a curve that flattens has
  // no drawdown. The verdict was `leak` on a route whose growth had stopped
  // reaching the leak rate. A control fixture with `'use cache'` removed
  // entirely reported the same +0.17 MB/1000 req, so this was never even
  // cache residency.
  const FIELD_SAMPLES = [
    30907912, 32686936, 33284984, 33962520, 34428264, 34864256, 35756872, 36204336, 36456840,
  ];

  it("calls the field series saturating once the tail is admissible", () => {
    const result = classifyTrend(FIELD_SAMPLES, { minGrowthPerCycle: minGrowthFor(3000) });
    expect(result.deltas).toEqual([598048, 677536, 465744, 435992, 892616, 447464, 252504]);
    expect(result.verdict).toBe("saturating");
  });

  it("bends despite stepping up twice on the way down", () => {
    // The same shape, stated plainly: monotonicity is not required, arrival
    // and direction are.
    const samples = [28 * MB, 30 * MB, 38 * MB, 45 * MB, 49 * MB, 58 * MB, 61 * MB, 62 * MB];
    const result = classifyTrend(samples);
    expect(result.deltas).toEqual([8 * MB, 7 * MB, 4 * MB, 9 * MB, 3 * MB, 1 * MB]);
    expect(result.verdict).toBe("saturating");
  });

  it("keeps a halt a leak even when the rest of the curve bends", () => {
    // Identical to the bend above except the closing cycle is 0: a wall, not
    // a curve, and stepwise detection keeps it.
    const samples = [28 * MB, 30 * MB, 38 * MB, 45 * MB, 49 * MB, 58 * MB, 61 * MB, 61 * MB];
    const result = classifyTrend(samples);
    expect(result.deltas).toEqual([8 * MB, 7 * MB, 4 * MB, 9 * MB, 3 * MB, 0]);
    expect(result.verdict).toBe("leak");
  });

  it("refuses a series that never grew at the leak rate to begin with", () => {
    // Deltas well under the gate throughout: nothing to decelerate from, and
    // small consistent drift is measurement noise, not a store filling up.
    const samples = [
      10 * MB,
      11 * MB,
      11 * MB + 60 * KIB,
      11 * MB + 100 * KIB,
      11 * MB + 120 * KIB,
    ];
    expect(classifyTrend(samples).verdict).not.toBe("saturating");
  });

  it("refuses a decline that arrives nowhere", () => {
    // Later cycles below earlier ones, but the closing cycle is still 75% of
    // the opening one: running slower, not running out.
    const samples = [28 * MB, 30 * MB, 38 * MB, 45.5 * MB, 52.5 * MB, 58.5 * MB];
    const result = classifyTrend(samples);
    expect(result.deltas).toEqual([8 * MB, 7.5 * MB, 7 * MB, 6 * MB]);
    expect(result.verdict).toBe("leak");
  });
});

describe("saturation that lands on a leak rate", () => {
  // Field series, the vercel/next.js#99335 reproduction on 16.4.0-canary.50,
  // 2026-10-01: an ISR route asked for a new path every request, 20000
  // requests per cycle, resolved at 12 cycles. Both builds fill a bounded
  // route cache first; only the first also keeps every path's cache control
  // in an unbounded map.
  const GATE = minGrowthFor(20000);
  const LEAKING_SAMPLES = [
    32303016, 37470344, 44081328, 47672024, 53647448, 55945208, 58234112, 64228672, 66471320,
    68735736, 70965776, 73234008, 75469248,
  ];
  const BOUNDED_SAMPLES = [
    32326720, 34499616, 37942528, 39314552, 41196024, 41258584, 41304400, 41317440, 41335960,
    41341192, 41346624, 41345632, 41359040,
  ];

  it("keeps a bend that settles on a steady rate above the gate a leak", () => {
    const result = classifyTrend(LEAKING_SAMPLES, { minGrowthPerCycle: GATE });
    expect(result.deltas.slice(-4)).toEqual([2264416, 2230040, 2268232, 2235240]);
    expect(result.verdict).toBe("leak");
  });

  it("still calls the same bend saturating when it settles below the gate", () => {
    const result = classifyTrend(BOUNDED_SAMPLES, { minGrowthPerCycle: GATE });
    expect(result.deltas.slice(-3)).toEqual([5432, -992, 13408]);
    expect(result.verdict).toBe("saturating");
  });

  it("keeps a tail that is still shrinking saturating", () => {
    // Deltas [8, 6, 4, 3, 2, 1.5] MB: every closing cycle clears the gate, but
    // the last three spread 2x, so the curve has not stopped bending.
    const samples = [28 * MB, 30 * MB, 38 * MB, 44 * MB, 48 * MB, 51 * MB, 53 * MB, 54.5 * MB];
    expect(classifyTrend(samples).verdict).toBe("saturating");
  });

  it("does not let one closing cycle below the gate settle a tail", () => {
    // Deltas [8, 4, 3, 2, 2, 0.2] MB: flat until the last cycle, which drops
    // under the 256 KiB gate — the store arriving, not a floor.
    const samples = [28 * MB, 30 * MB, 38 * MB, 42 * MB, 45 * MB, 47 * MB, 49 * MB, 49.2 * MB];
    expect(classifyTrend(samples).verdict).toBe("saturating");
  });

  // Baseline and warm-up cycle, then one sample per delta given in MB.
  const fromDeltas = (deltasInMb: readonly number[]): number[] =>
    deltasInMb.reduce(
      (series, delta) => [...series, (series.at(-1) ?? 0) + delta * MB],
      [28 * MB, 30 * MB]
    );

  it("judges the last third of a long series, not just its last three cycles", () => {
    // Twelve deltas, so the tail is four: [2, 2, 2] alone would settle, but the
    // fourth from the end is still 4 MB and the curve is still bending.
    const samples = fromDeltas([9, 8, 7, 6, 5.5, 5, 4.5, 4.2, 4, 2, 2, 2]);
    expect(classifyTrend(samples).verdict).toBe("saturating");
  });

  it("keeps a tail that settles flat under the gate saturating", () => {
    // [0.2, 0.2, 0.2] MB is one steady rate, but below the 256 KiB gate:
    // drift the instrument cannot tell from noise, not a leak rate.
    const samples = fromDeltas([8, 4, 2, 0.2, 0.2, 0.2]);
    expect(classifyTrend(samples).verdict).toBe("saturating");
  });

  it("counts a tail sitting exactly on the gate as a leak rate, as allGrow does", () => {
    const samples = fromDeltas([4, 2, 1, 1, 1]);
    expect(classifyTrend(samples, { minGrowthPerCycle: 1 * MB }).verdict).toBe("leak");
  });

  it("counts a tail spread exactly at the limit as settled", () => {
    // [2, 3, 2] MB: the largest closing delta is 1.5x the smallest.
    const samples = fromDeltas([8, 6, 4, 2, 3, 2]);
    expect(classifyTrend(samples).verdict).toBe("leak");
  });
});

describe("saturation that reaches zero", () => {
  // Field series, the fixture's /cached route on 2026-09-26 at 300 requests
  // per cycle, gate 262 144 B. Reported `leak` at 300 and `stable` at 600 and
  // 3000: the same curve landing on either side of the fixed gate depending on
  // how much traffic the caller asked for.
  const CACHED_SAMPLES = [
    11531112, 13943920, 15198496, 15625328, 15811016, 15877896, 15915896, 15936904, 15931312,
  ];

  it("calls a curve that decelerates into its own noise saturating", () => {
    const result = classifyTrend(CACHED_SAMPLES);
    expect(result.deltas).toEqual([1254576, 426832, 185688, 66880, 38000, 21008, -5592]);
    expect(result.verdict).toBe("saturating");
  });

  it("holds that verdict at the higher gate of a busier cycle", () => {
    // The point of the fix: the shape decides, not the traffic.
    const result = classifyTrend(CACHED_SAMPLES, { minGrowthPerCycle: minGrowthFor(3000) });
    expect(result.verdict).toBe("saturating");
  });

  it("keeps a stop reached at full rate a leak", () => {
    // [8, 3, 0] MB again, from the other side: the approach to the stop is
    // 3 MB, twelve times the gate. A store running out passes through small
    // growth first; this one halts.
    const samples = [28 * MB, 30 * MB, 38 * MB, 41 * MB, 41 * MB];
    expect(classifyTrend(samples).verdict).toBe("leak");
  });

  it("keeps a leak that resumes after going flat", () => {
    // The #95094 shape: the zero is a pause, and the cycle after it clears the
    // gate. Deltas [8, 0, 8, 0, 8] MB.
    const samples = [28 * MB, 30 * MB, 38 * MB, 38 * MB, 46 * MB, 46 * MB, 54 * MB];
    const result = classifyTrend(samples);
    expect(result.deltas).toEqual([8 * MB, 0, 8 * MB, 0, 8 * MB]);
    expect(result.verdict).toBe("leak");
  });

  it("refuses a series that opens flat", () => {
    // Nothing to decelerate from: the first post-warm-up cycle is the stop.
    const samples = [28 * MB, 30 * MB, 30 * MB, 30 * MB, 30 * MB];
    expect(classifyTrend(samples).verdict).not.toBe("saturating");
  });

  it("keeps a leak whose growth comes back after the stop", () => {
    // Deltas [8 MB, 100 KiB, 0, 256 KiB, 100 KiB]. The approach to the stop is
    // under the gate and the closing cycle is tiny, so every other saturation
    // test passes: the resumption is the only thing separating this from an
    // arrival, and a cycle landing *on* the gate is growth coming back.
    const samples = [
      28 * MB,
      30 * MB,
      38 * MB,
      38 * MB + 100 * KIB,
      38 * MB + 100 * KIB,
      38 * MB + 356 * KIB,
      38 * MB + 456 * KIB,
    ];
    const result = classifyTrend(samples);
    expect(result.deltas).toEqual([8 * MB, 100 * KIB, 0, 256 * KIB, 100 * KIB]);
    expect(result.verdict).toBe("leak");
  });

  it("keeps a stop approached at exactly the gate a leak", () => {
    // Deltas [8 MB, 256 KiB, 0]. The approach has to fall *below* the leak
    // rate to count as running out; one still at it has only halted.
    const samples = [28 * MB, 30 * MB, 38 * MB, 38 * MB + 256 * KIB, 38 * MB + 256 * KIB];
    const result = classifyTrend(samples);
    expect(result.deltas).toEqual([8 * MB, 256 * KIB, 0]);
    expect(result.verdict).toBe("leak");
  });
});

describe("saturation that stops at a budget", () => {
  // Field series, the vercel/next.js#100492 reproduction on Next 16.4.6 with an
  // exact-size `use cache` handler, 2026-11-23, 12000 requests per cycle (gate
  // 614 KiB). The LRU grows at full rate until its 50 MB budget, then evicts:
  // external memory stops in one step and holds there for five cycles. It
  // was reported `leak`, because the stop was reached at full rate.
  const BUDGET_HEAP = [
    33832032, 42210984, 51233888, 59578576, 61062056, 61403208, 65087920, 65139120, 65168600,
  ];
  const BUDGET_EXTERNAL = [
    4484986, 23486173, 42494173, 56824653, 56824653, 56824653, 56824653, 56824653, 56824653,
  ];
  const gate = { minGrowthPerCycle: minGrowthFor(12000) };

  it("calls a store that stops at its budget and stays there saturating", () => {
    const result = classifyTrend(BUDGET_EXTERNAL, gate);
    expect(result.deltas).toEqual([19008000, 14330480, 0, 0, 0, 0, 0]);
    expect(result.verdict).toBe("saturating");
  });

  it("no longer reports the measured run a leak once both memories are judged", () => {
    const result = classifyMemoryTrend(BUDGET_HEAP, BUDGET_EXTERNAL, gate);
    expect(result.verdict).toBe("saturating");
  });

  it("does not decide on the first four cycles, where the stop has held once", () => {
    // Deltas [19.0, 14.3, 0] MB: one flat cycle is still a pause.
    expect(classifyTrend(BUDGET_EXTERNAL.slice(0, 5), gate).verdict).toBe("leak");
  });

  it("needs the flat stretch to last as long as the climb", () => {
    // Four cycles at 8 MB, then three flat: the stop has not yet outlasted
    // the growth before it.
    const climb = [28, 30, 38, 46, 54, 62, 62, 62, 62].map((mb) => mb * MB);
    expect(classifyTrend(climb).verdict).toBe("leak");
    expect(classifyTrend([...climb, 62 * MB]).verdict).toBe("saturating");
  });

  it("keeps a ceiling that resumes a leak", () => {
    // Deltas [8, 8, 0, 0, 0, 8] MB: growth coming back is a staircase.
    const samples = [28, 30, 38, 46, 46, 46, 46, 54].map((mb) => mb * MB);
    expect(classifyTrend(samples).verdict).toBe("leak");
  });
});

describe("cache-driven context", () => {
  it("records the context without moving the verdict", () => {
    // Same series, both ways round: the flag is disclosure, not a threshold.
    const samples = [28 * MB, 30 * MB, 34 * MB, 38 * MB, 42 * MB];
    const plain = classifyTrend(samples);
    const driven = classifyTrend(samples, { cacheDriven: true });

    expect(driven.verdict).toBe(plain.verdict);
    expect(driven.growthPerCycle).toBe(plain.growthPerCycle);
    expect(driven.cacheDriven).toBe(true);
    expect(plain.cacheDriven).toBeUndefined();
  });

  it("leaves a healthy series stable when the cache was driven", () => {
    const samples = [29.4 * MB, 31.5 * MB, 32.3 * MB, 32.1 * MB];
    expect(classifyTrend(samples, { cacheDriven: true }).verdict).toBe("stable");
  });

  it("carries the context through the two-source verdict", () => {
    const heap = [28 * MB, 30 * MB, 34 * MB, 38 * MB, 42 * MB];
    const external = [1 * MB, 1.1 * MB, 1.1 * MB, 1.0 * MB, 1.1 * MB];
    const result = classifyMemoryTrend(heap, external, { cacheDriven: true });

    expect(result.verdict).toBe("leak");
    expect(result.cacheDriven).toBe(true);
  });
});

// vercel/next.js#97938 reproduction, 16.4.6 on Node 24, 2026-11-26: 16 cycles
// of 300 requests. A unique slug per request grew in all 15 deltas; 50
// repeating slugs stayed flat. The first was called `saturating`.
describe("sustained creep below the gate", () => {
  const UNIQUE_16 = [
    43457680, 48233904, 49295248, 49504128, 49848608, 50048032, 50269048, 50612040, 50782984,
    50926520, 51148408, 51300976, 51444064, 51684192, 52095200, 52217568, 52443976,
  ];
  const BOUNDED_16 = [
    41904352, 47672032, 48536176, 48590216, 48714632, 48770344, 48831440, 48886976, 48903368,
    48894168, 48960096, 48982352, 48961528, 49049680, 49080696, 49056392, 49107992,
  ];
  const at300 = { minGrowthPerCycle: minGrowthFor(300), requestsPerCycle: 300 };

  it("calls the slow per-key leak a leak", () => {
    expect(classifyTrend(UNIQUE_16, at300).verdict).toBe("leak");
  });

  it("leaves the same build over repeating keys alone", () => {
    expect(classifyTrend(BOUNDED_16, at300).verdict).not.toBe("leak");
  });

  it("needs the traffic per cycle, so callers that do not pass it are unchanged", () => {
    expect(classifyTrend(UNIQUE_16, { minGrowthPerCycle: minGrowthFor(300) }).verdict).toBe(
      "saturating"
    );
  });

  it("needs seven deltas: a four-cycle run cannot carry the sign test", () => {
    expect(classifyTrend(UNIQUE_16.slice(0, 8), at300).verdict).not.toBe("leak");
    expect(classifyTrend(UNIQUE_16.slice(0, 9), at300).verdict).toBe("leak");
  });

  it("needs every tail delta to grow", () => {
    const dipped = [...UNIQUE_16];
    dipped[14] = (dipped[13] ?? 0) - 1;
    dipped[15] = (dipped[14] ?? 0) + 1;
    dipped[16] = (dipped[15] ?? 0) + 1;
    expect(classifyTrend(dipped, at300).verdict).not.toBe("leak");
  });

  it("needs at least 400 bytes per request in the tail", () => {
    // ~0.78 KB per request at 300 requests is a leak; the same bytes over
    // 3000 requests per cycle are 0.078 KB per request, under the floor.
    expect(
      classifyTrend(UNIQUE_16, { minGrowthPerCycle: minGrowthFor(3000), requestsPerCycle: 3000 })
        .verdict
    ).not.toBe("leak");
  });

  describe("at the rule's edges", () => {
    // Warm-up sample, then nine post-warm-up samples: eight deltas, split 4/4.
    const steps = (head: number, tail: number, bump = 0) => {
      const out = [0, 50 * MB];
      for (let i = 0; i < 4; i += 1) out.push((out.at(-1) ?? 0) + head);
      for (let i = 0; i < 4; i += 1) out.push((out.at(-1) ?? 0) + tail + (i === 3 ? bump : 0));
      return out;
    };
    const floor = 400 * 300;

    it("calls a tail exactly at the per-request floor a leak, one byte under not", () => {
      expect(classifyTrend(steps(floor, floor), at300).verdict).toBe("leak");
      expect(classifyTrend(steps(floor - 1, floor - 1), at300).verdict).not.toBe("leak");
    });

    it("calls a tail at exactly half the head's slope a leak, under half not", () => {
      expect(classifyTrend(steps(2 * floor, floor), at300).verdict).toBe("leak");
      expect(classifyTrend(steps(2 * floor + 4, floor), at300).verdict).not.toBe("leak");
    });

    it("does not count a flat tail cycle as growth", () => {
      expect(classifyTrend(steps(floor, floor, -floor), at300).verdict).not.toBe("leak");
    });

    it("ignores a zero or negative request count", () => {
      for (const requestsPerCycle of [0, -300]) {
        expect(
          classifyTrend(steps(floor, floor), { minGrowthPerCycle: minGrowthFor(300), requestsPerCycle })
            .verdict
        ).not.toBe("leak");
      }
    });
  });

  it("leaves a store that is still filling but slowing to saturation", () => {
    // Every cycle grows; the tail clears the per-request floor (0.2 MB at 300
    // requests) but runs at a fortieth of the head's rate.
    const slowing = [0, 1, 9, 17, 25, 33, 33.2, 33.4, 33.6, 33.8].map((mb) => mb * MB);
    expect(classifyTrend(slowing, { minGrowthPerCycle: 256 * KIB, requestsPerCycle: 300 }).verdict).toBe(
      "saturating"
    );
  });

  // Planted servers, ~0.8 KB per new key at 300 requests per cycle. The capped
  // one fills right up to cycle 14 of 16 and only then stops.
  const LRU_4200 = [
    7379736, 8153912, 8392248, 8625720, 8861000, 9109416, 9313824, 9574048, 9777688, 9985368,
    10256152, 10464200, 10666112, 10893704, 11188528, 11227256, 11233680,
  ];
  const UNBOUNDED = [
    7376608, 8157224, 8395096, 8628640, 8863920, 9112464, 9316872, 9576488, 9780904, 9988584,
    10271456, 10479304, 10681768, 10905632, 11222760, 11453760, 11658512,
  ];

  it("leaves a capped store that stops growing in the last cycles", () => {
    expect(classifyTrend(LRU_4200, at300).verdict).not.toBe("leak");
  });

  it("still calls the same store without a cap a leak", () => {
    expect(classifyTrend(UNBOUNDED, at300).verdict).toBe("leak");
  });

  it("needs the last two deltas to keep half the tail's slope, on average", () => {
    // Six 200 KB deltas, then two of `each`.
    const ending = (each: number) => {
      const out = [0, 50 * MB];
      for (let i = 0; i < 6; i += 1) out.push((out.at(-1) ?? 0) + 200 * KIB);
      for (let i = 0; i < 2; i += 1) out.push((out.at(-1) ?? 0) + each);
      return out;
    };
    expect(classifyTrend(ending(200 * KIB), at300).verdict).toBe("leak");
    expect(classifyTrend(ending(120 * KIB), at300).verdict).toBe("leak");
    expect(classifyTrend(ending(40 * KIB), at300).verdict).not.toBe("leak");
  });

  it("judges the end on two deltas, so one quiet cycle is not a stop", () => {
    const out = [0, 50 * MB];
    for (let i = 0; i < 7; i += 1) out.push((out.at(-1) ?? 0) + 200 * KIB);
    // A quiet last cycle after a normal one: mean 105 KB, over half of 200.
    out.push((out.at(-1) ?? 0) + 10 * KIB);
    expect(classifyTrend(out, at300).verdict).toBe("leak");
  });

  it("keeps the /cached field series saturating when its traffic is known", () => {
    // 0.17 KB per request at 3000 requests per cycle, judged not a leak.
    const FIELD_SAMPLES = [
      30907912, 32686936, 33284984, 33962520, 34428264, 34864256, 35756872, 36204336, 36456840,
    ];
    expect(
      classifyTrend(FIELD_SAMPLES, { minGrowthPerCycle: minGrowthFor(3000), requestsPerCycle: 3000 })
        .verdict
    ).toBe("saturating");
  });
});

describe("theilSenSlope", () => {
  it("is the median of pairwise slopes, so one outlier does not move it", () => {
    expect(theilSenSlope([0, 1, 2, 3, 4])).toBe(1);
    expect(theilSenSlope([0, 1, 2, 100, 4])).toBe(1);
  });

  it("averages the two middle slopes when there is an even number of pairs", () => {
    // Pairwise slopes 1, 1.5, 2, 10/3, 4.5, 7: the median is (2 + 10/3) / 2.
    expect(theilSenSlope([0, 1, 3, 10])).toBeCloseTo(8 / 3);
  });

  it("averages the two middle slopes of an even count", () => {
    // Pairwise slopes of [0, 1, 3]: 1, 1.5, 2 → median 1.5; of [0, 2]: 2.
    expect(theilSenSlope([0, 1, 3])).toBe(1.5);
    expect(theilSenSlope([0, 1, 3, 3])).toBe(1);
  });

  it("is zero for fewer than two points", () => {
    expect(theilSenSlope([5])).toBe(0);
    expect(theilSenSlope([])).toBe(0);
  });
});

// vercel/next.js#97938 slug route, 16.3.6 on Node 22: the 16-cycle pass that
// settled a disagreement. 6.3 MB over 15 cycles, three of them giving memory
// back, and the shape rules called it stable.
describe("long series judged by their slope", () => {
  const SETTLING_PASS = [
    60181232, 371072720, 372688424, 372852616, 373484408, 373784352, 374306536, 375544144,
    375253568, 375719456, 376232328, 376819192, 375603000, 376511560, 377517824, 376790392,
    377380920,
  ];
  // Same route on 16.4.6 over 50 repeating keys: 12 of 15 deltas positive, flat.
  const BOUNDED_16 = [
    41904352, 47672032, 48536176, 48590216, 48714632, 48770344, 48831440, 48886976, 48903368,
    48894168, 48960096, 48982352, 48961528, 49049680, 49080696, 49056392, 49107992,
  ];
  const gate = { minGrowthPerCycle: minGrowthFor(300) };

  it("calls the noisy 16-cycle leak a leak", () => {
    expect(classifyTrend(SETTLING_PASS, gate).verdict).toBe("leak");
  });

  // Live run 2: 11 of 15 deltas positive, a sign test said 0.059 and the
  // route was called stable. Over all pairs the climb is plain.
  it("calls the noisier settling pass of live run 2 a leak", () => {
    const LIVE_RUN_2 = [
      59765696, 371826976, 372913024, 372859328, 374662720, 374991592, 374993816, 375372520,
      374186744, 376000152, 376829920, 376403024, 376583480, 376012752, 376906776, 377598208,
      377947296,
    ];
    expect(classifyTrend(LIVE_RUN_2, gate).verdict).toBe("leak");
  });

  it("leaves the flat route alone although most of its deltas are positive", () => {
    expect(classifyTrend(BOUNDED_16, gate).verdict).not.toBe("leak");
  });


  it("needs twelve deltas, so shorter windows keep the shape rules", () => {
    // The settling pass cut to 11 deltas: the rule does not apply.
    const short = SETTLING_PASS.slice(0, 13);
    expect(isLongSeriesLeak(short, deltasOf(short), minGrowthFor(300))).toBe(false);
  });
});

const deltasOf = (samples: readonly number[]) =>
  samples.slice(2).map((value, index) => value - (samples[index + 1] ?? 0));

describe("isLongSeriesLeak", () => {
  // Fifteen deltas of `step` after a warm-up step, with `down` of them negative.
  const series = (step: number, down: number[] = [], lastFive = step) => {
    const out = [0, 50 * MB];
    for (let i = 0; i < 15; i += 1) {
      out.push((out.at(-1) ?? 0) + (down.includes(i) ? -step / 2 : i >= 10 ? lastFive : step));
    }
    return out;
  };
  const judge = (samples: number[], gate = 256 * KIB) =>
    isLongSeriesLeak(samples, deltasOf(samples), gate);

  it("calls a steady climb with a few give-backs a leak", () => {
    expect(judge(series(500 * KIB, [3, 7, 11]))).toBe(true);
  });

  it("needs the slope to reach the gate", () => {
    expect(judge(series(500 * KIB, [3, 7, 11]), 1 * MB)).toBe(false);
  });

  it("needs the trend to be more than noise", () => {
    // A 284 KB slope with S = 28 over 16 samples: Mann–Kendall p 0.11.
    const noisy = [
      49200, 54400, 55600, 48900, 49900, 51200, 53400, 50300, 54600, 54500, 52600, 53200, 52200,
      57900, 54000, 53100,
    ].map((kb) => kb * KIB);
    expect(judge([0, ...noisy])).toBe(false);
    expect(judge(series(500 * KIB, [1, 3, 7, 11]))).toBe(true);
  });


  it("leaves a series that slows down at the end to the shape rules", () => {
    const slowing = series(400 * KIB, [], 40 * KIB);
    expect(judge(slowing)).toBe(true);
    expect(classifyTrend(slowing).verdict).toBe("saturating");
  });

  it("does not read a quiet last third through noise as a plateau", () => {
    // vercel/next.js#97938's slug route on 16.3.6, Node 22, measured
    // 2026-12-03: 0.29 MB a cycle over the series, 0.07 over its last third.
    const quietEnd = [
      56.94, 354.06, 355.8, 356.45, 356.76, 357.11, 357.46, 357.52, 357.85, 358.45, 358.62, 359.14,
      358.98, 359.38, 359.66, 359.43, 359.34,
    ].map((mb) => mb * MB);
    expect(classifyTrend(quietEnd, { requestsPerCycle: 300 }).verdict).toBe("leak");
  });

  it("needs twelve deltas", () => {
    const eleven = series(400 * KIB).slice(0, 13);
    const twelve = series(400 * KIB).slice(0, 14);
    expect(judge(twelve)).toBe(true);
    expect(judge(eleven)).toBe(false);
  });
});

describe("mannKendallP", () => {
  it("is near zero for a steady climb and one for a fall or a flat line", () => {
    expect(mannKendallP(Array.from({ length: 16 }, (_, i) => i))).toBeCloseTo(4.21e-8, 9);
    expect(mannKendallP(Array.from({ length: 16 }, (_, i) => -i))).toBe(1);
    expect(mannKendallP(Array.from({ length: 16 }, () => 5))).toBe(1);
  });

  it("counts every pair, so a zigzag climb is still a trend", () => {
    // S = 60 over 12 samples: one-sided p 2.6e-5 (scipy-checked normal approximation).
    expect(mannKendallP([1, 3, 2, 4, 5, 7, 6, 8, 9, 11, 10, 12])).toBeCloseTo(2.6075e-5, 8);
  });

  it("corrects the variance for tied values", () => {
    // S = 60, variance 206.67 once six pairs of ties are taken out.
    expect(mannKendallP([1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6])).toBeCloseTo(2.0296e-5, 8);
    // Three values tied three or four times: S = 30, variance 186.67.
    expect(mannKendallP([1, 1, 1, 2, 2, 2, 3, 3, 3, 1, 2, 3])).toBeCloseTo(0.016894, 5);
  });

  it("is one when the pairs cancel out, or there are none", () => {
    expect(mannKendallP([3, 1, 2, 2, 1, 3])).toBe(1);
    expect(mannKendallP([5])).toBe(1);
    expect(mannKendallP([])).toBe(1);
  });
});

// vercel/next.js#100492's slug route, 16 cycles of 6000 requests: a bounded
// store filled in five cycles and held for ten, and the stepwise rule called
// it a leak.
describe("a long series that ends on a plateau", () => {
  const FILLED_THEN_FLAT = [
    33284680, 40878640, 46876480, 52571976, 57386640, 61925672, 65144408, 65790000, 66552632,
    66817960, 66853648, 68779608, 68760024, 68717536, 68820208, 68757696, 68806928,
  ];
  const FLAT_ROOT = [
    27278984, 27992272, 27181712, 26973168, 27147944, 27231096, 27355872, 27284248, 27396056,
    27321928, 27390064, 27394528, 27417672, 27378312, 27429168, 27405824, 27460432,
  ];
  const gate6000 = { minGrowthPerCycle: minGrowthFor(6000), requestsPerCycle: 6000 };

  it("calls the store that filled and stopped saturating", () => {
    expect(classifyTrend(FILLED_THEN_FLAT, gate6000).verdict).toBe("saturating");
  });

  it("leaves a flat route stable: only a leak shape is vetoed", () => {
    expect(classifyTrend(FLAT_ROOT, { minGrowthPerCycle: minGrowthFor(2000) }).verdict).toBe("stable");
  });

  it("keeps a short run's verdict: the veto needs twelve deltas", () => {
    // Six 2 MB steps then four flat cycles: ten deltas, still the stepwise rule's.
    const out = [0, 50 * MB];
    for (let i = 0; i < 7; i += 1) out.push((out.at(-1) ?? 0) + 2 * MB);
    for (let i = 0; i < 4; i += 1) out.push(out.at(-1) ?? 0);
    expect(classifyTrend(out, { minGrowthPerCycle: 256 * KIB }).verdict).toBe("leak");
  });

  it("vetoes only an end both under the gate and under a quarter of the slope", () => {
    // Six 2 MB steps, then six of `end`: a stepwise climb either way.
    const series = (end: number) => {
      const out = [0, 50 * MB];
      for (let i = 0; i < 7; i += 1) out.push((out.at(-1) ?? 0) + 2 * MB);
      for (let i = 0; i < 6; i += 1) out.push((out.at(-1) ?? 0) + end);
      return out;
    };
    const gate = { minGrowthPerCycle: 256 * KIB };
    expect(classifyTrend(series(0), gate).verdict).toBe("saturating");
    // Still above the gate at the end: a leak, however much it slowed.
    expect(classifyTrend(series(300 * KIB), gate).verdict).toBe("leak");
    // Under a quarter of the slope but still over the gate: not a plateau.
    const steep = [0, 50 * MB];
    for (let i = 0; i < 7; i += 1) steep.push((steep.at(-1) ?? 0) + 4 * MB);
    for (let i = 0; i < 6; i += 1) steep.push((steep.at(-1) ?? 0) + 400 * KIB);
    expect(classifyTrend(steep, gate).verdict).toBe("leak");
  });
});

// tailwind-nextjs-starter-blog on Next 15.5.12, route /tags/[tag]/page/[page],
// 2026-12-08, `--quick`: 2000 requests per cycle, gate 256 KiB.
describe("a noise dip under the gate in a slowing series", () => {
  const gate = { minGrowthPerCycle: 256 * KIB };
  const kib = (values: number[]) => values.map((value) => value * KIB);
  const mb = (values: number[]) => values.map((value) => value * MB);

  it("reads a slowing series with a 99 KiB dip as saturating (run A)", () => {
    const series = kib([47086, 46142, 47593, 48056, 48303, 48204, 48498, 48824, 48870]);
    expect(classifyTrend(series, gate).verdict).toBe("saturating");
  });

  it("reads the same route's second quick run as saturating (run B)", () => {
    const series = mb([46.0, 45.2, 46.3, 46.9, 47.1, 47.2, 47.4, 47.3, 47.6]);
    expect(classifyTrend(series, gate).verdict).toBe("saturating");
  });

  it("keeps the sibling route of run A saturating", () => {
    const series = kib([45933, 45935, 47225, 47834, 48085, 48303, 48357, 48430, 48713]);
    expect(classifyTrend(series, gate).verdict).toBe("saturating");
  });

  it("keeps another quick run of the same route saturating", () => {
    const series = mb([46.0, 45.2, 46.4, 47.0, 47.2, 47.4, 47.4, 47.5, 47.7]);
    expect(classifyTrend(series, gate).verdict).toBe("saturating");
  });

  it("does not net a dip that follows a cycle at full rate", () => {
    // Three 1 MB cycles, a 100 KiB dip, then 1 MB again: a leak that pauses.
    const series = [0, 50 * MB, 51 * MB, 52 * MB, 53 * MB, 53 * MB - 100 * KIB, 54 * MB];
    expect(classifyTrend(series, gate).verdict).toBe("leak");
  });
});

// A static page of a blog on Next 16.5.3, `--quick --cycles 20`: 2000 requests
// per cycle, gate 256 KiB.
describe("a long series that finished filling", () => {
  const gate = { minGrowthPerCycle: 256 * KIB };
  const mb = (values: number[]) => values.map((value) => value * MB);
  const FILLED = [
    59.7, 58.3, 59.1, 59.4, 59.6, 59.5, 59.6, 59.6, 59.7, 59.6, 59.7, 59.6, 59.7, 59.6, 59.7, 59.7, 59.7, 59.7, 59.7,
    59.7, 59.7,
  ];
  /** Opens at 0.8 MB, slows to `creep` and holds it for the rest of the series. */
  const creeping = (creep: number, cycles: number, opening = 0.8) => {
    const series = [50, 50, 50 + opening, 50 + opening + 0.2];
    while (series.length < cycles + 1) series.push((series.at(-1) ?? 0) + creep);
    return mb(series);
  };

  it("is stable once the store is full", () => {
    const result = classifyTrend(mb(FILLED), gate);
    expect(result.verdict).toBe("stable");
    expect(result.growthPerCycle / MB).toBeCloseTo(0.074, 3);
  });

  it("stays saturating while the window is too short to show it", () => {
    expect(classifyTrend(mb(FILLED.slice(0, 9)), gate).verdict).toBe("saturating");
    // 11 deltas, then the 12 the rule asks for.
    expect(classifyTrend(creeping(0, 12), gate).verdict).toBe("saturating");
    expect(classifyTrend(creeping(0, 13), gate).verdict).toBe("stable");
  });

  it("stays saturating while a slow creep goes on under the gate", () => {
    expect(classifyTrend(creeping(0.1, 20), gate).verdict).toBe("saturating");
    expect(classifyTrend(creeping(0.05, 20), gate).verdict).toBe("stable");
  });

  it("stays saturating when what it retained is over the gate on average", () => {
    const filled = [50, 50, 56, 60, 62, 62.1, ...Array.from({ length: 15 }, () => 62.1)];
    expect(classifyTrend(mb(filled), gate).verdict).toBe("saturating");
  });
});
