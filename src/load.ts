import { REVALIDATE_HEADER } from "./isr.js";
import autocannon from "autocannon";
import {
  boundedBody,
  boundedMarkerOf,
  probeInit,
  ROUTE_CONFIG_FILE,
  UNIQUE_MARKER,
  type RouteRequest,
} from "./route-config.js";

export type LoadPhaseOptions = {
  url: string;
  /** Total number of requests to send. */
  amount: number;
  connections: number;
  /** Sent with every request (compression, cookies, auth). */
  headers?: Record<string, string>;
  /** Method and body of every request. Default: a GET with no body. */
  request?: RouteRequest;
  /** Request these paths in turn instead of the one in `url`. */
  paths?: readonly string[];
  /**
   * Maximum tolerated ratio of non-2xx responses plus socket errors before
   * the phase fails. A route that errors under load must fail the run, not
   * silently measure garbage. Default: 0.01 (1%).
   */
  maxErrorRatio?: number;
  /**
   * What the measured server has written to stderr so far. Read only when a
   * route answers 5xx, to quote the line the app logged for it.
   */
  serverLog?: () => string;
  /**
   * The load is driven through revalidation: every request carries the build's
   * revalidation header and re-renders the page. Only changes what a failure by
   * timeouts says, never what is sent.
   */
  revalidationDriven?: boolean;
  /** What one driven render took, in ms, when known from an earlier phase. */
  renderMs?: number;
  /** Names the phase in progress lines ("cycle 2 load"). */
  label?: string;
  /** Receives a line at most once a minute while the phase runs long. */
  onProgress?: (message: string) => void;
  /** Clock for the progress lines, in ms. Default: Date.now. */
  now?: () => number;
  /**
   * Asked on every tick (about once a second) with the requests answered so
   * far and the seconds the phase has run. Returning true stops the phase
   * there: it resolves with what it has, marked `stopped`, and the error-ratio
   * check does not apply to the requests that were never sent.
   */
  stopWhen?: (answered: number, seconds: number) => boolean;
};

export type LoadPhaseResult = {
  sent: number;
  ok2xx: number;
  non2xx: number;
  errors: number;
  timeouts: number;
  durationSeconds: number;
  /** Set when `stopWhen` ended the phase before its amount was sent. */
  stopped?: true;
};

export class LoadError extends Error {
  readonly result: LoadPhaseResult;
  /**
   * Set when every failure is the route turning the request away for a reason
   * that is not a fault in it (a redirect, missing credentials, no handler for
   * the method sent).
   */
  readonly notAFault: string | undefined;
  /** The connections the failed phase ran with. */
  readonly connections: number | undefined;

  constructor(message: string, result: LoadPhaseResult, notAFault?: string, connections?: number) {
    super(message);
    this.name = "LoadError";
    this.result = result;
    this.notAFault = notAFault;
    this.connections = connections;
  }
}

const QUOTED_BODY_LIMIT = 160;

/** The start of an error body, quoted, when it is short text worth showing. */
export function saying(body: string): string {
  const text = body.replace(/\s+/g, " ").trim();
  if (text === "" || text.startsWith("<")) {
    return "";
  }
  const shown = text.length > QUOTED_BODY_LIMIT ? `${text.slice(0, QUOTED_BODY_LIMIT)}…` : text;
  return `. It said: ${shown}`;
}

const ANSI = /\u001b\[[0-9;]*[A-Za-z]/g;
const ERROR_LINE = /^\s*(?:⨯\s*)?(?:[A-Za-z]*Error|Uncaught [A-Za-z]*Error)\b.*:/;
// An error marker anywhere in the line: `[auth][error] ...`, `[Error: ...]`,
// `TypeError: ...` after a prefix, `Error [AuthError]: ...`.
const ERROR_MARKER = /\[error\]|\b[A-Za-z]*Error\b(?:\s*\[[^\]]*\])?\s*:|\bError\s*\[/i;
const STACK_FRAME = /^at\s/;
const ONLY_PUNCTUATION = /^[\s{}[\]()<>,;:.'"`|\\/-]*$/;

/**
 * The line of a captured stderr worth quoting: the last one that reads as an
 * error message, else the first line of the last error block (a line at the
 * left margin, before the indented properties of a printed object), else the
 * last that is neither only punctuation nor a stack frame; "" when nothing
 * qualifies. Measured 2026-12-09 on turborepo docs `/feed.xml` without
 * OG_IMAGE_SECRET: Next prints a multi-line error object, so the last line was
 * `}` and the useful `Error: OG_IMAGE_SECRET is not configured` sat eight lines
 * above it. On ai-chatbot `/api/auth/guest` the object ended in
 * `provider: 'guest'`, a property of the error and not the error.
 */
export function usefulLogLine(log: string): string {
  const raw = log
    .replace(ANSI, "")
    .split("\n")
    .map((part) => part.replace(/\s+$/, ""))
    .filter((part) => part.trim() !== "");
  const lines = raw.map((part) => part.trim());
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? "";
    if (!STACK_FRAME.test(line) && (ERROR_LINE.test(line) || ERROR_MARKER.test(line))) {
      return line.replace(/^⨯\s*/, "");
    }
  }
  for (let i = raw.length - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? "";
    if (!/^\s/.test(raw[i] ?? "") && !ONLY_PUNCTUATION.test(line) && !STACK_FRAME.test(line)) {
      return line;
    }
  }
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i] ?? "";
    if (!ONLY_PUNCTUATION.test(line) && !STACK_FRAME.test(line)) {
      return line;
    }
  }
  return "";
}

/** The line the server logged worth quoting, bounded like a quoted body. */
export function lastLogged(serverLog: (() => string) | undefined): string {
  const line = usefulLogLine(serverLog?.() ?? "");
  if (line === "") {
    return "";
  }
  const shown = line.length > QUOTED_BODY_LIMIT ? `${line.slice(0, QUOTED_BODY_LIMIT)}…` : line;
  return `. The server logged: ${shown}`;
}

/**
 * The error the server logged with this digest: Next prints the message, a
 * stack, then the error's properties, `digest: 'N'` among them. Empty when the
 * log holds no such block (it keeps only the start and end of the output).
 */
export function loggedForDigest(serverLog: (() => string) | undefined, digest: string): string {
  const lines = (serverLog?.() ?? "").replace(ANSI, "").split("\n");
  // An app can set a digest of its own, with any character in it.
  const literal = digest.replace(/[\\^$.*+?()[\]{}|/-]/g, String.raw`\$&`);
  const logged = new RegExp(String.raw`\bdigest\W{1,3}${literal}(?!\w)`);
  const at = lines.findIndex((line) => logged.test(line));
  if (at < 0) {
    return "";
  }
  let start = at;
  while (start > 0 && (/^\s/.test(lines[start] ?? "") || /^[})\]]/.test(lines[start] ?? ""))) {
    start -= 1;
  }
  return lastLogged(() => lines.slice(start, at).join("\n"));
}

export type Probe = { status: number; body: string; location: string | null };

/** One request shaped like the load's own, redirects not followed. */
export async function probeRoute(
  url: string,
  headers: Record<string, string> | undefined,
  request: RouteRequest | undefined
): Promise<Probe | null> {
  try {
    const response = await fetch(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
      ...probeInit(request),
      ...(headers !== undefined && { headers }),
    });
    const body = await response.text().catch(() => "");
    return { status: response.status, body, location: response.headers.get("location") };
  } catch {
    return null;
  }
}

/**
 * A route that throws on the server. Measured: lobe-chat started without
 * KEY_VAULTS_SECRET answered 500 on all 34 routes, supabase www answers 500
 * `{"error":"API configuration error"}` on routes whose external service is not
 * configured, and ai-chatbot's `/api/auth/guest` answers 500 in 0.3 s when
 * Postgres is unreachable. In each the app said why and the run did not.
 */
export function describeServerError(
  probe: Probe,
  serverLog: (() => string) | undefined,
  headers?: Record<string, string>
): string {
  // Measured 2026-12-09 on turborepo docs `/feed.xml` (ISR, 2592000 s): the
  // header made Next re-run the handler, which threw; a server started by hand
  // answered 200 from the prerendered copy, so curl could not reproduce the 500.
  const revalidated = Object.keys(headers ?? {}).some((name) => name.toLowerCase() === REVALIDATE_HEADER)
    ? `. next-leak asked this route to re-render on every request (header ${REVALIDATE_HEADER}); ` +
      `a plain request may still be served the prerendered copy`
    : "";
  return (
    `the route answers ${probe.status}: it threw on the server, and the usual causes are an ` +
    `environment variable or a service (a database, an API key) this run did not have — ` +
    `next-leak starts the build with the environment it was launched from, so launch it with ` +
    `what the route needs${saying(probe.body)}${lastLogged(serverLog)}${revalidated}`
  );
}

/**
 * What a route that answers no request with a 2xx is telling the client, and
 * whether that is not a fault in the route.
 *
 * A localized app answers `/` with a 307 to `/es`. A product's API answers 401
 * until the request carries a session, and a handler that only exports `POST`
 * answers 405 to the GET this tool sends by default: on umami, every
 * `/api/auth/*` and `/api/admin/*` route came back as "a fault in the route —
 * fix that before measuring it", which is advice for a different problem. One
 * extra request turns each of those into an instruction.
 *
 * The request is the load's own, method and body included: asked with a GET, a
 * route measured with POST would have its GET handler's answer explained.
 */
async function describeAnswer(
  url: string,
  headers: Record<string, string> | undefined,
  request: RouteRequest | undefined,
  serverLog?: () => string
): Promise<{ message: string; notAFault: boolean } | null> {
  const probe = await probeRoute(url, headers, request);
  return probe === null ? null : describeProbe(probe, { url, request, serverLog, headers });
}

/** What the redirect advice needs beyond the answer itself. */
export type ProbeContext = {
  url: string;
  request: RouteRequest | undefined;
  serverLog: (() => string) | undefined;
  /** The headers the request carried, to tell a revalidation-driven request from a plain one. */
  headers?: Record<string, string> | undefined;
  /**
   * The status a redirect's target answered when it was asked as well, by path,
   * or undefined when it was not asked. Without it the target is assumed fine.
   */
  statusOf?: (path: string) => number | undefined;
};

/** The path and query a `location` points to on the same host as `url`, or null when it leaves it. */
function sameHostPath(location: string, url: string): string | null {
  try {
    const base = new URL(url);
    const target = new URL(location, base);
    return target.host === base.host ? `${target.pathname}${target.search}` : null;
  } catch {
    return null;
  }
}

/** The path (no query) a redirect leads to on the same host as `url`, or null when it leaves it. */
export function redirectPath(location: string, url: string): string | null {
  const target = sameHostPath(location, url);
  return target === null ? null : target.replace(/[?#].*$/, "");
}

/** Whether a redirect leads back to the very URL that was asked. */
export function redirectsToItself(location: string, url: string): boolean {
  const target = sameHostPath(location, url);
  return target !== null && target === sameHostPath(url, url);
}

/** The status a redirect's target answered when it was asked too, or undefined. */
export function redirectTargetStatus(location: string, context: ProbeContext): number | undefined {
  const target = sameHostPath(location, context.url);
  if (target === null) {
    return undefined;
  }
  // ai-chatbot redirects to `/api/auth/guest?redirectUrl=<the route>`: the
  // query differs per route, the destination that answered 500 is one path.
  return context.statusOf?.(target) ?? context.statusOf?.(target.replace(/[?#].*$/, ""));
}

/** Whether a status is an answer that leaves nothing to measure at the target. */
export const isNotServing = (status: number): boolean => status < 200 || status >= 300;

/**
 * The advice for a redirect. `measure that route instead` is only true when
 * the target is another path that serves: turborepo's docs skipped `/icon.png`
 * and `/apple-icon.png` pointing each at its own path, and ai-chatbot sends
 * every route to `/api/auth/guest`, which answers 500.
 */
function describeRedirect(status: number, location: string, context: ProbeContext): string {
  if (redirectsToItself(location, context.url)) {
    return (
      `the route redirects (${status}) to itself ("${location}") for this request — the answer ` +
      `most often depends on a header such as Accept or Host, so there is no other route to ` +
      `measure instead; set the header it wants under "headers" in ${ROUTE_CONFIG_FILE}`
    );
  }
  const answered = redirectTargetStatus(location, context);
  if (answered !== undefined && isNotServing(answered)) {
    return `the route redirects (${status}) to "${location}", which answers ${answered} itself — there is nothing there to measure instead`;
  }
  return `the route redirects (${status}) to "${location}" — measure that route instead`;
}

/** The decision `describeAnswer` takes from one answer; pure, so a preflight can reuse it. */
export function describeProbe(
  probe: Probe,
  context: ProbeContext
): { message: string; notAFault: boolean } | null {
  const method = context.request?.method ?? "GET";
  const request = context.request;
  const serverLog = context.serverLog;
  const url = context.url;
  const { status, body, location } = probe;
  const turnedAway = (message: string) => ({ message, notAFault: true });
  if (status >= 300 && status < 400 && location !== null) {
    return turnedAway(describeRedirect(status, location, context));
  }
  if (status === 401 || status === 403) {
    return turnedAway(
      `the route answers ${status}: it wants credentials this run did not send — set the ` +
        `header it expects (a cookie, an authorization token) under "headers" in ${ROUTE_CONFIG_FILE}`
    );
  }
  if (status === 400 || status === 422) {
    // With a body configured, the body is what the route read and refused;
    // pointing at "query" then has someone fixing the wrong key.
    return turnedAway(
      request?.body === undefined
        ? `the route answers ${status}: it rejects the request as sent, most often for a query ` +
            `string it requires — give it one under "query" in ${ROUTE_CONFIG_FILE}${saying(body)}`
        : `the route answers ${status}: it rejects the request as sent, most often for its body — ` +
            `check the "body" this route has under "requests" in ${ROUTE_CONFIG_FILE}, and the ` +
            `content-type it expects under "headers"${saying(body)}`
    );
  }
  if (status === 405) {
    return turnedAway(
      `the route answers 405 to ${method}: it has no ${method} handler to measure — name the ` +
        `method it does export, and the body it reads, under "requests" in ${ROUTE_CONFIG_FILE}`
    );
  }
  // Below here the route is at fault or the run is mis-aimed: not a reason to
  // skip the route quietly, so these stay failures.
  if (status >= 500) {
    return { message: describeServerError(probe, serverLog, context.headers), notAFault: false };
  }
  if (status === 404) {
    let path = url;
    try {
      const parsed = new URL(url);
      path = `${parsed.pathname}${parsed.search}`;
    } catch {
      // Keep the url as given.
    }
    return {
      message:
        `the route answers 404 to ${path}: nothing is served at that path — a route that only ` +
        `exists for certain params or behind a rewrite needs its path under "routes" in ` +
        `${ROUTE_CONFIG_FILE}${saying(body)}`,
      notAFault: false,
    };
  }
  return null;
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
  request?: RouteRequest,
  headers?: Record<string, string>
): Promise<string | null> {
  const bounded = boundedMarkerOf(url);
  const marker = bounded === null ? UNIQUE_MARKER : bounded.marker;
  if (!url.includes(marker)) {
    return null;
  }
  // A route measured with its own method and body is probed with them, and
  // with the headers that go with the body: a GET would compare the answers of
  // a handler the load never calls.
  const init =
    request === undefined ? {} : { ...probeInit(request), ...(headers !== undefined && { headers }) };
  // A high value the build is very unlikely to have prerendered, against the
  // first one it almost certainly did.
  const probe = async (value: string): Promise<number | null> => {
    try {
      const response = await fetch(url.split(marker).join(value), { redirect: "manual", ...init });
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

type RequestSequence = { origin: string; requests: Array<Record<string, unknown>> };

/**
 * One request at a time, for a phase that a single fixed request does not
 * describe: a list of paths requested in turn, a path cycling through exactly
 * `bound` distinct values, a body doing the same.
 *
 * The counter is shared across connections on purpose: what matters is how many
 * distinct keys the app sees over the phase, not which connection sent which.
 * It is also shared between path and body, so a route keyed by both sees the
 * same value in each.
 */
function requestSequence(
  fullUrl: string,
  paths: readonly string[] | undefined,
  body: string | undefined
): RequestSequence | undefined {
  const bounded = paths === undefined ? boundedMarkerOf(fullUrl) : null;
  const variedBody = body !== undefined && boundedMarkerOf(body) !== null ? body : undefined;
  if (paths === undefined && bounded === null && variedBody === undefined) {
    return undefined;
  }
  // Deliberately not `parsed.pathname`: that returns the percent-encoded form,
  // where `{n%5}` has become `%7Bn%255%7D` and the marker no longer matches.
  const parsed = new URL(fullUrl);
  const template = fullUrl.slice(parsed.origin.length);
  const pathOf = (counter: number): string | undefined => {
    if (paths !== undefined) {
      return paths[counter % paths.length];
    }
    return bounded === null
      ? template
      : template.split(bounded.marker).join(String(counter % bounded.bound));
  };
  let counter = 0;
  return {
    origin: parsed.origin,
    requests: [
      {
        setupRequest: (request: Record<string, unknown>) => {
          const current = counter;
          counter += 1;
          return {
            ...request,
            path: pathOf(current),
            ...(variedBody !== undefined && { body: boundedBody(variedBody, current) }),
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
export function diagnoseFailure(result: LoadPhaseResult, options: LoadPhaseOptions): string {
  const connections = options.connections;
  if (result.timeouts > result.non2xx && options.revalidationDriven === true) {
    return drivenTimeouts(result, options);
  }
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
 * What timeouts mean on a route driven through revalidation. Measured
 * 2026-12-09 on chakra-ui apps/www: `/docs/[...slug]` answers in 5 ms from the
 * cache and in 50-250 ms with the header (230 ms for a 665 KB page), so 100
 * connections queue each request 10-25 s behind one thread, over autocannon's
 * 10 s request timeout. The generic advice blames the app; here the renders
 * are the measurement.
 */
function drivenTimeouts(result: LoadPhaseResult, options: LoadPhaseOptions): string {
  const render =
    options.renderMs === undefined ? "" : ` (one such render took ${Math.round(options.renderMs)} ms)`;
  return (
    ` — the failures are timeouts, and this route is driven through revalidation: every request ` +
    `carries ${REVALIDATE_HEADER} and re-renders the page${render}, which is what is measured and ` +
    `not a fault of the app. Lower --connections (currently ${options.connections}; 10 usually ` +
    `fits) or --requests${slowRouteNote(result)}`
  );
}

/**
 * Progress for a phase that runs long: how many requests answered, at what
 * rate, and how long the whole phase takes at that rate. The first line comes
 * after a minute, then at most one a minute. A 10-connection pass of 8000
 * renders at ~10 req/s is 13 minutes, which printed nothing before.
 */
export const LOAD_PROGRESS_INTERVAL_MS = 60_000;

export function createLoadProgress(config: {
  label: string;
  amount: number;
  now: () => number;
  emit: (message: string) => void;
}): { tick: (answered: number) => void } {
  const startedMs = config.now();
  let lastMs = startedMs;
  return {
    tick(answered) {
      const nowMs = config.now();
      if (nowMs - lastMs < LOAD_PROGRESS_INTERVAL_MS || answered <= 0) {
        return;
      }
      lastMs = nowMs;
      const seconds = (nowMs - startedMs) / 1000;
      const rate = answered / seconds;
      const minutes = config.amount / rate / 60;
      config.emit(
        `${config.label}: ${answered} of ${config.amount} requests answered in ${Math.round(seconds)}s ` +
          `(${rate.toFixed(1)} req/s), about ${minutes < 1 ? "<1" : Math.round(minutes)} min for the phase at that rate`
      );
    },
  };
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
    // ai-chatbot's `/api/auth/guest` answers 500 in 0.3 s with nobody asking,
    // yet under load 186 of 200 requests timed out and the advice was to lower
    // --connections. One idle request tells the two apart: a route that fails
    // alone is not failing for traffic.
    if (result.timeouts > 0) {
      const probe = await probeRoute(options.url, options.headers, options.request);
      if (probe !== null && probe.status >= 500) {
        return { explained: describeServerError(probe, options.serverLog, options.headers), notAFault: undefined };
      }
    }
    return { explained: null, notAFault: undefined };
  }
  const unprerendered = await describeUnprerenderedParams(options.url, options.request, options.headers);
  if (unprerendered !== null) {
    return { explained: unprerendered, notAFault: undefined };
  }
  const answer = await describeAnswer(options.url, options.headers, options.request, options.serverLog);
  return {
    explained: answer?.message ?? null,
    notAFault: answer?.notAFault === true && result.non2xx === failures ? answer.message : undefined,
  };
}

/** `{n}` as autocannon spells it: one generated id per request, wherever the tag appears. */
const uniquePerRequest = (value: string): string => value.split(UNIQUE_MARKER).join("[<id>]");

/** Runs one bounded load phase and fails when the error budget is exceeded. */
export async function runLoadPhase(options: LoadPhaseOptions): Promise<LoadPhaseResult> {
  // `{n}` in the path means "every request must be a distinct URL" — the only
  // way to exercise leaks keyed by URL (route caches, LRUs). autocannon does
  // this natively through `[<id>]` + idReplacement, one unique id per request.
  // The same tag works in the body, where autocannon also corrects the
  // Content-Length for the id it writes, and a request carrying it in both
  // places gets the same id in each.
  const body = options.request?.body;
  const unique = options.url.includes(UNIQUE_MARKER) || body?.includes(UNIQUE_MARKER) === true;
  const url = unique ? uniquePerRequest(options.url) : options.url;
  const sentBody = body !== undefined && unique ? uniquePerRequest(body) : body;

  // `{n%N}` needs a *bounded* set of distinct values, revisited across cycles —
  // the shape a real ISR cache or a keyed LRU actually has. autocannon's
  // idReplacement is unbounded by construction, so the sequence is generated
  // here instead, one request at a time.
  const listed = options.paths !== undefined && options.paths.length > 0 ? options.paths : undefined;
  const sequence = requestSequence(url, listed, sentBody);

  const run = autocannon({
    url: sequence === undefined ? url : sequence.origin,
    amount: options.amount,
    connections: options.connections,
    ...(options.headers !== undefined && { headers: options.headers }),
    ...(options.request !== undefined && { method: options.request.method }),
    ...(sentBody !== undefined && { body: sentBody }),
    ...(unique && { idReplacement: true }),
    ...(sequence !== undefined && { requests: sequence.requests }),
  });
  // Driven by autocannon's own once-a-second tick, which stops with the phase:
  // no timer of ours outlives it.
  let stoppedEarly = false as boolean;
  if (options.stopWhen !== undefined) {
    const stopWhen = options.stopWhen;
    const clockNow = options.now ?? Date.now;
    const startedMs = clockNow();
    const tracker = run as unknown as { on: (event: string, listener: () => void) => void; stop: () => void };
    let answered = 0;
    tracker.on("response", () => {
      answered += 1;
    });
    tracker.on("tick", () => {
      if (!stoppedEarly && stopWhen(answered, (clockNow() - startedMs) / 1000)) {
        stoppedEarly = true;
        tracker.stop();
      }
    });
  }
  if (options.onProgress !== undefined) {
    const progress = createLoadProgress({
      label: options.label ?? "load",
      amount: options.amount,
      now: options.now ?? Date.now,
      emit: options.onProgress,
    });
    // The promise autocannon returns is also its emitter; the typings omit it.
    const emitter = run as unknown as { on: (event: string, listener: () => void) => void };
    let answered = 0;
    emitter.on("response", () => {
      answered += 1;
    });
    emitter.on("tick", () => progress.tick(answered));
  }
  const raw = await run;

  const result: LoadPhaseResult = {
    sent: raw.requests.sent,
    ok2xx: raw["2xx"],
    non2xx: raw.non2xx,
    errors: raw.errors,
    timeouts: raw.timeouts,
    durationSeconds: raw.duration,
    ...(stoppedEarly && { stopped: true as const }),
  };
  if (stoppedEarly) {
    return result;
  }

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
        (explained === null ? diagnoseFailure(result, options) : ` — ${explained}`),
      result,
      notAFault,
      options.connections
    );
  }
  return result;
}
