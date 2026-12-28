/**
 * Binary search for the first version where a route leaks.
 *
 * Pure: it orders the questions and reads the answers, and something else
 * does the installing, building and measuring. That keeps the search testable
 * without a single build, and every build is minutes.
 */

export type Judgement = "good" | "bad" | "skip";

export type BisectStep = { version: string; judgement: Judgement; detail?: string };

export type BisectOutcome =
  | { kind: "found"; lastGood: string; firstBad: string; steps: BisectStep[] }
  /** Every version between the last good and first bad one was skipped. */
  | { kind: "ambiguous"; lastGood: string; firstBad: string; skipped: string[]; steps: BisectStep[] }
  /** The good end leaks, or the bad end does not: the question does not hold. */
  | { kind: "ends-disagree"; good: BisectStep; bad: BisectStep; steps: BisectStep[] }
  /** An end could not be judged at all. */
  | { kind: "end-unjudged"; end: BisectStep; steps: BisectStep[] }
  | { kind: "interrupted"; steps: BisectStep[] };

export type Judge = (version: string) => Promise<{ judgement: Judgement; detail?: string }>;

/**
 * Searches `candidates` (ordered, the bad end last) for the first bad version
 * after `good`.
 *
 * Both ends are measured first. A good end that leaks or a bad end that does
 * not means the range does not contain the change being looked for, and
 * measuring the middle would only spend builds on the wrong question.
 *
 * A version that cannot be judged is skipped, as `git bisect skip` does: it
 * leaves the candidates, and the search continues on the nearest one left.
 * When only skipped versions separate a good one from a bad one, the answer is
 * that range, not a guess inside it.
 */
export async function bisect(
  good: string,
  candidates: readonly string[],
  judge: Judge,
  shouldStop: () => boolean = () => false
): Promise<BisectOutcome> {
  const steps: BisectStep[] = [];
  const ask = async (version: string): Promise<BisectStep> => {
    const { judgement, detail } = await judge(version);
    const step: BisectStep = { version, judgement, ...(detail !== undefined && { detail }) };
    steps.push(step);
    return step;
  };

  const bad = candidates.at(-1);
  if (bad === undefined) {
    throw new Error("a bisect needs at least the bad end among its candidates");
  }
  /** The measurement a stop cut short says nothing about its version: it is not one of the steps. */
  const cutShort = (step: BisectStep): boolean => {
    const cut = step.judgement === "skip" && shouldStop();
    if (cut) steps.pop();
    return cut;
  };
  const goodEnd = await ask(good);
  if (cutShort(goodEnd)) {
    return { kind: "interrupted", steps };
  }
  if (goodEnd.judgement === "skip") {
    return { kind: "end-unjudged", end: goodEnd, steps };
  }
  if (shouldStop()) {
    return { kind: "interrupted", steps };
  }
  const badEnd = await ask(bad);
  if (cutShort(badEnd)) {
    return { kind: "interrupted", steps };
  }
  if (badEnd.judgement === "skip") {
    return { kind: "end-unjudged", end: badEnd, steps };
  }
  if (goodEnd.judgement !== "good" || badEnd.judgement !== "bad") {
    return { kind: "ends-disagree", good: goodEnd, bad: badEnd, steps };
  }

  // Everything strictly between the last known good and first known bad.
  let lastGood = good;
  let firstBad = bad;
  let open = candidates.slice(0, -1);
  const skipped: string[] = [];
  while (open.length > 0) {
    if (shouldStop()) {
      return { kind: "interrupted", steps };
    }
    const middle = open[Math.floor((open.length - 1) / 2)] as string;
    const step = await ask(middle);
    if (cutShort(step)) {
      return { kind: "interrupted", steps };
    }
    const index = open.indexOf(middle);
    if (step.judgement === "skip") {
      skipped.push(middle);
      open = [...open.slice(0, index), ...open.slice(index + 1)];
    } else if (step.judgement === "good") {
      lastGood = middle;
      open = open.slice(index + 1);
    } else {
      firstBad = middle;
      open = open.slice(0, index);
    }
  }

  // The good end is not a candidate, so its index is -1 and everything before
  // the first bad version counts.
  const after = candidates.indexOf(lastGood);
  const before = candidates.indexOf(firstBad);
  const between = skipped
    .filter((version) => {
      const index = candidates.indexOf(version);
      return index > after && index < before;
    })
    // In version order, not the order they were asked in.
    .sort((a, b) => candidates.indexOf(a) - candidates.indexOf(b));
  return between.length > 0
    ? { kind: "ambiguous", lastGood, firstBad, skipped: between, steps }
    : { kind: "found", lastGood, firstBad, steps };
}

/** How many measurements a bisect over `count` candidates takes at most, ends included. */
export function measurementsFor(count: number): number {
  return count <= 1 ? 2 : 2 + Math.ceil(Math.log2(count));
}
