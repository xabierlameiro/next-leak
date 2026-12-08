import { readFile } from "node:fs/promises";
import path from "node:path";
import * as z from "zod/mini";
import "./zod-messages.js";
import type { Parser } from "./parser.js";

/**
 * `next-leak.config.json` in the target app dir: sample values for dynamic
 * route params. `params` applies globally; `routes` overrides per route
 * template (keys as discovered, e.g. `/[lang]/candidate/[candidateId]`).
 */
/**
 * A sample value may carry `{n}` (a fresh value per request) or `{n%N}` (N
 * distinct values, revisited) — never both. Silently preferring one would make
 * the run measure a cardinality nobody asked for, and cardinality is precisely
 * what these leaks turn on.
 */
const sampleValueSchema = z.string().check(
  z.refine((value) => !(value.includes("{n}") && /\{n%\d+\}/.test(value)), {
    message: 'a sample value cannot carry both "{n}" and "{n%N}" — pick one',
  })
);

/**
 * The methods a route can be measured with. HEAD and OPTIONS are left out on
 * purpose: neither runs the handler's own work, so a curve measured with them
 * describes Next's plumbing and would be reported under the route's name.
 */
const REQUEST_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

export type RequestMethod = (typeof REQUEST_METHODS)[number];

/** How a route is requested when a plain GET is not what it answers. */
export type RouteRequest = {
  method: RequestMethod;
  /** Sent as written, after the load markers in it are resolved. */
  body?: string | undefined;
};

/**
 * `method` is required rather than defaulted: an entry that only carried a
 * body would have to guess between POST, PUT and PATCH, and the wrong guess is
 * a wall of 405s. The body is a sample value like any other, so it takes the
 * same markers and the same rule against mixing them.
 */
const routeRequestSchema = z
  .strictObject({
    method: z.enum(REQUEST_METHODS),
    body: z.optional(sampleValueSchema),
  })
  .check(
    z.refine((request) => request.method !== "GET" || request.body === undefined, {
      message:
        'a GET request carries no body — set "method" to the one the handler reads it from ' +
        '(POST, PUT, PATCH or DELETE), or drop "body"',
      path: ["body"],
    }),
    // The readiness probe sends the body with the marker as `0`, so a body
    // that is only JSON with a number there passes every check before the load
    // and then fails on every request of it, where the marker is a text id.
    z.refine((request) => request.body === undefined || !unquotedUniqueMarker(request.body), {
      message:
        '"{n}" becomes a text id, not a number, so in a JSON body it has to sit inside a string — ' +
        'write "{n}" in quotes, or use "{n%N}" for a number',
      path: ["body"],
    })
  );

const routeConfigSchema: Parser<RouteConfig> = z
  .strictObject({
    params: z.optional(z.record(z.string(), sampleValueSchema)),
    routes: z.optional(z.record(z.string(), z.record(z.string(), sampleValueSchema))),
    /**
     * Headers sent with every request. Real traffic is not header-less:
     * compression (`Accept-Encoding`), sessions and auth change which code
     * paths run, and some leaks only exist on those paths (zlib, per-session
     * caches). Measuring without them measures a different app.
     */
    headers: z.optional(z.record(z.string(), z.string())),
    /** Query string appended per route template, e.g. `"weightKb=2048"`. */
    query: z.optional(z.record(z.string(), z.string())),
    /**
     * Method and body per route template, for routes a plain GET does not
     * reach: a handler that only exports `POST` answers 405 to anything else,
     * and its leak sits behind the body it parses. Keyed like `query`, prefix
     * entries included, because an API's write routes tend to share a prefix.
     *
     * One entry per route holding both, rather than a `method` map next to a
     * `body` map: the two are only valid together (a body with GET is
     * refused), and two maps could disagree about which routes they cover.
     * Named for what it describes, like `headers` and `query`; `routes` was
     * already taken by the sample params.
     */
    requests: z.optional(z.record(z.string(), routeRequestSchema)),
    /**
     * Simulates clients that give up before the response arrives (closed
     * tabs, load-balancer timeouts, bots). Several real leaks only exist on
     * that path — vercel/next.js#89091 traces `ServerResponse` retention to
     * an early disconnect — and a load generator that always waits politely
     * never reaches it.
     *
     * Counted **from the first byte of the response**, not from the request:
     * under load a server's first byte arrives long after any sane fixed
     * window, so a request-relative clock cuts before the stream starts and
     * tests the wrong path entirely.
     */
    abandonAfterMs: z.optional(z.int().check(z.positive())),
    /**
     * Where the abandon deadline starts. `first-byte` is the default and the
     * semantics everything else assumes.
     *
     * `request` starts it when the request is written, which is the only way
     * to reach leaks that need the client already gone before the server
     * produces anything: against a route whose time-to-first-byte exceeds the
     * deadline, a first-byte clock never cuts early. Measured on the
     * vercel/next.js#84648 repro, whose upstream answers in 400 ms while its
     * own load generator cuts at 60 ms — the first-byte clock reached 7% of
     * requests there, none of them on the path the issue describes.
     *
     * Opt-in per route, never a default: armed on connect, the deadline loses
     * the race to the first byte on fast routes, which is how the earlier
     * version of this measured 2 mid-stream cuts out of ~1500 on #94919.
     */
    abandonFrom: z.optional(z.enum(["first-byte", "request"])),
  })
  .check(
    z.refine((config) => config.abandonFrom === undefined || config.abandonAfterMs !== undefined, {
      message: '"abandonFrom" configures nothing without "abandonAfterMs"',
      path: ["abandonFrom"],
    })
  );

export type RouteConfig = {
  params?: Record<string, string> | undefined;
  routes?: Record<string, Record<string, string>> | undefined;
  headers?: Record<string, string> | undefined;
  query?: Record<string, string> | undefined;
  requests?: Record<string, RouteRequest> | undefined;
  abandonAfterMs?: number | undefined;
  abandonFrom?: "first-byte" | "request" | undefined;
};

export class RouteConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RouteConfigError";
  }
}

export const ROUTE_CONFIG_FILE = "next-leak.config.json";

/** Missing file → empty config. Present but invalid → loud failure. */
export async function loadRouteConfig(appDir: string): Promise<RouteConfig> {
  const file = path.join(appDir, ROUTE_CONFIG_FILE);
  let raw: string;
  try {
    raw = await readFile(file, "utf8");
  } catch {
    return {};
  }
  try {
    return routeConfigSchema.parse(JSON.parse(raw));
  } catch (cause) {
    throw new RouteConfigError(
      `${file} is invalid: ${cause instanceof Error ? cause.message : String(cause)}`
    );
  }
}

/**
 * What a per-template key configures for a route: its own entry, or else the
 * longest `prefix/*` entry it falls under (`"*"` covers every route).
 *
 * umami validates a date range on 27 routes under `/api/websites/[websiteId]/`;
 * naming each one in the config is 27 lines that say the same thing.
 */
function entryFor<T>(routeTemplate: string, entries: Record<string, T> | undefined): T | undefined {
  if (entries === undefined) return undefined;
  const own = entries[routeTemplate];
  if (own !== undefined) return own;
  let best: string | undefined;
  for (const pattern of Object.keys(entries)) {
    if (pattern !== "*" && !pattern.endsWith("/*")) continue;
    const prefix = pattern.slice(0, -1);
    if (!routeTemplate.startsWith(prefix)) continue;
    if (best === undefined || pattern.length > best.length) best = pattern;
  }
  return best === undefined ? undefined : entries[best];
}

/**
 * The method and body a route is measured with, or undefined for the plain GET
 * every route gets when the config says nothing about it.
 */
export function requestFor(routeTemplate: string, config: RouteConfig): RouteRequest | undefined {
  return entryFor(routeTemplate, config.requests);
}

/**
 * `fetch` options for a one-off request shaped like the ones the load sends.
 *
 * Every probe goes through here so none of them quietly stays a GET: a probe
 * that asks with another method is answered by another handler, and what it
 * concludes is then about a request the run never makes. Markers in the body
 * are resolved the way `probeRequestPath` resolves them in the path, for the
 * same reason. Empty for a plain GET, so spreading it changes nothing there.
 */
export function probeInit(request: RouteRequest | undefined): { method?: string; body?: string } {
  if (request === undefined) {
    return {};
  }
  return {
    method: request.method,
    ...(request.body !== undefined && { body: probeRequestPath(request.body) }),
  };
}

/** A JSON body whose `{n}` stands where only a number would parse. */
function unquotedUniqueMarker(body: string): boolean {
  if (!body.includes(UNIQUE_MARKER)) {
    return false;
  }
  return isJson(body.split(UNIQUE_MARKER).join("0")) && !isJson(body.split(UNIQUE_MARKER).join("x"));
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * The configured headers, plus a `content-type` when a body is sent and the
 * config names none.
 *
 * A body with no content type is not a neutral request: body parsers and most
 * validation layers turn it away unread, and the senders in a run disagree
 * about it — `fetch` labels a string `text/plain` by itself, autocannon and the
 * raw socket send nothing. So the choice is made once, here. A body that
 * parses as JSON once its markers are resolved is labelled JSON, since that is
 * what a route handler is almost always sent; anything else is labelled plain
 * text, which is what `fetch` would have said. A `content-type` under
 * `headers`, in any letter case, wins.
 */
export function requestHeaders(
  headers: Record<string, string> | undefined,
  request: RouteRequest | undefined
): Record<string, string> | undefined {
  if (request?.body === undefined) {
    return headers;
  }
  if (Object.keys(headers ?? {}).some((name) => name.toLowerCase() === "content-type")) {
    return headers;
  }
  const contentType = isJson(probeRequestPath(request.body))
    ? "application/json"
    : "text/plain;charset=UTF-8";
  return { ...headers, "content-type": contentType };
}

const SEGMENT_PATTERN = /^\[(\[)?(\.\.\.)?([^\]]+?)\]?\]$/;

export type DynamicSegment = {
  name: string;
  /** `[...slug]` — the value may span several path segments. */
  catchAll: boolean;
  /** `[[...slug]]` — the segment can be omitted entirely. */
  optional: boolean;
};

/**
 * The dynamic segments of a route template, in order.
 *
 * Exported so guidance and resolution read the same grammar: a skeleton that
 * named parameters the resolver does not recognise would be worse than none.
 */
export function dynamicSegmentsOf(routeTemplate: string): DynamicSegment[] {
  const segments: DynamicSegment[] = [];
  for (const segment of routeTemplate.split("/")) {
    const match = SEGMENT_PATTERN.exec(segment);
    if (match === null) {
      continue;
    }
    segments.push({
      name: match[3] ?? "",
      catchAll: match[2] !== undefined,
      optional: match[1] !== undefined,
    });
  }
  return segments;
}

/**
 * Sample values may contain `{n}`, which the load phase replaces with a
 * per-request counter. Leaks keyed by URL (route caches, LRUs, bot traffic
 * with unique tails) are invisible when every request hits the same path.
 */
export const UNIQUE_MARKER = "{n}";

/**
 * `{n%200}` — cycle through exactly 200 distinct values, revisiting them.
 *
 * `{n}` gives every request its own URL, which is the shape of bot traffic and
 * of a cache that never repeats a key. It is not the shape the reported leaks
 * have: vercel/next.js#96533 revalidates a fixed set of 200 posts over and over,
 * and #92287 turns on how many distinct keys a cache holds at once. A bound is
 * the difference between filling a cache and growing one without limit.
 */
const BOUNDED_MARKER = /\{n%(\d+)\}/;

/** The bound in a sample value, or null when it carries none. */
export function boundedMarkerOf(value: string): { marker: string; bound: number } | null {
  const match = BOUNDED_MARKER.exec(value);
  const bound = Number(match?.[1]);
  if (match === null || !Number.isInteger(bound) || bound <= 0) {
    return null;
  }
  return { marker: match[0], bound };
}

/** Every `{n%N}` in a value, each resolved against its own bound. */
const BOUNDED_MARKERS = /\{n%(\d+)\}/g;

/**
 * The body of request number `counter`, when the body cycles through a bounded
 * set of values.
 *
 * One function for both load generators, which each write their own requests:
 * a payload that varied in one and not in the other would make the two modes
 * measure different key sets under the same config.
 */
export function boundedBody(body: string, counter: number): string {
  return body.replace(BOUNDED_MARKERS, (marker, bound: string) =>
    Number(bound) > 0 ? String(counter % Number(bound)) : marker
  );
}

const ENCODED_MARKER = encodeURIComponent(UNIQUE_MARKER);

/**
 * Catch-all values may span segments, so `/` survives; everything else is
 * escaped — except the load markers, which must reach the load phase intact.
 * `encodeURIComponent("{n%5}")` is `%7Bn%255%7D`, so the bounded marker needs
 * restoring too, or the app receives a literal path with a percent-escape in it
 * and every request lands on the same URL.
 */
const encodeSegment = (value: string): string =>
  restoreMarkers(encodeURIComponent(value).split(ENCODED_MARKER).join(UNIQUE_MARKER));

const ENCODED_BOUNDED = /%7Bn%25(\d+)%7D/gi;
const restoreMarkers = (value: string): string =>
  value.replace(ENCODED_BOUNDED, (_match, bound: string) => `{n%${bound}}`);
const encodeCatchAll = (value: string): string => value.split("/").map(encodeSegment).join("/");

/**
 * Whether a request path mixes both load markers across its segments.
 *
 * A single sample value carrying both is rejected when the config loads, but
 * two params of the same route can each carry a different one, and the mix has
 * no coherent meaning: the load phase resolves the bounded marker per request
 * and leaves `{n}` in the path as a literal, so every request asks for a URL
 * with `%7Bn%7D` in it. The route is refused rather than measured that way.
 */
export function mixesMarkers(requestPath: string): boolean {
  return requestPath.includes(UNIQUE_MARKER) && boundedMarkerOf(requestPath) !== null;
}

/**
 * A concrete path to ask for on behalf of a request path that still carries
 * load markers.
 *
 * The readiness probe has to ask for what the load will ask for, but expanding
 * the markers belongs to the load phase. Sent as they are, the probe requests a
 * literal `/posts/post-%7Bn%7D` — a key no request of the run will ever revisit,
 * planted in the route's cache before the baseline snapshot is taken.
 *
 * `0` is the value the build is most likely to have prerendered already, and it
 * is one the bounded sequence visits anyway.
 */
export function probeRequestPath(requestPath: string): string {
  const bounded = boundedMarkerOf(requestPath);
  const withBound = bounded === null ? requestPath : requestPath.split(bounded.marker).join("0");
  return withBound.split(UNIQUE_MARKER).join("0");
}

/**
 * Substitutes sample values into a dynamic route template and returns a
 * URL-safe request path (or null when a param has no configured value;
 * optional catch-alls without a value are dropped instead).
 *
 * Percent-encoding is not cosmetic: an unencoded `#` silently truncated the
 * path (a different route got measured) and unencoded non-ASCII produced
 * requests that never completed — both verified against a real server.
 */
export function resolveRoutePath(routeTemplate: string, config: RouteConfig): string | null {
  const resolved: string[] = [];
  for (const segment of routeTemplate.split("/")) {
    const match = SEGMENT_PATTERN.exec(segment);
    if (match === null) {
      // Literal segments come from the build manifest and can be non-ASCII
      // themselves (e.g. /configuración).
      resolved.push(encodeSegment(segment));
      continue;
    }
    const optional = match[1] !== undefined;
    const catchAll = match[2] !== undefined;
    const name = match[3] ?? "";
    const value = config.routes?.[routeTemplate]?.[name] ?? config.params?.[name];
    if (value !== undefined) {
      resolved.push(catchAll ? encodeCatchAll(value) : encodeSegment(value));
    } else if (!optional) {
      return null;
    }
  }
  const joined = resolved.join("/");
  const path = joined === "" ? "/" : joined;
  const query = entryFor(routeTemplate, config.query);
  return query === undefined || query === "" ? path : `${path}?${query}`;
}
