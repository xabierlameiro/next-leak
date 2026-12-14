import axios from "axios";
import { NextResponse } from "next/server";

export async function proxy() {
  await axios.get("https://example.com/health", { signal: AbortSignal.timeout(5000) });
  return NextResponse.next();
}

export const config = { matcher: ["/dashboard/:path*"] };
