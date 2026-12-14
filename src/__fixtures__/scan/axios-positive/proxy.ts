// MEASURED CASE: reproduces vercel/next.js#84884 (+17.07 MB/1000 req on Next 16.3.5, Node 22.23).
import axios from "axios";
import { NextResponse } from "next/server";

export async function proxy() {
  await axios.get("https://example.com/health", { signal: AbortSignal.timeout(5000) });
  return NextResponse.next();
}

export const config = { matcher: ["/dashboard/:path*"] };
