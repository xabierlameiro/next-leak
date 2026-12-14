// MEASURED CASE: reproduces the cal.com ae027bb /api/version pattern (+0.46 MB/1000 req, +0.00 after clearing).
// Shaped like cal.com's wrapper: a mark before, a mark after, a measure, none ever cleared.
export async function withPerf<T>(name: string, run: () => Promise<T>): Promise<T> {
  performance.mark(`${name}-start`);
  const result = await run();
  performance.mark(`${name}-end`);
  performance.measure(name, `${name}-start`, `${name}-end`);
  return result;
}
