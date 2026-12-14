/**
 * Whether a route's render failed while the response still said 200.
 *
 * Under the App Router a component that throws inside a Suspense boundary
 * does not change the status: the shell has already been sent, so React
 * streams the boundary's fallback and marks it with the error's digest —
 * `$RX("B:0","3227098399")` in the HTML, `E{"digest":"3227098399"}` in the
 * Flight payload. Counting status codes alone, such a route looks healthy and
 * gets measured: on the vercel/next.js#92287 reproduction, run without the
 * environment variable its data fetch needs, every request answered 200 with
 * the error fallback and 16.2.2 "did not reproduce".
 */

import { loggedForDigest } from "./load.js";
import { probeInit, ROUTE_CONFIG_FILE, type RouteRequest } from "./route-config.js";

/**
 * What `dynamic(..., { ssr: false })` and `useSearchParams()` outside Suspense
 * stream on purpose: the boundary renders on the client. Not an error — on
 * mhl5.vercel.app (Next 16.3.0) two pages carried it on every request and were
 * reported as failed renders.
 */
const CLIENT_BAILOUT = "BAILOUT_TO_CLIENT_SIDE_RENDERING";

const firstError = (html: string, pattern: RegExp): string | null => {
  for (const match of html.matchAll(pattern)) {
    if (match[1] !== undefined && match[1] !== CLIENT_BAILOUT) return match[1];
  }
  return null;
};

/** The digest of the first server render error the HTML reports, or null. */
export function renderErrorDigest(html: string): string | null {
  return firstError(html, /\$RX\("[^"]*","([^"]+)"/g) ?? firstError(html, /:E\{\\?"digest\\?":\\?"([^"\\]+)\\?"/g);
}

/**
 * The render called `redirect()` after the response had started streaming, so
 * the status stayed 200 and the redirect travels as a digest. Not a failure:
 * the app sends this request elsewhere on purpose. On cal.com, measured
 * without a session, 30 of 162 routes answered this way (to `/auth/login`)
 * and were reported as renders that threw.
 */
export class RenderRedirect extends Error {
  constructor(readonly location: string) {
    super(
      `the route answers 200 but redirects to "${location}" while it renders — measure that route ` +
        `instead, or if it is a sign-in page, give the run the session it wants under "headers" ` +
        `in ${ROUTE_CONFIG_FILE}`
    );
    this.name = "RenderRedirect";
  }
}

/** Where a `NEXT_REDIRECT;<type>;<location>;<status>;` digest points, or null. */
export function redirectTarget(digest: string): string | null {
  const parts = digest.split(";");
  return parts[0] === "NEXT_REDIRECT" && parts.length >= 4 ? parts.slice(2, -2).join(";") : null;
}

export type RenderFetch = (url: string, init: RequestInit) => Promise<Response>;

const HTTP_FALLBACK_CALLS: Record<string, string> = {
  "404": "notFound()",
  "403": "forbidden()",
  "401": "unauthorized()",
};

/**
 * Requests the route once and reports why its render failed, or null when it
 * rendered, is not HTML, or could not be read (the load itself will say).
 */
export async function inspectRender(
  url: string,
  headers: Record<string, string> | undefined,
  fetchImpl: RenderFetch = fetch,
  request?: RouteRequest,
  serverLog?: () => string
): Promise<string | RenderRedirect | null> {
  let body: string;
  try {
    const response = await fetchImpl(url, {
      redirect: "manual",
      // The route's own method and body: what a GET renders is not what the
      // load is about to measure when the route is requested another way.
      ...probeInit(request),
      ...(headers !== undefined && { headers }),
    });
    if (!(response.headers.get("content-type") ?? "").includes("text/html")) {
      return null;
    }
    body = await response.text();
  } catch {
    return null;
  }
  const digest = renderErrorDigest(body);
  if (digest === null) {
    return null;
  }
  const location = redirectTarget(digest);
  if (location !== null) {
    return new RenderRedirect(location);
  }
  // notFound(), forbidden() and unauthorized() travel as a digest too. Called
  // after the response started streaming, the status is already 200.
  const httpFallback = /^NEXT_HTTP_ERROR_FALLBACK;(\d{3})$/.exec(digest);
  if (httpFallback !== null) {
    const status = httpFallback[1] ?? "";
    const call = HTTP_FALLBACK_CALLS[status] ?? "an HTTP fallback";
    return (
      `the route answers 200 but renders Next's ${status} page: the app reaches ${call} for this ` +
      `path. Measuring it would describe that page, not the route — if the path should exist, ` +
      `give the route sample params that do`
    );
  }
  return (
    `the route answers 200 but its render failed: a server component threw and Next served ` +
    `the error fallback (React digest ${digest})${loggedForDigest(serverLog, digest)}. Measuring it would describe the error page, ` +
    `not the route — find digest ${digest} in the app's server output, fix the cause ` +
    `(often a missing environment variable or an unreachable upstream), and run again`
  );
}
