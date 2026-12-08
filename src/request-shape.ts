/**
 * The HTTP method and body a route is measured with.
 *
 * Every request next-leak sends used to be a GET, so a route handler that only
 * exports `POST` answered 405 and could not be measured. The shape is resolved
 * once per route from `requests` in `next-leak.config.json` and handed to every
 * place that talks to the app — readiness, pre-flight probes, warm-up, load and
 * the abandon path — so none of them quietly goes back to GET.
 */

export const REQUEST_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
export type RequestMethod = (typeof REQUEST_METHODS)[number];

/**
 * A request that is not a plain GET. A route measured with a plain GET has no
 * shape at all (`undefined`), which is what keeps every existing run exactly
 * as it was.
 */
export type RequestShape = {
  method: RequestMethod;
  /** May carry `{n}` / `{n%N}`, expanded per request by the load phase. */
  body?: string;
};

const ANY_COUNTER = /\{n(?:%\d+)?\}/g;
const BOUNDED = /\{n%(\d+)\}/g;
const UNIQUE = "{n}";

/** Whether the body wants a different value on each request. */
export function bodyIsPerRequest(body: string | undefined): boolean {
  return body !== undefined && new RegExp(ANY_COUNTER.source).test(body);
}

let issued = 0;

/**
 * The next number for `{n}` / `{n%N}` in a body, counted over the whole run.
 *
 * Unlike a path, whose `{n%N}` restarts with every phase, a body that is meant
 * to be unique has to stay unique across warm-up and every cycle: a second
 * cycle replaying cycle one's payloads would hit whatever the app keyed on the
 * first and measure a cache that never grows.
 */
export function nextBodyNumber(): number {
  const number = issued;
  issued += 1;
  return number;
}

/**
 * The body for request number `counter`: `{n}` becomes the counter, `{n%N}`
 * becomes `counter % N`. The same arithmetic the load phase applies to paths,
 * so a body and a path asking for 200 distinct values mean the same thing.
 */
export function expandBody(body: string, counter: number): string {
  return body
    .replace(BOUNDED, (_match, bound: string) => String(counter % Number(bound)))
    .split(UNIQUE)
    .join(String(counter));
}

/**
 * The body for a request that is not part of the load (readiness, probes).
 * `0` for the same reason `probeRequestPath` uses it: the value the sequence
 * visits anyway, so a probe does not plant a key no load request revisits.
 */
export function probeBody(body: string): string {
  return expandBody(body, 0);
}

/**
 * Whether the body is JSON, judged with its markers filled in: `{"id":{n}}` is
 * not JSON until `{n}` is a number, and it is a number once the load runs.
 */
function looksLikeJson(body: string): boolean {
  try {
    JSON.parse(probeBody(body));
    return true;
  } catch {
    return false;
  }
}

/**
 * The headers to send for a shape: the configured ones, plus a `Content-Type`
 * when there is a body and none was configured. A header set in the config
 * always wins, whatever its capitalisation.
 *
 * The default is `application/json` when the body parses as JSON, which is what
 * a route handler calling `request.json()` needs, and `text/plain` otherwise.
 * A body without any content type would be sent as-is and most servers would
 * not know how to read it.
 */
export function headersFor(
  shape: RequestShape | undefined,
  headers: Record<string, string> | undefined
): Record<string, string> | undefined {
  if (shape?.body === undefined) {
    return headers;
  }
  if (headers !== undefined && Object.keys(headers).some((name) => name.toLowerCase() === "content-type")) {
    return headers;
  }
  return {
    ...headers,
    "content-type": looksLikeJson(shape.body) ? "application/json" : "text/plain",
  };
}

/** `fetch` options for a one-off request (readiness, probes) with this shape. */
export function fetchInitFor(
  shape: RequestShape | undefined,
  headers: Record<string, string> | undefined
): { method?: string; body?: string; headers?: Record<string, string> } {
  const merged = headersFor(shape, headers);
  return {
    ...(shape !== undefined && { method: shape.method }),
    ...(shape?.body !== undefined && { body: probeBody(shape.body) }),
    ...(merged !== undefined && { headers: merged }),
  };
}
