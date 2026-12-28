import { mark } from "../../../lib/out/perf";

export function GET() {
  mark();
  return Response.json({});
}
