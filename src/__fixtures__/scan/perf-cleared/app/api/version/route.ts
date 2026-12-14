import { withPerf } from "../../../lib/perf";

export async function GET() {
  const version = await withPerf("version", async () => "1.0.0");
  return Response.json({ version });
}
