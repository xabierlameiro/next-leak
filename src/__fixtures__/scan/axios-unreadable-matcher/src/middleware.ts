import axios from "axios";
const paths = ["/dashboard"];
const client = axios.create({ timeout: 1000 });

export async function middleware() {
  await client.get("https://example.com", { signal: AbortSignal.timeout(1000) });
}

export const config = { matcher: paths };
