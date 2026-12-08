import autocannon from "autocannon";
import {
  bodyIsPerRequest,
  expandBody,
  fetchInitFor,
  headersFor,
  nextBodyNumber,
  type RequestShape,
} from "./request-shape.js";
import { boundedMarkerOf, ROUTE_CONFIG_FILE, UNIQUE_MARKER } from "./route-config.js";

export type LoadPhaseOptions = {
  url: string;
  /** Total number of requests to send. */
  amount: number;
  connections: number;
  /** Sent with every request (compression, cookies, auth). */
  headers?: Record<string, string>;
  /**
   * Method and body every request is sent with. Absent means a plain GET, the
   * run as it has always been.
   */
  request?: RequestShape;
  /** Request these paths in turn instead of the one in `url`. */
  paths?: readonly string[];
  /**
   * Maximum tolerated ratio of non-2xx responses plus socket errors before
   * the phase fails. A route that errors under load must fail the run, not
   * silently measure garbage. Default: 0.01 (1%).
   */
  maxErrorRatio?: number;
};

export type LoadPhaseResult = {
  sent: number;
  ok2xx: number;
  non2xx: number;
  errors: number;
  timeouts: number;
  durationSeconds: number;
};

export class LoadError extends Error {
  readonly result: LoadPhaseResult;
  /**
   * Set when every failure is the route turning the request away for a reason
   * that is not a fault in it (a redirect, missing credentials, no handler for
   * the method this run sends).
   */
  readonly notAFault: string | undefined;

  constructor(message: string, result: LoadPhaseResult, notAFault?: string) {
    super(message);
    this.name = "LoadError";
    this.result = result;
    this.notAFault = notAFault;
  }
}

const QUOTED_BODY_LIMIT = 160;

/** The start of an error body, quoted, when it is short text worth showing. */
function saying(body: string): string {
  const text = body.replace(/\s+/g, " ").trim();
  if (text === "" || text.startsWith("<")) {
    return "";
  }
  const shown = text.length > QUOTED_BODY_LIMIT ? `${text.slice(0, QUOTED_BODY_LIMIT)}…` : text;
  return `. It said: ${shown}`;
}

/**
 * What a route that answers no request with a 2xx is telling the client, when
 * that is not a fault in the route.
 *
 * A localized app answers `/` with a 307 to `/es`. A product's API answers 401
 * until the request carries a session, and a handler that only exports `POST`
 * answers 405 to the GET this tool sends: on umami, every `/api/auth/*` and
 * `/api/admin/*` route came back as "a fault in the route — fix that before
 * measuring it", which is advice for a different problem. One extra request
 * turns each of those into an instruction.
 */
async function describeAnswer(
  url: string,
  headers: Record<string, string> | undefined,
  request: RequestShape | undefined
): Promise<string | null> {
  try {
    // The probe asks the way the load asked: a POST route probed with a GET
    // would answer 405 whatever was wrong with the load, and the advice would
    // be about the probe instead of the route.
    const response = await fetch(url, { redirect: "manual", ...fetchInitFor(request, headers) });
    const body = await response.text().catch(() => "");
    const { status } = response;
    const location = response.headers.get("location");
    if (status >= 300 && status < 400 && location !== null) {
      return `the route redirects (${status}) to "${location}" — measure that route instead`;
    }
    if (status === 401 || status === 403) {
      return (
        `the route answers ${status}: it wants credentials this run did not send — set the ` +
        `header it expects (a cookie, an authorization token) under "headers" in ${ROUTE_CONFIG_FILE}`
      );
    }
    if (status === 400 || status === 422) {
      return (
        `the route answers ${status}: it rejects the request as sent, most often for a query ` +
        `string it requires — give it one under "query" in ${ROUTE_CONFIG_FILE}${saying(body)}`
      );
    }
    if (status === 405) {
      const method = request?.method ?? "GET";
      return (
        `the route answers 405 to ${method}, the method this run sends: it has no ${method} handler to measure` +
        (request === undefined
          ? ` — if it answers another method, name it under "requests" in ${ROUTE_CONFIG_FILE}, ` +
            `e.g. "requests": { "<route>": { "method": "POST", "body": "{}" } }`
          : ` — set the method it does answer under "requests" in ${ROUTE_CONFIG_FILE}`)
      );
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Whether the app answers for params it never prerendered.
 *
 * A varying sample value is what makes a keyed leak visible, and on an app with
 * a closed param set (`generateStaticParams` plus `dynamicParams = false`) it is
 * also what makes every request a 404. The two look identical in the counters —
 * a wall of non-2xx — and the honest answer is not a guess: request one value
 * the marker would produce and one the app is known to serve, and compare.
 *
 * Measured on an app with `post-0..post-2` prerendered and `dynamicParams` off:
 * `/post-0` answers 200, `/post-3` answers 404. Without this probe the run told
 * the user the fault was in their route, and sent them to inspect a route that
 * was working correctly.
 *
 * Note this branch cannot occur under `cacheComponents`: Next rejects
 * `dynamicParams` at build time when it is enabled, so those apps always render
 * on demand.
 */
export async function describeUnprerenderedParams(
  url: string,
  request?: RequestShape
): Promise<string | null> {
  const bounded = boundedMarkerOf(url);
  const marker = bounded === null ? UNIQUE_MARKER : bounded.marker;
  if (!url.includes(marker)) {
    return null;
  }
  // A high value the build is very unlikely to have prerendered, against the
  // first one it almost certainly did.
  const probe = async (value: string): Promise<number | null> => {
    try {
      const response = await fetch(url.split(marker).join(value), {
        redirect: "manual",
        ...fetchInitFor(request, undefined),
      });
      return response.status;
    } catch {
      return null;
    }
  };
  const [novel, familiar] = await Promise.all([probe("999999"), probe("0")]);
  if (novel === null || familiar === null) {
    return null;
  }
  // Only a conclusion when the two disagree. Both failing means something else
  // is wrong and the route diagnosis should have its say.
  if (novel === 404 && familiar >= 200 && familiar < 300) {
    return (
      `the sample value varies per request (\`${marker}\`) and this app answers 404 ` +
      `for params it never prerendered — the route itself is fine, the value is ` +
      `the problem. Bound it to the params your build did prerender ` +
      `(\`{n%N}\` with N of them), or drop the marker and accept that every ` +
      `request serves the same cached entry`
    );
  }
  return null;
}

/**
 * The per-request sequence a phase needs when one fixed request is not what it
 * sends: a path that cycles through `{n%N}` values, a list of prerendered
 * paths, or a body whose `{n}` / `{n%N}` changes on every request.
 *
 * One counter, shared across connections on purpose: what matters is how many
 * distinct keys the app sees over the phase, not which connection sent which.
 * The path counts from 0 in every phase; a body counts over the whole run
 * (see `nextBodyNumber`), so the two agree only within the first phase.
 *
 * The body is expanded here rather than through autocannon's `idReplacement`
 * because that one is unbounded by construction (no `{n%N}`) and rewrites the
 * Content-Length by a fixed guess of the id's width.
 */
function perRequestSequence(
  options: LoadPhaseOptions,
  pathTemplate: string,
  bounded: ReturnType<typeof boundedMarkerOf>
): { origin: string; requests: Array<Record<string, unknown>> } | undefined {
  const { paths, request } = options;
  const listed = paths !== undefined && paths.length > 0;
  const body = request?.body;
  const bodyVaries = bodyIsPerRequest(body);
  if (!listed && bounded === null && !bodyVaries) {
    return undefined;
  }
  // Deliberately not `parsed.pathname`: that returns the percent-encoded form,
  // where `{n%5}` has become `%7Bn%255%7D` and the marker no longer matches.
  const origin = new URL(options.url).origin;
  const template = pathTemplate.slice(origin.length);
  let counter = 0;
  return {
    origin,
    requests: [
      {
        setupRequest: (outgoing: Record<string, unknown>) => {
          const n = counter;
          counter += 1;
          const path = listed
            ? paths[n % paths.length]
            : bounded === null
              ? template
              : template.split(bounded.marker).join(String(n % bounded.bound));
          return {
            ...outgoing,
            path,
            ...(bodyVaries && body !== undefined && { body: expandBody(body, nextBodyNumber()) }),
          };
        },
      },
    ],
  };
}

/**
 * Added when a phase that timed out answered so little that concurrency is not
 * the whole story. On tailwindcss.com `/api/og` draws an image in 0.6–1 s and
 * answered 3 of 2000 requests: fewer connections do not make that route fit
 * 2000 requests into a cycle, fewer requests do. A phase that answered nothing
 * says nothing about the route's pace, so it gets no note.
 */
export function slowRouteNote(result: LoadPhaseResult): string {
  if (result.ok2xx === 0 || result.ok2xx * 2 >= result.sent || result.durationSeconds <= 0) {
    return "";
  }
  const rate = result.ok2xx / result.durationSeconds;
  return (
    `. It answered ${result.ok2xx} of ${result.sent} in ${Math.round(result.durationSeconds)}s ` +
    `(about ${rate.toFixed(1)} req/s): if the route is that slow on its own, lower --requests ` +
    `as well, until a cycle fits its pace`
  );
}

/**
 * What the failures look like, and which knob addresses them.
 *
 * A failed load phase says the run did not happen; it does not say whose fault
 * that is, and the two causes need opposite responses. Measured on the
 * vercel/next.js#97424 reproduction: 103 of 300 requests failed with 0 non-2xx
 * and 70 timeouts — the app could not serve 5 concurrent renders that each fan
 * out to 30 fetches. Reading that as "the route is broken" sends someone to
 * file a bug against their own app; reading it as saturation sends them to
 * lower the load, which is what actually gets a measurement.
 */
function diagnoseFailure(result: LoadPhaseResult, connections: number): string {
  if (result.timeouts > result.non2xx) {
    return (
      ` — the failures are timeouts rather than error responses, so the load may ` +
      `simply be more than the app or something it calls can serve; lower ` +
      `--connections (currently ${connections}) and re-run before concluding ` +
      `anything about memory${slowRouteNote(result)}`
    );
  }
  if (result.non2xx > 0) {
    return (
      ` — the app answered with errors under load, which is a fault in the route ` +
      `rather than too much traffic; fix that before measuring it`
    );
  }
  return "";
}

/**
 * What the app's own answers say about a failed phase: params it never
 * prerendered, or a redirect. `redirect` is set only when nothing but
 * redirects came back, since a route that also errors is a failure.
 */
async function explainNon2xx(
  options: LoadPhaseOptions,
  result: LoadPhaseResult,
  failures: number
): Promise<{ explained: string | null; notAFault: string | undefined }> {
  if (result.non2xx === 0) {
    return { explained: null, notAFault: undefined };
  }
  const unprerendered = await describeUnprerenderedParams(options.url, options.request);
  if (unprerendered !== null) {
    return { explained: unprerendered, notAFault: undefined };
  }
  const answer = await describeAnswer(options.url, options.headers, options.request);
  return {
    explained: answer,
    notAFault: answer !== null && result.non2xx === failures ? answer : undefined,
  };
}

/** Runs one bounded load phase and fails when the error budget is exceeded. */
export async function runLoadPhase(options: LoadPhaseOptions): Promise<LoadPhaseResult> {
  // `{n}` in the path means "every request must be a distinct URL" — the only
  // way to exercise leaks keyed by URL (route caches, LRUs). autocannon does
  // this natively through `[<id>]` + idReplacement, one unique id per request.
  const unique = options.url.includes(UNIQUE_MARKER);
  const url = unique ? options.url.split(UNIQUE_MARKER).join("[<id>]") : options.url;

  // `{n%N}` needs a *bounded* set of distinct URLs, revisited across cycles —
  // the shape a real ISR cache or a keyed LRU actually has. autocannon's
  // idReplacement is unbounded by construction, so the sequence is generated
  // here instead, one path per request.
  const bounded = boundedMarkerOf(options.url);
  const boundedRequests = perRequestSequence(options, url, bounded);
  const headers = headersFor(options.request, options.headers);

  const raw = await autocannon({
    url: boundedRequests === undefined ? url : boundedRequests.origin,
    amount: options.amount,
    connections: options.connections,
    ...(headers !== undefined && { headers }),
    ...(options.request !== undefined && { method: options.request.method }),
    ...(options.request?.body !== undefined && { body: options.request.body }),
    ...(unique && { idReplacement: true }),
    ...(boundedRequests !== undefined && { requests: boundedRequests.requests }),
  });

  const result: LoadPhaseResult = {
    sent: raw.requests.sent,
    ok2xx: raw["2xx"],
    non2xx: raw.non2xx,
    errors: raw.errors,
    timeouts: raw.timeouts,
    durationSeconds: raw.duration,
  };

  // Count everything that is not a recorded 2xx as a failure — not just
  // non2xx+errors. A connection reset before any response makes autocannon
  // report requests as sent with zero recorded responses, which
  // the narrower check accepted: the route was never really loaded, yet it
  // would have produced a confident "stable" verdict.
  //
  // Client abandonment deliberately has no seat here: it once did, via
  // autocannon's whole-second timeout, which cannot abandon a route that
  // answers in milliseconds and cut before the first byte besides. The
  // raw-socket phase (abandon-load.ts) is the one implementation.
  const failures = Math.max(options.amount - result.ok2xx, 0);
  const ratio = options.amount === 0 ? 0 : failures / options.amount;
  if (ratio > (options.maxErrorRatio ?? 0.01)) {
    const unanswered = failures - result.non2xx - result.errors - result.timeouts;
    // Ordered by how specific the answer is. A varying value hitting a closed
    // param set is the one cause the run can prove rather than infer, so it is
    // asked first; blaming the route is the fallback, not the default.
    const { explained, notAFault } = await explainNon2xx(options, result, failures);
    throw new LoadError(
      `${failures} of ${options.amount} requests failed against ${options.url} ` +
        `(${result.non2xx} non-2xx, ${result.errors} errors, ${result.timeouts} timeouts` +
        (unanswered > 0 ? `, ${unanswered} with no recorded response` : "") +
        ")" +
        (explained === null ? diagnoseFailure(result, options.connections) : ` — ${explained}`),
      result,
      notAFault
    );
  }
  return result;
}
