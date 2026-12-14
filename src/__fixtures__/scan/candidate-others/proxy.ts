export function proxy() {
  const signal = AbortSignal.timeout(1000);
  return fetch("https://example.com", { signal });
}
