// False positive of the naive pattern: the entries are cleared in the same function.
export async function withPerf<T>(name: string, run: () => Promise<T>): Promise<T> {
  performance.mark(`${name}-start`);
  const result = await run();
  performance.mark(`${name}-end`);
  performance.measure(name, `${name}-start`, `${name}-end`);
  performance.clearMarks(`${name}-start`);
  performance.clearMarks(`${name}-end`);
  performance.clearMeasures(name);
  return result;
}
