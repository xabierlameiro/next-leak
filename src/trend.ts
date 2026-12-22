export type TrendVerdict = "leak" | "stable" | "inconclusive" | "saturating" | "pressure";

export type TrendResult = {
  verdict: TrendVerdict;
  /** Mean retained-heap growth per cycle (bytes) over the analyzed window. */
  growthPerCycle: number;
  /** Per-cycle deltas (bytes) after dropping the warm-up cycle. */
  deltas: number[];
  /**
   * Which memory produced the verdict. A Node process can leak in three
   * places and only one of them is the JS heap: `external`/`arrayBuffers`
   * hold fetch bodies, streams and Buffers, and can OOM a process while the
   * heap stays flat (vercel/next.js#92287 reports 4.3 GB of arrayBuffers
   * against a healthy heap). Reporting the heap alone would call that
   * "stable".
   */
  source?: "heap" | "external";
  /**
   * Whether the load was driving a cache with keys it had never seen.
   *
   * Present so consumers can say what a verdict rests on: growth measured
   * while forcing a route to re-render for every request has an explanation
   * that growth on an uncached route does not. It never moves a threshold —
   * the same samples produce the same verdict either way.
   */
  cacheDriven?: true;
  /**
   * The post-GC verdict a `pressure` result was promoted from. `stable` means
   * nothing was retained between cycles; `saturating` means something was,
   * and levelled off. The report has to say which, or it tells a reader who
   * can see hundreds of MB retained that nothing was.
   */
  promotedFrom?: "stable" | "saturating";
};

export type TrendOptions = {
  /**
   * Minimum per-cycle growth (bytes) considered leak-like. Defaults to the
   * noise floor alone — callers that know how much traffic ran should pass
   * `minGrowthFor(requestsPerCycle)` instead.
   */
  minGrowthPerCycle?: number;
  /**
   * The route is a cache being driven with keys it has not served before, so
   * part of any growth is the store filling up rather than memory going
   * missing. Carried into the result for disclosure; deliberately not used to
   * move any threshold, because lowering the gate for cached routes would
   * hide the real leaks that live in them.
   */
  cacheDriven?: boolean;
  /**
   * Requests each cycle served. Enables the sustained-creep rule, whose floor
   * is per request; without it that rule never fires.
   */
  requestsPerCycle?: number;
};

/**
 * Smallest per-cycle growth distinguishable from measurement noise.
 *
 * This is a property of the *instrument*, not of the leak: post-GC samples
 * jitter by roughly this much regardless of how much traffic ran, so no amount
 * of load makes growth below it meaningful.
 */
export const MIN_GROWTH_NOISE_FLOOR = 256 * 1024;

/**
 * Growth rate that counts as leak-like, per 1000 requests.
 *
 * This is a property of the *leak*: a route that retains memory per request
 * grows in proportion to the traffic it served, so the gate has to scale with
 * it. 51.2 KiB is the rate that leaves the default profile (5000 requests per
 * cycle) on exactly the 256 KiB gate this tool was validated against.
 */
export const MIN_GROWTH_PER_1000_REQUESTS = 51.2 * 1024;

/**
 * The gate a per-cycle delta must clear to count as growth.
 *
 * `max` rather than a sum, because the two terms bound different things: the
 * floor is what the instrument can resolve, the rate is what the leak should
 * produce. Below ~5000 requests per cycle the floor dominates and the run is
 * noise-limited — which is a real limit of measuring less traffic, not a
 * threshold that can be lowered.
 *
 * Without this, the verdict silently depended on `--requests`: the same route
 * leaking 100 KiB per 1000 requests printed the same headline in every mode
 * but came out `stable` at 2000 requests per cycle and `leak` at 5000.
 */
export function minGrowthFor(requestsPerCycle: number): number {
  return Math.max(MIN_GROWTH_NOISE_FLOOR, (MIN_GROWTH_PER_1000_REQUESTS * requestsPerCycle) / 1000);
}

/** A stepwise leak needs this many cycles above the threshold to count. */
const STEPWISE_MIN_GROWING_CYCLES = 2;
/** Share of net growth a series may give back and still count as monotonic. */
const STEPWISE_MAX_DRAWDOWN_RATIO = 0.1;
/**
 * How far above the gate a series' mean growth may sit and still be acquitted
 * by a flat or negative cycle.
 *
 * A give-back only means a plateau when the growth around it is small. On the
 * repro of vercel/next.js#97424 — an app that died of OOM at a 1 GB heap cap
 * and peaked at 4577 MB RSS — the deltas were
 * [+129.6, -77.4, -75.5, +80.8, +53.9] MB against a 0.25 MB gate: mean growth
 * 85x the gate, and the two negatives were enough to call it `stable`.
 *
 * Every healthy route ever measured here sits below 2x: the phase-0 fixtures
 * below are 1.2x and 1.8x, and the worst of the July validation set was 1.96x.
 * 8x leaves four times that headroom and still catches #97424 tenfold over.
 */
export const ACQUITTAL_MAX_GROWTH_MULTIPLE = 8;

/**
 * Cycles a series needs before its shape can be called decelerating.
 *
 * Two deltas going down is a pair, not a trend: the minimum window that can
 * tell a bend from a wobble is three.
 */
const SATURATION_MIN_CYCLES = 3;

/**
 * Flat cycles that turn a stop reached at full rate into a ceiling.
 *
 * Same reasoning as `SATURATION_MIN_CYCLES`: fewer is a pair, not a level.
 */
const CEILING_MIN_FLAT_CYCLES = 3;

/**
 * Share of the first cycle's growth the last one must fall below.
 *
 * Decreasing deltas alone would excuse a leak that eases off for a couple of
 * cycles. Requiring the deceleration to actually arrive somewhere — half the
 * opening rate or less — is what separates a store running out of new keys
 * from a leak having a quiet spell.
 */
const SATURATION_MAX_FINAL_RATIO = 0.5;

/**
 * Closing cycles that must agree on one rate before a tail counts as settled.
 *
 * The same reasoning as `SATURATION_MIN_CYCLES`: fewer is a pair, not a rate.
 * Longer series take their last third, so a twelve-cycle window judges its
 * last four deltas rather than the last three.
 */
const SETTLED_TAIL_MIN_CYCLES = 3;

/**
 * Widest spread (largest closing delta over smallest) of a tail growing at
 * one rate.
 *
 * A store still filling keeps shrinking its deltas, and 1.5 is what a decline
 * of 15% per cycle reaches across four of them, so a tail this tight has
 * stopped bending. Measured on the vercel/next.js#99335 reproduction, the
 * leaking build's last four deltas spread 1.02; the bounded build's last
 * three straddled zero.
 */
const SETTLED_TAIL_MAX_SPREAD = 1.5;

/**
 * Largest give-back from a running peak, over the post-warm-up window.
 *
 * This is what separates a plateau from a pause. A healthy route oscillates
 * around its level and hands back a real share of what it took (22–33% of net
 * growth, measured across the validation set); a leak that stalls for a cycle
 * hands back nothing and resumes from where it stopped.
 */
function maxDrawdown(samples: readonly number[]): number {
  let peak = samples[1] ?? 0;
  let worst = 0;
  for (let i = 1; i < samples.length; i += 1) {
    const value = samples[i] ?? 0;
    peak = Math.max(peak, value);
    worst = Math.max(worst, peak - value);
  }
  return worst;
}

/**
 * Growth that climbs in steps instead of every cycle.
 *
 * Judging only per-cycle deltas made a single flat cycle enough to call a
 * route stable, which is exactly wrong for leaks that grow in batches — a
 * cache doubling its backing store, or a registry flushed on a schedule.
 * vercel/next.js#95094 ("stepwise heap growth") took a measured heap from
 * 28.7 MB to 139 MB across 8 cycles and was reported `stable`, because three
 * of its seven deltas happened to land on zero.
 */
function isStepwiseGrowth(
  samples: readonly number[],
  deltas: readonly number[],
  growingCycles: number,
  mean: number,
  minGrowth: number
): boolean {
  if (growingCycles < STEPWISE_MIN_GROWING_CYCLES || mean < minGrowth) {
    return false;
  }
  const netGrowth = deltas.reduce((sum, delta) => sum + delta, 0);
  if (netGrowth <= 0) {
    return false;
  }
  return maxDrawdown(samples) <= netGrowth * STEPWISE_MAX_DRAWDOWN_RATIO;
}

/**
 * Growth that is running out rather than running away.
 *
 * A bounded store filling up grows by less each cycle, because the keys it has
 * not seen yet keep getting rarer; a leak does not decelerate, it accumulates.
 * Without this distinction every cache driven with a fresh key per request
 * clears `allGrow` and is called a leak — measured at +603 MB/1000 requests on
 * a `use cache` route that was storing exactly what it was asked to store,
 * against +88 MB/1000 for the same route once the payload was removed.
 *
 * Four conditions, and each one earns its place:
 *
 * - **Growth stops at most once, and does not come back.** See
 *   `hasArrivedWithoutResuming`.
 * - **The opening cycle clears the gate.** Growth that never reached the leak
 *   rate has nothing to decelerate from.
 * - **It arrives somewhere, and it is heading there.** The final delta at most
 *   half the first, *and* the later cycles averaging below the earlier ones.
 *   Arrival alone would admit a series that spikes and drops on its last
 *   cycle; direction alone would admit a decline that never gets anywhere.
 * - **Where it arrives is not a leak rate.** See `hasSettledAboveGate`.
 *
 * What is deliberately *not* required is that each delta be smaller than the
 * one before it. Post-GC deltas do not descend in order — measured on Next
 * 16.3.4 on 2026-09-03, a `use cache` route bent from 598 KB to 252 KB per
 * cycle while stepping up twice on the way. Demanding monotonicity rejected
 * that curve, and the tail dropping under the gate meant the test was never
 * reached in the first place.
 */
function isSaturating(deltas: readonly number[], minGrowth: number): boolean {
  if (deltas.length < SATURATION_MIN_CYCLES) {
    return false;
  }
  const first = deltas[0];
  const last = deltas[deltas.length - 1];
  if (first === undefined || last === undefined || first < minGrowth) {
    return false;
  }
  if (!hasArrivedWithoutResuming(deltas, minGrowth)) {
    return false;
  }
  if (last > first * SATURATION_MAX_FINAL_RATIO) {
    return false;
  }
  if (hasSettledAboveGate(deltas, minGrowth)) {
    return false;
  }
  return isHeadingDown(deltas);
}

/**
 * Whether the deceleration ended on a steady rate the gate calls a leak.
 *
 * A store running out of keys bends toward zero. A bounded store filling on
 * top of a leak bends too, and then holds the leak's rate for as long as the
 * load runs: the bend is the store, the floor it lands on is the leak. Every
 * condition above admits both, because each compares the tail against the
 * opening cycles and the fill makes those large.
 *
 * Measured on the vercel/next.js#99335 reproduction (16.4.0-canary.50, 20000
 * requests per cycle, gate 1 MiB), 2026-10-01. The build that keeps every ISR
 * path's cache control in an unbounded map closed on
 * [2264416, 2230040, 2268232, 2235240] after opening at 6610984: twice the gate,
 * flat to 2%, and called `saturating`, which carries no issue draft. Its own
 * ground truth grows linearly with no ceiling. The same build with the map
 * bounded closed on [5432, -992, 13408], a plateau its ground truth confirms
 * past 100,000 paths.
 */
function hasSettledAboveGate(deltas: readonly number[], minGrowth: number): boolean {
  const size = Math.max(SETTLED_TAIL_MIN_CYCLES, Math.ceil(deltas.length / 3));
  const tail = deltas.slice(-size);
  const smallest = Math.min(...tail);
  if (smallest < minGrowth) {
    return false;
  }
  return Math.max(...tail) <= smallest * SETTLED_TAIL_MAX_SPREAD;
}

/**
 * Whether growth ran out, and stayed out.
 *
 * A store that finishes filling ends on cycles that are flat or a hair
 * negative, and every one of those deltas used to disqualify it: the rule was
 * that a series reaching zero had hit a wall, and a wall is a staircase.
 * That reading is right about a staircase, whose flat cycle is a pause —
 * #95094 landed three of its seven deltas on zero and climbed from 28.7 MB to
 * 139 MB around them — and wrong about an arrival, whose flat cycles are the
 * end of the curve. What tells the two apart is whether growth comes back,
 * not the zero itself.
 *
 * So growth may stop once, and the approach to the stop is what earns it. A
 * store running out of new keys passes *through* small growth on its way to
 * none, so the cycle before the stop is already under the gate; a leak that
 * pauses drops from its full rate to nothing in one step. `[8, 3, 0] MB` and
 * `[8, 7, 4, 9, 3, 0] MB` both approach at 3 MB and stay leaks, unless the
 * stop holds long enough to be a ceiling (`hitsCeiling`). And after the
 * stop, no cycle may reach the gate again, which is the other half of what
 * keeps #95094 out.
 *
 * Measured on the fixture's /cached route, 2026-09-26, at 300 requests per
 * cycle: deltas of 1255, 427, 186, 67, 38, 21 and −5 KB were reported `leak`.
 * Nothing about that curve is a leak, but a curve that flattens hands nothing
 * back, so its drawdown clears stepwise detection, which claimed it. The same
 * route came out `stable` at 600 and 3000 requests, where the per-request
 * equivalent of the fixed 256 KiB gate is lower — a verdict that moved with
 * the traffic the caller happened to ask for.
 */
/**
 * Whether a stop reached at full rate stayed stopped long enough to be a ceiling.
 *
 * A store with a byte budget does not slow down on its way to the limit: it
 * grows at full rate until eviction starts, then stops in one step. Measured
 * on the vercel/next.js#100492 reproduction with an exact-size `use cache`
 * handler, 2026-11-23, at 12000 requests per cycle: external memory went
 * 4.3 → 22.4 → 40.5 → 54.2 MB and then read 54.2 MB on five cycles in a row,
 * the 50 MB budget plus overhead. That was reported `leak`.
 *
 * What still separates it from a leak pausing is how long the stop holds. A
 * pause is a cycle or two inside the climb, as on #95094; a ceiling is flat
 * for at least `CEILING_MIN_FLAT_CYCLES` and for no fewer cycles than it took
 * to get there, so `[8, 3, 0]` and a long climb ending on one flat cycle stay
 * leaks.
 */
function hitsCeiling(growingCycles: number, flatCycles: number): boolean {
  return flatCycles >= Math.max(CEILING_MIN_FLAT_CYCLES, growingCycles);
}

/**
 * Folds a small negative dip into the cycle after it.
 *
 * A dip under the gate is collector noise, not a stop. Measured on the
 * /tags/[tag]/page/[page] route of tailwind-nextjs-starter-blog on Next
 * 15.5.12, 2026-12-08, at 2000 requests per cycle: deltas of 1451, 463, 247,
 * −99, 294, 326 and 46 KiB were reported `leak` on two of four `--quick` runs
 * and `saturating` on every longer one. The −99 is not a pause: growth after it
 * is far below the first cycle and keeps slowing, where #95094 drops from its
 * full rate to a flat zero. Netted against the 294 that follows it, it is a
 * 195 KiB cycle, and no stop is left to resume from. Only a dip that follows a
 * cycle already under the gate counts: the corpus' 97938-16.3.6-node22-b dips
 * by 27 KiB after a 943 KiB cycle and keeps leaking. A flat zero, or a dip as
 * large as the gate, is still a stop.
 */
function netNoiseDips(deltas: readonly number[], minGrowth: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < deltas.length; i += 1) {
    const delta = deltas[i] as number;
    const next = deltas[i + 1];
    const before = deltas[i - 1];
    if (
      delta < 0 &&
      -delta < minGrowth &&
      next !== undefined &&
      before !== undefined &&
      before < minGrowth
    ) {
      out.push(delta + next);
      i += 1;
    } else {
      out.push(delta);
    }
  }
  return out;
}

function hasArrivedWithoutResuming(rawDeltas: readonly number[], minGrowth: number): boolean {
  const deltas = netNoiseDips(rawDeltas, minGrowth);
  const stop = deltas.findIndex((delta) => delta <= 0);
  if (stop === -1) {
    return true;
  }
  const approach = deltas[stop - 1];
  const rest = deltas.slice(stop);
  if (approach === undefined || !rest.every((delta) => delta < minGrowth)) {
    return false;
  }
  return approach < minGrowth || hitsCeiling(stop, rest.length);
}

/**
 * Whether the later cycles sit below the earlier ones.
 *
 * The split rounds the first half down, so the shortest admissible series
 * (three deltas) compares one against two. That is coarse on purpose: it is
 * paired with the arrival test, which is what stops a gentle wander from
 * reading as deceleration.
 */
function isHeadingDown(deltas: readonly number[]): boolean {
  const midpoint = Math.floor(deltas.length / 2);
  const head = deltas.slice(0, midpoint);
  const tail = deltas.slice(midpoint);
  if (head.length === 0 || tail.length === 0) {
    return false;
  }
  const mean = (values: readonly number[]): number =>
    values.reduce((sum, value) => sum + value, 0) / values.length;
  return mean(tail) < mean(head);
}

/**
 * Whether a series is growing too much to be excused by a flat cycle.
 *
 * Both terms are load-bearing. The mean alone would flag a route that spikes
 * once and comes back down — a transient, which this tool exists to tell apart
 * from a leak; net growth alone would flag any route that ends a hair above
 * where it started. Together they describe a series that is both large and
 * going somewhere, which is not something six samples can acquit.
 */
function isTooLargeToAcquit(
  deltas: readonly number[],
  mean: number,
  minGrowth: number
): boolean {
  const netGrowth = deltas.reduce((sum, delta) => sum + delta, 0);
  return mean >= minGrowth * ACQUITTAL_MAX_GROWTH_MULTIPLE && netGrowth > 0;
}

/**
 * Post-warm-up deltas the sustained-creep rule needs. A four-cycle run has
 * three; its re-measurement has seven. Below that a sign test over half the
 * series says nothing.
 */
const CREEP_MIN_DELTAS = 7;

/**
 * Smallest per-request retention the sustained-creep rule will call a leak.
 *
 * The gate is a per-cycle noise floor, so at 300 requests per cycle it equals
 * about 0.85 KB per request, and a slow per-key leak hides under it. This sits
 * between the two shapes measured: the fixture's `/cached` field series, 0.17
 * KB per request and judged saturating, and the vercel/next.js#97938 slug route,
 * 0.78 KB per new key on 16.4.6 over 16 cycles with no ceiling (flat over 50
 * repeating keys). Young: calibrated on two points.
 */
const CREEP_MIN_BYTES_PER_REQUEST = 400;

/**
 * Share of the first half's slope the second half has to keep. A store still
 * filling slows down; a leak does not.
 */
const CREEP_MIN_SLOPE_RATIO = 0.5;

/**
 * Whether the last two deltas keep, on average, half the second half's slope.
 *
 * A bounded store that fills right up to the end of the window grows in every
 * cycle and only stops in the last ones. Measured on an LRU of ~0.8 KB per key
 * capped at 4200 keys, at 300 requests per cycle: deltas of 200–290 KB for
 * thirteen cycles, then 38 and 6 KB, and the rule called it a leak. The same
 * store without a cap ended at 226 and 200 KB. Two deltas, not one: a single
 * quiet cycle is noise.
 */
function stillGrowingAtTheEnd(series: readonly number[], tailSlope: number): boolean {
  const last = series.at(-1) ?? 0;
  const thirdLast = series.at(-3) ?? 0;
  return (last - thirdLast) / 2 >= tailSlope * CREEP_MIN_SLOPE_RATIO;
}

/** Median of pairwise slopes: one large cycle cannot move it. */
export function theilSenSlope(values: readonly number[]): number {
  const slopes: number[] = [];
  for (let i = 0; i < values.length; i += 1) {
    for (let j = i + 1; j < values.length; j += 1) {
      const a = values[i];
      const b = values[j];
      if (a !== undefined && b !== undefined) {
        slopes.push((b - a) / (j - i));
      }
    }
  }
  if (slopes.length === 0) {
    return 0;
  }
  slopes.sort((x, y) => x - y);
  const middle = Math.floor(slopes.length / 2);
  return slopes.length % 2 === 1
    ? (slopes[middle] ?? 0)
    : ((slopes[middle - 1] ?? 0) + (slopes[middle] ?? 0)) / 2;
}

/**
 * Growth that never stops, however far under the gate it runs.
 *
 * Measured on the vercel/next.js#97938 reproduction, 16.4.6 on Node 24,
 * 2026-11-26: 16 cycles of 300 requests, a unique slug each, grew in all 15
 * deltas at about 0.2 MB per cycle and were called `saturating`, then
 * `pressure`. The first post-warm-up delta still carried the first cycle's
 * step, so the curve read as bending, and the steady tail sat under the gate.
 * Over 50 repeating slugs the same build was flat.
 *
 * Judged on the second half of the post-warm-up series, where what the first
 * cycle filled has stopped weighing: every delta there grew, its Theil–Sen
 * slope keeps at least half the first half's, and that slope is at least
 * `CREEP_MIN_BYTES_PER_REQUEST`.
 */
function isSustainedCreep(samples: readonly number[], requestsPerCycle: number | undefined): boolean {
  if (requestsPerCycle === undefined || requestsPerCycle <= 0) {
    return false;
  }
  const series = samples.slice(1);
  const deltaCount = series.length - 1;
  if (deltaCount < CREEP_MIN_DELTAS) {
    return false;
  }
  const split = Math.floor(series.length / 2);
  const head = series.slice(0, split + 1);
  const tail = series.slice(split);
  for (let i = 1; i < tail.length; i += 1) {
    if ((tail[i] ?? 0) - (tail[i - 1] ?? 0) <= 0) {
      return false;
    }
  }
  const tailSlope = theilSenSlope(tail);
  return (
    tailSlope >= CREEP_MIN_BYTES_PER_REQUEST * requestsPerCycle &&
    tailSlope >= theilSenSlope(head) * CREEP_MIN_SLOPE_RATIO &&
    stillGrowingAtTheEnd(series, tailSlope)
  );
}

/**
 * Post-warm-up deltas from which a series is judged by its slope rather than
 * by its give-backs. The settling pass of a 4-cycle run has 15.
 */
const LONG_SERIES_MIN_DELTAS = 12;

/** Significance the upward trend has to reach. */
const LONG_SERIES_MAX_P = 0.05;

/**
 * Complementary error function for x >= 0, Numerical Recipes' Chebyshev fit:
 * absolute error under 1.2e-7, far finer than any decision made with it.
 * Only an upward trend reaches it, so its argument is never negative.
 */
function erfcNonNegative(z: number): number {
  const t = 1 / (1 + z / 2);
  return (
    t *
    Math.exp(
      -z * z -
        1.26551223 +
        t *
          (1.00002368 +
            t *
              (0.37409196 +
                t *
                  (0.09678418 +
                    t *
                      (-0.18628806 +
                        t *
                          (0.27886807 +
                            t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277))))))))
    )
  );
}

/**
 * One-sided Mann–Kendall p-value for an upward trend.
 *
 * Every pair of samples votes, not only neighbours: on a noisy series that is
 * what a sign test over consecutive deltas throws away. Run 2 of the
 * vercel/next.js#97938 slug route grew 323 KB a cycle by Theil–Sen over 16
 * cycles with 11 of 15 deltas positive, sign test p 0.059; over all pairs it
 * is far below 0.05. Normal approximation with the ties correction and a
 * continuity correction, fine from about ten samples.
 */
export function mannKendallP(values: readonly number[]): number {
  const n = values.length;
  let s = 0;
  for (let i = 0; i < n; i += 1) {
    for (let j = i + 1; j < n; j += 1) {
      s += Math.sign((values[j] ?? 0) - (values[i] ?? 0));
    }
  }
  const ties = new Map<number, number>();
  for (const value of values) {
    ties.set(value, (ties.get(value) ?? 0) + 1);
  }
  let tieTerm = 0;
  for (const t of ties.values()) {
    tieTerm += t * (t - 1) * (2 * t + 5);
  }
  const variance = (n * (n - 1) * (2 * n + 5) - tieTerm) / 18;
  // An upward S needs two distinct values, so the variance is positive here.
  if (s <= 0) {
    return 1;
  }
  const z = (s - 1) / Math.sqrt(variance);
  return erfcNonNegative(z / Math.SQRT2) / 2;
}

/**
 * A leak seen over a long window through noise that makes some cycles give
 * memory back.
 *
 * Over four cycles a flat or negative delta means a plateau, and the shape
 * rules acquit on one. Over sixteen, noise of ±1 MB a cycle makes one nearly
 * certain: the settling pass on the vercel/next.js#97938 slug route (16.3.6,
 * Node 22) grew 0.39 MB a cycle by Theil–Sen against a 0.25 MB gate, 12 of
 * 15 deltas positive, and was called stable. Two conditions together: the
 * robust slope clears the gate, and the trend is upward beyond chance
 * (Mann–Kendall).
 *
 * There was a third, that the last third keep half the slope. Six points
 * through that noise do not measure a slope: four runs of the same route with
 * the same command (2026-12-03) had whole-series slopes of 0.29–0.41 MB a
 * cycle and last thirds at 24%, 43%, 89% and 104% of them, and the two under
 * half were called saturating and stable. A series that really stopped is
 * `endsOnPlateau`'s to veto.
 *
 * The test alone separates nothing: every long series in hand trends upward,
 * flat and bounded routes included (the same route over 50 repeating keys,
 * 36 KB a cycle, p < 0.0001). The slope against the gate is what separates;
 * the test only stops noise from passing for a slope.
 */
export function isLongSeriesLeak(
  samples: readonly number[],
  deltas: readonly number[],
  minGrowth: number
): boolean {
  if (deltas.length < LONG_SERIES_MIN_DELTAS) {
    return false;
  }
  const series = samples.slice(1);
  const slope = theilSenSlope(series);
  if (slope < minGrowth) {
    return false;
  }
  if (mannKendallP(series) >= LONG_SERIES_MAX_P) {
    return false;
  }
  return true;
}

/** Standard errors added to the last third's slope before it counts as flat. */
const PLATEAU_SLOPE_ERRORS = 2;

/**
 * Scatter of one post-GC sample, read off consecutive deltas: their standard
 * deviation, halved in variance because a delta carries the noise of two
 * samples.
 */
function sampleNoise(series: readonly number[]): number {
  const deltas = series.slice(1).map((value, index) => value - (series[index] ?? 0));
  if (deltas.length < 2) {
    return 0;
  }
  const mean = deltas.reduce((sum, delta) => sum + delta, 0) / deltas.length;
  const variance = deltas.reduce((sum, delta) => sum + (delta - mean) ** 2, 0) / (deltas.length - 1);
  return Math.sqrt(variance / 2);
}

/** Share of the whole series' slope under which its last third counts as flat. */
const PLATEAU_MAX_SLOPE_SHARE = 0.25;

/**
 * A long series that filled up and then stopped.
 *
 * Over sixteen cycles a bounded store can fill in the first few and sit flat
 * for the rest: vercel/next.js#100492's slug route at 6000 requests a cycle
 * grew 3–6 MB a cycle for five cycles, then held at 68.8 MB for ten. The mean
 * cleared the gate six times over, nothing was handed back, and the stepwise
 * rule called it a leak. A leak keeps climbing at the end; this one stopped.
 * The last third has to be under the gate and under a quarter of the whole
 * series' slope, and to be so with its own noise counted against it: two
 * standard errors are added to its slope first. The #100492 series ends at
 * 0.01 ± 0.01 MB a cycle against a slope of 0.94; a #97938 leak that ended at
 * 0.07 MB, 24% of its slope, did so within ± 0.05 and is not a plateau.
 */
function endsOnPlateau(
  samples: readonly number[],
  deltas: readonly number[],
  minGrowth: number
): boolean {
  if (deltas.length < LONG_SERIES_MIN_DELTAS) {
    return false;
  }
  const series = samples.slice(1);
  const endSlope = lastThirdSlope(series);
  return endSlope < minGrowth && endSlope < theilSenSlope(series) * PLATEAU_MAX_SLOPE_SHARE;
}

/** Slope of the last third of a series, with its own noise counted against it. */
function lastThirdSlope(series: readonly number[]): number {
  const lastThird = series.slice(-(Math.floor(series.length / 3) + 1));
  const points = lastThird.length;
  const slopeError = sampleNoise(lastThird) * Math.sqrt(12 / (points ** 3 - points));
  return theilSenSlope(lastThird) + PLATEAU_SLOPE_ERRORS * slopeError;
}

/** Share of the gate the last third's slope has to stay under to count as level. */
const FINISHED_MAX_GATE_SHARE = 0.25;

/**
 * A long bending series that grew little and has stopped.
 *
 * `saturating` says the window closed on a curve still bending. Over 20 cycles
 * of 2000 requests a static page went 58.3 → 59.6 MB in five cycles and held
 * 59.6–59.7 MB for the other fifteen, 0.07 MB a cycle against a 0.25 MB gate:
 * that store has finished filling. A mean over the gate stays `saturating`
 * however flat it ends, because what it retained is worth reporting (#100492
 * filled 50 MB). The end is held to a quarter of the gate rather than to a
 * share of the series' slope, which is itself close to zero here; a slow creep
 * under the gate stays above it.
 */
function hasFinishedFilling(
  samples: readonly number[],
  deltas: readonly number[],
  mean: number,
  minGrowth: number
): boolean {
  return (
    deltas.length >= LONG_SERIES_MIN_DELTAS &&
    mean < minGrowth &&
    lastThirdSlope(samples.slice(1)) < minGrowth * FINISHED_MAX_GATE_SHARE
  );
}

/** The verdict itself, decided from the shape of the series and nothing else. */
function classifyShape(samples: readonly number[], options: TrendOptions): TrendResult {
  const minGrowth = options.minGrowthPerCycle ?? MIN_GROWTH_NOISE_FLOOR;

  if (samples.length < 4) {
    return { verdict: "inconclusive", growthPerCycle: 0, deltas: [] };
  }

  const deltas: number[] = [];
  for (let i = 2; i < samples.length; i += 1) {
    const current = samples[i];
    const previous = samples[i - 1];
    if (current === undefined || previous === undefined) {
      return { verdict: "inconclusive", growthPerCycle: 0, deltas: [] };
    }
    deltas.push(current - previous);
  }

  const mean = deltas.reduce((sum, d) => sum + d, 0) / deltas.length;
  const allGrow = deltas.every((d) => d >= minGrowth);
  const anyFlatOrDown = deltas.some((d) => d <= 0);
  const growingCycles = deltas.filter((d) => d >= minGrowth).length;

  // Post-GC samples of a real leak grow every cycle; a healthy route
  // oscillates around its plateau, so at least one delta goes flat or
  // negative (observed on every healthy phase-0 run). Four outcomes:
  //   leak         — every cycle grows by at least the threshold
  //   saturating   — every cycle grows, but by less each time: a bounded store
  //                  filling up, not memory going missing
  //   stable       — some cycle went flat/down while the growth around it was
  //                  small, or the mean is below the threshold (small
  //                  consistent drift is measurement noise)
  //   inconclusive — never flat, no cycle reaches the threshold alone, yet
  //                  the mean does: too close to call, measure more cycles.
  //                  Also where a large oscillating series lands: the
  //                  acquittal is withdrawn, but a magnitude is not a shape
  //                  and will not carry an accusation.
  // Saturation is judged before `allGrow` and before stepwise growth, because
  // a store that has finished filling produces closing cycles *below* the
  // gate. Gating this on `allGrow` made the verdict unreachable at exactly the
  // point where the shape is clearest, and the series then fell to stepwise
  // detection, which claims it: a curve that flattens hands nothing back, so
  // its drawdown is zero. Measured on Next 16.3.4, 2026-09-03.
  if (isSustainedCreep(samples, options.requestsPerCycle)) {
    return { verdict: "leak", growthPerCycle: mean, deltas, source: "heap" };
  }
  if (isSaturating(deltas, minGrowth)) {
    const verdict = hasFinishedFilling(samples, deltas, mean, minGrowth) ? "stable" : "saturating";
    return { verdict, growthPerCycle: mean, deltas, source: "heap" };
  }
  const leakShape =
    allGrow ||
    isStepwiseGrowth(samples, deltas, growingCycles, mean, minGrowth) ||
    isLongSeriesLeak(samples, deltas, minGrowth);
  if (leakShape) {
    // Only a leak shape is vetoed: a flat series ends flat too.
    const verdict = endsOnPlateau(samples, deltas, minGrowth) ? "saturating" : "leak";
    return { verdict, growthPerCycle: mean, deltas, source: "heap" };
  }
  if (anyFlatOrDown || mean < minGrowth) {
    if (isTooLargeToAcquit(deltas, mean, minGrowth)) {
      return { verdict: "inconclusive", growthPerCycle: mean, deltas, source: "heap" };
    }
    return { verdict: "stable", growthPerCycle: mean, deltas, source: "heap" };
  }
  return { verdict: "inconclusive", growthPerCycle: mean, deltas, source: "heap" };
}

/**
 * Classifies a series of post-GC retained-heap samples — baseline first, then
 * one sample per load cycle — as leaking or stable.
 *
 * The baseline→cycle-1 delta is excluded from the verdict: measurements on
 * healthy routes show it is dominated by one-time engine warm-up (JIT code,
 * lazy caches) even after an HTTP-level warm-up phase. A leak must keep
 * growing across the remaining cycles; warm-up flattens out.
 *
 * Measurement context travels with the result but never into the decision:
 * the same samples must produce the same verdict whether or not the route was
 * a cache being driven.
 */
export function classifyTrend(samples: readonly number[], options: TrendOptions = {}): TrendResult {
  const result = classifyShape(samples, options);
  return options.cacheDriven === true ? { ...result, cacheDriven: true } : result;
}

/**
 * Verdict over both the JS heap and external memory, taking the worse of the
 * two. External memory (`external`, which includes `arrayBuffers`) holds
 * fetch bodies, streams and Buffers; a process can be killed by OOM with a
 * perfectly flat heap, so judging the heap alone answers the wrong question.
 */
export function classifyMemoryTrend(
  heapSamples: readonly number[],
  externalSamples: readonly number[],
  options: TrendOptions = {}
): TrendResult {
  const heap = classifyTrend(heapSamples, options);
  const external = classifyTrend(externalSamples, options);
  // Knowing a curve bends is better news than not knowing, and worse news
  // than flat. `pressure` never comes out of this classifier — it is decided
  // from peaks, which post-GC samples cannot see — but it is ranked here so
  // the map stays exhaustive, just below `leak`: a ceiling the run actually
  // reached is a harder fact than a series nobody could call.
  const severity: Record<TrendVerdict, number> = {
    leak: 0,
    pressure: 1,
    inconclusive: 2,
    saturating: 3,
    stable: 4,
  };

  if (severity[external.verdict] < severity[heap.verdict]) {
    return { ...external, source: "external" };
  }
  // Same verdict from both: the headline number must be the worse of the two,
  // or a route whose buffers grow faster than its heap is reported at the
  // heap's smaller rate and the arrayBuffers behind it never reach the user.
  if (
    severity[external.verdict] === severity[heap.verdict] &&
    external.growthPerCycle > heap.growthPerCycle
  ) {
    return { ...external, source: "external" };
  }
  return heap;
}
