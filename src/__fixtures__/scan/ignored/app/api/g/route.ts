import { f } from "../../../dist/out";
import { generated } from "../../../lib/generated";

export function GET() {
  f();
  return Response.json({ generated });
}
