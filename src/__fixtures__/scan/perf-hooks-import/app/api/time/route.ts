import { performance as perf } from "node:perf_hooks";

export function GET() {
  perf.mark("t");
  return Response.json({ ok: true });
}
