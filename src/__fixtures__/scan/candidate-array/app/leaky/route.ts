// Candidate: a module-level array that is only added to.
const seen: string[] = [];

export function GET(request: Request) {
  seen.push(request.url);
  return Response.json({ count: seen.length });
}
