// Known false positive of the candidate: a bounded cache with a size limit.
const cache = new Map<string, string>();

export function GET(request: Request) {
  cache.set(request.url, "x");
  if (cache.size > 100) {
    cache.delete(cache.keys().next().value as string);
  }
  return Response.json({ size: cache.size });
}
