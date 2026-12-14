import axios from "axios";

// Negative: the same call in a route handler is not measured.
export async function GET() {
  const response = await axios.get("https://example.com/health", { signal: AbortSignal.timeout(5000) });
  return Response.json({ status: response.status });
}
