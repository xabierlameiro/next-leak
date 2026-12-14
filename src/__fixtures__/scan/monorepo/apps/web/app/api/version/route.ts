import { withPerf } from "@acme/shared/perf";

export async function GET() {
  return Response.json({ v: await withPerf("v", async () => 1) });
}
