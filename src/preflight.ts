import { describeProbe, lastLogged, probeRoute, saying, type Probe } from "./load.js";
import { launchInstrumented, type LaunchedApp, type LaunchOptions } from "./launcher.js";
import { probeRequestPath, ROUTE_CONFIG_FILE, requestHeaders, type RouteRequest } from "./route-config.js";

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
};

const is2xx = (probe: Probe): boolean => probe.status >= 200 && probe.status < 300;

/**
 * The verdict for every answer that is conclusive and not a 2xx, with the
 * wording and the skipped-or-failed decision a measurement pass would give the
 * same answer. Routes that answered 2xx, errored or timed out are absent: they
 * are measured as before.
 */
export function judgeAnswers(answers: readonly PreflightAnswer[]): PreflightVerdict[] {
  const statusByPath = new Map<string, number>();
  for (const answer of answers) {
    if (answer.probe !== null) {
      statusByPath.set(answer.requestPath, answer.probe.status);
    }
  }
  const verdicts: PreflightVerdict[] = [];
  for (const answer of answers) {
    const { probe } = answer;
    if (probe === null || is2xx(probe)) {
      continue;
    }
    const described = describeProbe(probe, {
      url: answer.url,
      request: answer.request,
      serverLog: () => answer.logged,
      statusOf: (path) => statusByPath.get(path),
    });
    if (described === null) {
      continue;
    }
    const redirect = probe.status >= 300 && probe.status < 400 && probe.location !== null;
    verdicts.push({
      route: answer.route,
      status: described.notAFault ? "skipped" : "failed",
      reason: described.message,
      // The redirect advice differs per route (itself, a target that errors,
      // a target to measure), so it is part of what makes two causes the same.
      cause: redirect
        ? `${probe.status}|${probe.location}|${described.message.replace(/"[^"]*"/g, "")}`
        : `${probe.status}|${saying(probe.body)}|${lastLogged(() => answer.logged)}`,
      status3xxLocation: redirect ? probe.location : null,
    });
  }
  return verdicts;
}

export type CauseGroup = { count: number; examples: string[]; reason: string; location: string | null };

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
      group.count === total && groups.length === 1
        ? `every one of the ${total} routes`
        : `${group.count} of ${total} routes (${group.examples.join(", ")}${group.count > group.examples.length ? ", …" : ""})`;
    return `${who}: ${group.reason}`;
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

/** `· preflight: N of M routes answer 2xx` */
export function summarize(answers: readonly PreflightAnswer[]): string {
  const ok = answers.filter((answer) => answer.probe !== null && is2xx(answer.probe)).length;
  return `preflight: ${ok} of ${answers.length} routes answer 2xx`;
}

export type PreflightInput = {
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
  if (first === undefined) {
    return [];
  }
  let app: LaunchedApp;
  try {
    app = await launch({ ...input.launch, appPort: input.appPort, readyPath: probeRequestPath(first.requestPath) });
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
    return answers;
  } finally {
    await app.close().catch(() => {});
  }
}
