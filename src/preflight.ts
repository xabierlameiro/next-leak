import {
  describeProbe,
  isNotServing,
  lastLogged,
  probeRoute,
  redirectPath,
  redirectsToItself,
  redirectTargetStatus,
  saying,
  type Probe,
} from "./load.js";
import { launchInstrumented, type LaunchedApp, type LaunchOptions } from "./launcher.js";
import { probeRequestPath, ROUTE_CONFIG_FILE, requestHeaders, type RouteRequest } from "./route-config.js";
import type { PrerenderManifest, RoutesManifest } from "./manifests.js";
import {
  donorPaths,
  donorSources,
  linksIn,
  locsIn,
  MAX_CANDIDATES,
  pathsMatching,
  redirectTarget,
  type FoundPath,
} from "./sample-paths.js";

/** Requests in flight at once: enough to be quick, few enough not to load the app. */
const PREFLIGHT_CONCURRENCY = 4;
const EXAMPLES_PER_GROUP = 3;

/** One planned route, as the load would ask for it. */
export type PreflightRoute = {
  route: string;
  requestPath: string;
  headers: Record<string, string> | undefined;
  request: RouteRequest | undefined;
  /**
   * The other paths the route is measured on when it has no sample params
   * (its prerendered paths, the first being `requestPath`). Measured 2026-12-09
   * on turborepo docs: `/[lang]` lists /cn (200) and /en (307, default locale),
   * and is measured because /cn answers, so one path alone cannot settle it.
   */
  paths?: string[];
};

/** What one request got back; `probe` is null when it errored or timed out. */
export type PreflightAnswer = {
  route: string;
  requestPath: string;
  /** What was asked, for the redirect advice and the 405 and 400 wording. */
  url: string;
  request: RouteRequest | undefined;
  probe: Probe | null;
  /** What the server had logged when the answer came in: the captured stderr window. */
  logged: string;
};

/** A route the preflight settled without a measurement pass. */
export type PreflightVerdict = {
  route: string;
  status: "skipped" | "failed";
  reason: string;
  /** What distinguishes this cause from another: status, location or body, log line. */
  cause: string;
  status3xxLocation: string | null;
  /** Where a redirect leads (path only, no query) and what that path answered, when it was asked too. */
  redirect: { status: number; path: string; answered: number | undefined } | null;
};

/** A request path or link without its query and fragment. */
const pathOnly = (value: string): string => value.split(/[?#]/, 1)[0] ?? "";

const is2xx = (probe: Probe): boolean => probe.status >= 200 && probe.status < 300;

/**
 * Whether the route is an optional catch-all asked at its bare prefix: no
 * sample params and no prerendered path, so the request carries no segment for
 * the catch-all to match.
 */
function isBareOptionalCatchAll(route: string, requestPath: string, basePath: string): boolean {
  if (!/\/\[\[\.\.\.[^\]]+\]\]$/.test(route)) {
    return false;
  }
  const segmentsOf = (path: string): string[] => path.split("/").filter((segment) => segment !== "");
  const prefix = segmentsOf(basePath + route).slice(0, -1);
  const asked = segmentsOf(pathOnly(requestPath));
  // A param of the prefix (`/[lang]/docs/[[...slug]]`) took whatever value was asked.
  return asked.length === prefix.length && prefix.every((segment, index) => segment.startsWith("[") || segment === asked[index]);
}

/** The status each path answered, with and without the query a redirect adds; a 2xx on either spelling is the one that counts. */
function statusesByPath(answers: readonly PreflightAnswer[]): Map<string, number> {
  const statuses = new Map<string, number>();
  for (const { probe, requestPath } of answers) {
    if (probe === null) {
      continue;
    }
    for (const key of new Set([requestPath, pathOnly(requestPath)])) {
      if (!is2xx({ ...probe, status: statuses.get(key) ?? 0 })) {
        statuses.set(key, probe.status);
      }
    }
  }
  return statuses;
}

/**
 * Where a redirect away from the route leads, or null when it does not.
 *
 * ai-chatbot: twelve routes redirect to `/api/auth/guest?redirectUrl=<route>`.
 * The query is the route itself, so the cause is the status and the path.
 */
function leadsTo(
  probe: Probe,
  location: string | null,
  url: string,
  context: Parameters<typeof redirectTargetStatus>[1]
): PreflightVerdict["redirect"] {
  if (location === null || redirectsToItself(location, url)) {
    return null;
  }
  const path = redirectPath(location, url);
  return path === null ? null : { status: probe.status, path, answered: redirectTargetStatus(location, context) };
}

function judgeAnswer(answer: PreflightAnswer, statuses: ReadonlyMap<string, number>, basePath: string): PreflightVerdict | null {
  const { probe } = answer;
  if (probe === null || is2xx(probe)) {
    return null;
  }
  // Measured 2026-12-09 on turborepo docs: `[[...slug]]` answers 404 with no
  // slug, by design, and the run reported it as a failure of the route.
  if (probe.status === 404 && isBareOptionalCatchAll(answer.route, answer.requestPath, basePath)) {
    return {
      route: answer.route,
      status: "skipped",
      reason:
        `the route answers 404 to ${answer.requestPath} with no path after its prefix: ` +
        `it needs a path to serve — give it sample params under "routes" in ${ROUTE_CONFIG_FILE}`,
      cause: `404|bare-optional-catch-all`,
      status3xxLocation: null,
      redirect: null,
    };
  }
  const context = {
    url: answer.url,
    request: answer.request,
    serverLog: () => answer.logged,
    statusOf: (path: string) => statuses.get(path),
  };
  const described = describeProbe(probe, context);
  if (described === null) {
    return null;
  }
  const location = probe.status >= 300 && probe.status < 400 ? probe.location : null;
  const redirect = leadsTo(probe, location, answer.url, context);
  let cause = `${probe.status}|${saying(probe.body)}|${lastLogged(() => answer.logged)}`;
  if (redirect !== null) {
    cause = `${probe.status}|${redirect.path}|${redirect.answered ?? ""}`;
  } else if (location !== null) {
    cause = `${probe.status}|${location}|${described.message.replace(/"[^"]*"/g, "")}`;
  }
  return {
    route: answer.route,
    status: described.notAFault ? "skipped" : "failed",
    reason: described.message,
    cause,
    status3xxLocation: location,
    redirect,
  };
}

/**
 * The verdict for every answer that is conclusive and not a 2xx, with the
 * wording and the skipped-or-failed decision a measurement pass would give the
 * same answer. Routes that answered 2xx, errored or timed out are absent: they
 * are measured as before.
 */
export function judgeAnswers(answers: readonly PreflightAnswer[], basePath = ""): PreflightVerdict[] {
  const statuses = statusesByPath(answers);
  return answers.map((answer) => judgeAnswer(answer, statuses, basePath)).filter((verdict) => verdict !== null);
}

export type CauseGroup = {
  count: number;
  examples: string[];
  reason: string;
  location: string | null;
  /** Set when the group is routes leading to one path (the query is left out of `reason`). */
  redirect?: { status: number; path: string; answered: number | undefined };
};

/** The cause of a group of redirects to one path, said once with the path and no query. */
function redirectReason(redirect: { status: number; path: string; answered: number | undefined }, count: number): string {
  if (redirect.answered !== undefined && isNotServing(redirect.answered)) {
    return (
      `${count === 1 ? "the route redirects" : "every one of them redirects"} (${redirect.status}) to "${redirect.path}", ` +
      `which answers ${redirect.answered} itself — there is nothing there to measure instead`
    );
  }
  return `the route redirects (${redirect.status}) to "${redirect.path}" — measure that route instead`;
}

/** Verdicts grouped by cause, most common first. */
export function groupByCause(verdicts: readonly PreflightVerdict[]): CauseGroup[] {
  const groups = new Map<string, CauseGroup>();
  for (const verdict of verdicts) {
    const group = groups.get(verdict.cause);
    if (group === undefined) {
      groups.set(verdict.cause, {
        count: 1,
        examples: [verdict.route],
        reason: verdict.reason,
        location: verdict.status3xxLocation,
        ...(verdict.redirect !== null && { redirect: verdict.redirect }),
      });
    } else {
      group.count += 1;
      if (group.examples.length < EXAMPLES_PER_GROUP) {
        group.examples.push(verdict.route);
      }
    }
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

/** One line per distinct cause: how many routes, three of them, and what the answer says. */
export function describeGroups(groups: readonly CauseGroup[], total: number): string[] {
  const lines = groups.map((group) => {
    const who =
      group.count === 1
        ? group.examples.join("")
        : group.count === total && groups.length === 1
          ? `every one of the ${total} routes`
          : `${group.count} of ${total} routes (${group.examples.join(", ")}${group.count > group.examples.length ? ", …" : ""})`;
    return `${who}: ${group.redirect === undefined ? group.reason : redirectReason(group.redirect, group.count)}`;
  });
  const only = groups.length === 1 ? groups[0] : undefined;
  if (only !== undefined && only.location !== null && only.count === total) {
    // ai-chatbot sends every route to /api/auth/guest: the way out is the
    // header the redirect is waiting for, not a route to measure.
    lines.push(
      `if the redirect depends on the request, send what it wants — in ${ROUTE_CONFIG_FILE}:\n` +
        `  { "headers": { "<name>": "<value>" } }`
    );
  }
  return lines;
}

/**
 * Whether the run stops here: nothing answered 2xx, and every planned route was
 * turned into a verdict, so there is nothing left to measure.
 */
export function noRouteServes(answers: readonly PreflightAnswer[], verdicts: readonly PreflightVerdict[]): boolean {
  return (
    answers.length > 0 &&
    verdicts.length === answers.length &&
    !answers.some((answer) => answer.probe !== null && is2xx(answer.probe))
  );
}

/**
 * Reports whose run the preflight stopped because no route answers 2xx. Kept
 * out of the report itself so run.json keeps its shape; the console report
 * reads it to stay short.
 */
export const stoppedByPreflight = new WeakSet<object>();

/** `· preflight: N of M routes answer 2xx` */
export function summarize(answers: readonly PreflightAnswer[]): string {
  const ok = answers.filter((answer) => answer.probe !== null && is2xx(answer.probe)).length;
  return `preflight: ${ok} of ${answers.length} routes answer 2xx`;
}

/** A dynamic route with no params named anywhere, to find a real path for. */
export type DiscoverRoute = {
  route: string;
  headers: Record<string, string> | undefined;
  request: RouteRequest | undefined;
};

/**
 * Bounds of the second round (finding paths), all on top of one request per
 * planned route: at most 50 requests per template (the candidate cap), 4 at a
 * time like the first round, at most 600 in all, one `sitemap.xml` request,
 * and the HTML of at most 20 answering pages kept, 512 KB of each.
 */
export const DISCOVERY_REQUESTS_PER_TEMPLATE = MAX_CANDIDATES;
export const DISCOVERY_REQUESTS_TOTAL = 600;
const DISCOVERY_PATHS_KEPT = 10;
const DISCOVERY_PAGES = 20;
const DISCOVERY_PAGE_BYTES = 512 * 1024;

export type DiscoveryInput = {
  routes: DiscoverRoute[];
  routesManifest: RoutesManifest | undefined;
  prerenderManifest: PrerenderManifest | undefined;
  /** Headers every request carries (the run's, no per-route body). */
  headers: Record<string, string> | undefined;
  /** A path as this build serves it (base path, trailing slash). */
  serve: (path: string) => string;
};

type Candidate = { path: string; note: string };

/** The path of a link or Location when it stays on this server, else null. */
function localPath(reference: string, port: number): string | null {
  if (/^https?:\/\//i.test(reference.trim())) {
    try {
      const url = new URL(reference.trim());
      if (url.host !== `127.0.0.1:${port}` && url.host !== `localhost:${port}`) {
        return null;
      }
    } catch {
      return null;
    }
  }
  return redirectTarget(reference);
}

/**
 * Second round of the preflight: for each dynamic route no config or prerender
 * entry names, find a real path and VALIDATE it with one request (2xx only).
 *
 * Sources in order, stopping at the first that yields a 2xx: paths other
 * templates were prerendered with that match this template's regex, a value of
 * a same-named segment from another template, the Location of a redirect and
 * the same-origin links of pages that answered, then `sitemap.xml`. Nothing is
 * invented: a template none of them matches stays skipped (supabase www
 * `/blog/categories/[category]` has no static params and reads cookies).
 * Measured 2026-12-09: turborepo `/cn/llms.txt` answers 200 and `/en/llms.txt`
 * 307; nodejs.org `/en` is the Location of `/` and `/en/about` is linked.
 */
export async function discoverPaths(
  input: DiscoveryInput,
  answers: readonly PreflightAnswer[],
  port: number,
  ask: (path: string, headers: Record<string, string> | undefined, request: RouteRequest | undefined) => Promise<Probe | null>
): Promise<Map<string, FoundPath>> {
  const found = new Map<string, FoundPath>();
  const pages: { path: string; html: string }[] = [];
  const redirects: { from: string; location: string }[] = [];
  const keepPage = (path: string, probe: Probe): void => {
    if (pages.length < DISCOVERY_PAGES && /<a\b/i.test(probe.body)) {
      pages.push({ path: pathOnly(path), html: probe.body.slice(0, DISCOVERY_PAGE_BYTES) });
    }
  };
  for (const answer of answers) {
    if (answer.probe === null) {
      continue;
    }
    if (is2xx(answer.probe)) {
      keepPage(answer.requestPath, answer.probe);
    } else if (answer.probe.location !== null) {
      redirects.push({ from: pathOnly(answer.requestPath), location: answer.probe.location });
    }
  }

  const { routesManifest, prerenderManifest } = input;
  const served = new Map<string, string>();
  for (const [path, entry] of Object.entries(prerenderManifest?.routes ?? {})) {
    served.set(input.serve(path), entry.srcRoute ?? "");
  }
  let sitemap: Promise<string[]> | undefined;
  const sitemapLocs = (): Promise<string[]> =>
    (sitemap ??= ask(input.serve("/sitemap.xml"), input.headers, undefined).then((probe) =>
      probe !== null && is2xx(probe) ? locsIn(probe.body) : []
    ));

  // The manifest's regexes name routes without the base path, and every path the
  // running app shows (a link, a redirect, a sitemap entry) carries it.
  const basePath = routesManifest?.basePath ?? "";
  const matching = (template: string, shown: readonly string[]): string[] => {
    const shownAs = new Map<string, string>();
    for (const reference of shown) {
      const path = redirectTarget(reference);
      if (path === null || !(path === basePath || path.startsWith(`${basePath}/`))) {
        continue;
      }
      const local = path.slice(basePath.length);
      shownAs.set(local === "" ? "/" : local, path);
    }
    return pathsMatching(template, routesManifest, [...shownAs.keys()]).map((local) => shownAs.get(local) ?? local);
  };

  const stages: Array<(template: string) => Promise<Candidate[]>> = [
    // 3a: a path another template was prerendered with that this template serves.
    async (template) =>
      matching(template, [...served.keys()]).map((path) => ({
        path,
        note: `prerendered for ${served.get(path) ?? "another route"}`,
      })),
    // 3b: the value of a same-named segment from another template (never a catch-all).
    async (template) =>
      donorPaths(template, routesManifest, prerenderManifest).map((path) => {
        const from = donorSources(template, path, prerenderManifest)
          .map((source) => `param "${source.name}" from ${source.from}`)
          .join(", ");
        return { path: input.serve(path), note: from === "" ? "from another route's paths" : from };
      }),
    // 4: where a probed route redirected to, and links in pages that answered.
    async (template) => [
      ...redirects.flatMap(({ from, location }) =>
        matching(template, [localPath(location, port) ?? ""]).map((path) => ({
          path,
          note: `redirect from ${from}`,
        }))
      ),
      ...pages.flatMap((page) =>
        matching(template, linksIn(page.html).flatMap((link) => localPath(link, port) ?? [])).map(
          (path) => ({ path, note: `linked from ${page.path}` })
        )
      ),
    ],
    // 5: the sitemap the app serves itself; compared by path, the host is ignored.
    async (template) =>
      matching(template, await sitemapLocs()).map((path) => ({ path, note: "from sitemap.xml" })),
  ];

  // Shallower templates first: `/[locale]` can show `/en/about` for `/[locale]/[...path]`.
  const order = [...input.routes].sort(
    (a, b) => a.route.split("/").length - b.route.split("/").length || a.route.localeCompare(b.route)
  );
  let requests = 0;
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < order.length) {
      const target = order[next];
      next += 1;
      if (target === undefined) {
        continue;
      }
      const headers = requestHeaders(input.headers, target.request);
      const tried = new Set<string>();
      let left = DISCOVERY_REQUESTS_PER_TEMPLATE;
      for (const stage of stages) {
        const kept: string[] = [];
        let note = "";
        for (const candidate of await stage(target.route)) {
          if (tried.has(candidate.path) || left <= 0 || requests >= DISCOVERY_REQUESTS_TOTAL || kept.length >= DISCOVERY_PATHS_KEPT) {
            continue;
          }
          tried.add(candidate.path);
          left -= 1;
          requests += 1;
          const probe = await ask(probeRequestPath(candidate.path), headers, target.request);
          if (probe !== null && is2xx(probe)) {
            kept.push(candidate.path);
            note = note === "" ? candidate.note : note;
            keepPage(candidate.path, probe);
          }
        }
        if (kept.length > 0) {
          found.set(target.route, { paths: kept, note });
          break;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PREFLIGHT_CONCURRENCY, order.length) }, worker));
  return found;
}

export type PreflightInput = {
  /** Dynamic routes with nothing naming a path: asked for one in a second round. */
  discover?: DiscoveryInput;
  /** Filled by the preflight with what the second round found, by route. */
  found?: Map<string, FoundPath>;
  routes: PreflightRoute[];
  launch: Omit<LaunchOptions, "appPort" | "readyPath">;
  appPort: number;
};

/**
 * Starts the server once, asks every planned route once the way the load will,
 * and stops it. Measured 2026-12-09: lobe-chat answered 500 on all 34 routes
 * after 325 s of passes, and ai-chatbot redirected 19 routes to a guest login
 * that answers 500 after 357 s. One server and one request each is 3 s of that.
 * Null when the server did not start: each pass then reports it as before.
 */
export async function runPreflight(
  input: PreflightInput,
  launch: (options: LaunchOptions) => Promise<LaunchedApp> = launchInstrumented
): Promise<PreflightAnswer[] | null> {
  const first = input.routes[0];
  if (first === undefined && (input.discover?.routes.length ?? 0) === 0) {
    return [];
  }
  let app: LaunchedApp;
  try {
    app = await launch({ ...input.launch, appPort: input.appPort, readyPath: first === undefined ? "/" : probeRequestPath(first.requestPath) });
  } catch {
    return null;
  }
  try {
    const answers: PreflightAnswer[] = new Array<PreflightAnswer>(input.routes.length);
    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < input.routes.length) {
        const index = next;
        next += 1;
        const planned = input.routes[index];
        if (planned === undefined) {
          continue;
        }
        const candidates = (planned.paths !== undefined && planned.paths.length > 1
          ? planned.paths
          : [planned.requestPath]
        ).map(probeRequestPath);
        const headers = requestHeaders(planned.headers, planned.request);
        let chosen: { requestPath: string; probe: Probe | null } | undefined;
        // The route is conclusive only when no path answers 2xx: the first
        // 2xx leaves it to be measured, so stop asking there.
        for (const candidate of candidates) {
          const probe = await probeRoute(`http://127.0.0.1:${input.appPort}${candidate}`, headers, planned.request);
          chosen ??= { requestPath: candidate, probe };
          if (probe !== null && is2xx(probe)) {
            chosen = { requestPath: candidate, probe };
            break;
          }
        }
        if (chosen === undefined) {
          continue;
        }
        answers[index] = {
          route: planned.route,
          requestPath: chosen.requestPath,
          url: `http://127.0.0.1:${input.appPort}${chosen.requestPath}`,
          request: planned.request,
          probe: chosen.probe,
          logged: app.stderr?.() ?? "",
        };
      }
    };
    await Promise.all(Array.from({ length: Math.min(PREFLIGHT_CONCURRENCY, input.routes.length) }, worker));
    // Only when the app serves something: on an app answering 500 everywhere
    // (lobe-chat without its env var) a second round would ask for nothing.
    // A redirect to a path of the app counts: with every page under
    // `/[locale]`, `/` answers 307 to `/en` and nothing planned answers 2xx.
    const serves =
      answers.length === 0 ||
      answers.some(
        ({ probe }) =>
          probe !== null &&
          (is2xx(probe) || (probe.location !== null && localPath(probe.location, input.appPort) !== null))
      );
    if (input.discover !== undefined && input.found !== undefined && serves) {
      const found = await discoverPaths(input.discover, answers, input.appPort, (path, headers, request) =>
        probeRoute(`http://127.0.0.1:${input.appPort}${path}`, headers, request)
      );
      for (const [route, paths] of found) {
        input.found.set(route, paths);
      }
    }
    return answers;
  } finally {
    await app.close().catch(() => {});
  }
}
