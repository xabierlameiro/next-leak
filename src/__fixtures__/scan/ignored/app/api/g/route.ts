import { generated } from "../../../lib/generated";

export function GET() {
  return Response.json({ generated });
}
