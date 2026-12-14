import { booted } from "../../../lib/boot";

export function GET() {
  return Response.json({ booted });
}
