/**
 * How much the measuring itself moves, next to the gate it is judged against.
 *
 * Kept apart from the self-check so the report can word it without loading
 * the ritual.
 */

/** Times the noise that has to fit under the gate for a verdict near it to mean something. */
export const NOISE_MARGIN = 3;

/** 1.4826 x the median absolute deviation: the standard deviation, robust to one wild cycle. */
export function robustSpread(values: readonly number[]): number {
  const median = (sorted: number[]): number => {
    if (sorted.length === 0) {
      return 0;
    }
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1
      ? (sorted[middle] ?? 0)
      : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
  };
  const center = median([...values].sort((a, b) => a - b));
  const deviations = values.map((value) => Math.abs(value - center)).sort((a, b) => a - b);
  return 1.4826 * median(deviations);
}

const kb = (bytes: number): string => `${Math.round(bytes / 1024)} KB`;

/** The noise next to the gate, and what it means when it crowds it. */
export function noiseSentence(noisePerCycle: number, gatePerCycle: number): string {
  const measured = `Harness noise ${kb(noisePerCycle)}/cycle against a ${kb(gatePerCycle)} gate`;
  return noisePerCycle * NOISE_MARGIN >= gatePerCycle
    ? `${measured}: too close for verdicts near the gate to be trusted here — raise --requests ` +
        `so growth outgrows the noise`
    : `${measured}.`;
}

