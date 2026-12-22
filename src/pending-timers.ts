import type { HeapDiff } from "./heap-diff.js";

/** Node keeps the pending timers of each duration in one of these lists. */
const TIMERS_LIST = "TimersList";
/** Below this the lists are the few timers any server keeps. */
const MIN_HELD_BYTES = 1024 * 1024;
/** Share of the largest finding the timers must hold to explain the growth. */
const MAIN_SHARE = 0.5;

/**
 * Bytes held by timers that had not fired when the last snapshot was taken,
 * when they are what grew. Null otherwise.
 *
 * A run is shorter than many timeouts: racing the work against a 60 s
 * `setTimeout` nobody clears read as +20.56 MB/1000 req, and the heap was back
 * at its baseline (111.5 → 25.7 MB) after 63 s without traffic. An interval
 * hangs from the same list and is never released, so this explains a verdict
 * and does not withdraw it.
 */
export function pendingTimerBytes(diff: HeapDiff | null): number | null {
  if (diff === null) {
    return null;
  }
  const findings = [...diff.grownNodes, ...diff.newNodes];
  const held = findings
    .filter((finding) => finding.name === TIMERS_LIST)
    .reduce((sum, finding) => sum + finding.retainedBytes, 0);
  const largest = Math.max(0, ...findings.map((finding) => finding.retainedBytes));
  return held >= MIN_HELD_BYTES && held >= largest * MAIN_SHARE ? held : null;
}

/** One sentence for every report, or null when timers are not what grew. */
export function pendingTimersText(diff: HeapDiff | null): string | null {
  const held = pendingTimerBytes(diff);
  return held === null
    ? null
    : `${(held / (1024 * 1024)).toFixed(1)} MB held by timers that had not fired yet. ` +
        "A setTimeout releases it when it fires or is cleared; a setInterval only when it is cleared";
}
