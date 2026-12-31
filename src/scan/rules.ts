import * as z from "zod/mini";
import "../zod-messages.js";
import type { Parser } from "../parser.js";

const nonEmpty = z.string().check(z.minLength(1));

export type MeasuredCase = {
  /** The app, issue or fixture the pattern was measured in. */
  where: string;
  /** What was measured: routes and figures, as text. */
  figures: string;
  /** What the same measurement read once the pattern was fixed. */
  afterFix: string;
  /** True when the case is a reproduction written for next-leak, not an app someone else runs. */
  synthetic: boolean;
};

export type ScanRule = {
  id: string;
  title: string;
  pattern: string;
  reason: string;
  measuredCase: MeasuredCase | null;
  falsePositives: string[];
  fix: string;
  status: "active" | "candidate";
};

const measuredCaseSchema = z.strictObject({
  where: nonEmpty,
  figures: nonEmpty,
  afterFix: nonEmpty,
  synthetic: z.boolean(),
});

const ruleSchema: Parser<ScanRule> = z
  .strictObject({
    id: z.string().check(z.regex(/^[a-z][a-z0-9-]*$/)),
    title: nonEmpty,
    pattern: nonEmpty,
    reason: nonEmpty,
    measuredCase: z.nullable(measuredCaseSchema),
    falsePositives: z.array(nonEmpty).check(z.minLength(1)),
    fix: nonEmpty,
    status: z.enum(["active", "candidate"]),
  })
  .check(
    z.refine((rule) => rule.status !== "active" || (rule.measuredCase !== null && !rule.measuredCase.synthetic), {
      message: "an active rule needs a measured case that is not synthetic",
    })
  ) as unknown as Parser<ScanRule>;

/** Validates a catalog at load: a malformed entry, or an active rule without a real measurement, throws. */
export function validateRules(raw: unknown): ScanRule[] {
  if (!Array.isArray(raw)) throw new Error("scan rule catalog must be an array");
  const rules = raw.map((entry, index) => {
    const parsed = ruleSchema.safeParse(entry);
    if (!parsed.success) {
      const id = (entry as { id?: unknown } | null)?.id;
      const name = typeof id === "string" ? id : `#${index}`;
      throw new Error(`scan rule ${name} is invalid: ${parsed.error.message}`);
    }
    return parsed.data;
  });
  const seen = new Set<string>();
  for (const rule of rules) {
    if (seen.has(rule.id)) throw new Error(`scan rule id ${rule.id} appears twice`);
    seen.add(rule.id);
  }
  return rules;
}

const COLLECTION_CASE: MeasuredCase = {
  where:
    "openstatusHQ/data-table-filters at b3a6201, apps/web/src/app/api/builder/cache.ts, in a minimal app (see docs/real-apps.md)",
  figures: "/api/builder leak at +23.01 MB per 1000 requests of 100 rows, attributed to cache.ts",
  afterFix: "stable at +0.22 MB per 1000 requests with the fix merged upstream (at most 100 datasets)",
  synthetic: false,
};

const DOMPURIFY_CASE: MeasuredCase = {
  where: "mitodl/mit-learn#4425 (production servers out of heap about once a week), and a Next 16.5.3 app that sanitizes one paragraph per request",
  figures: "mit-learn measured 2,020 bytes per call on jsdom 28.1; the app reads +6.90 MB per 1000 requests with isomorphic-dompurify 2.36.0, attributed to jsdom",
  afterFix: "mit-learn measured 14 bytes per call on jsdom 31.0; the app reads +0.44 MB with isomorphic-dompurify 4.11.0, against +0.33 for a page that does not sanitize",
  synthetic: false,
};

const SENTRY_CASE: MeasuredCase = {
  where: "getsentry/sentry-javascript#27233 (a Next.js server), and a Next 16.5.3 app with @sentry/nextjs 10.67.0 and its limit of 50 exceptions per second lifted",
  figures: "the issue reports resident memory from 178 MB to 3.3 GB in 33 days with a flat heap; the app went from 132 to 190 MB over 5000 caught exceptions",
  afterFix: "77 to 81 MB in the same app with the option off",
  synthetic: false,
};

const CATALOG: ScanRule[] = [
  {
    id: "perf-entries-uncleared",
    title: "performance.mark or performance.measure called in a function and never cleared",
    pattern:
      "a call to performance.mark or performance.measure (the global performance, or the one imported from perf_hooks or node:perf_hooks) inside a function body, when neither that function nor anything else in the same module calls performance.clearMarks or performance.clearMeasures. Calls at module top level, and inside React effects, which do not run on the server, do not match.",
    reason:
      "Node keeps mark and measure entries in the process-wide performance timeline until they are cleared, so a function that adds one per request makes the timeline grow with traffic.",
    measuredCase: {
      where: "cal.com at ae027bb (see the cal.com section of docs/real-apps.md)",
      figures:
        "/api/version leak at +0.46 MB per 1000 requests; /settings/my-account/conferencing +2.00 and /settings/my-account/calendars +1.46",
      afterFix: "/api/version +0.00 in 3 of 3 runs after clearing the entries",
      synthetic: false,
    },
    falsePositives: [
      "the entries are cleared in another module, which this scan does not see",
      "the code path is disabled in production",
    ],
    fix: "Call performance.clearMarks(name) and performance.clearMeasures(name) after reading the measure, or time with performance.now().",
    status: "active",
  },
  {
    id: "axios-signal-in-proxy",
    title: "axios call with a signal option in the proxy or middleware file",
    pattern:
      "in the proxy or middleware file only, a call on axios (the default import of 'axios', or an instance from axios.create, also when a local module makes it and exports it) whose config object literal has a signal property. The same call in a route handler does not match. The rule is skipped when next.config sets experimental.turbopackScopeHoisting to false.",
    reason:
      "undici keeps an abort listener and a finalization-registry entry for each signal; with Turbopack scope hoisting inlining axios's signal composition, they hold each other.",
    measuredCase: {
      where: "vercel/next.js#84884",
      figures: "+17.07 MB per 1000 requests on Next 16.3.5 with Node 22.23",
      afterFix: "+0.97 MB per 1000 requests, flat, with experimental.turbopackScopeHoisting: false",
      synthetic: false,
    },
    falsePositives: [
      "the app already sets experimental.turbopackScopeHoisting to false in a config this scan could not read",
      "the app does not build with Turbopack",
    ],
    fix: "The measured workaround is experimental.turbopackScopeHoisting: false in next.config. Any change to the code (a different client, no signal) is NOT measured.",
    status: "active",
  },
  {
    id: "dompurify-shared-jsdom",
    title: "DOMPurify on one jsdom 27 or 28 window for the whole process",
    pattern:
      "an import of isomorphic-dompurify, or of dompurify and jsdom in a module that calls new JSDOM at top level, when the installed jsdom is 27.x or 28.x. The version is read from the package.json in node_modules. A window made per call does not match.",
    reason:
      "With jsdom 27 and 28 each sanitize call leaves objects behind in the window it runs on, and a window made once is never released. jsdom 24 to 26 and 29 to 31 do not do it.",
    measuredCase: DOMPURIFY_CASE,
    falsePositives: [
      "sanitize is only called in the browser (an event handler or an effect)",
      "sanitize runs a fixed number of times, not once per request",
      "the app replaces the window from time to time, with clearWindow of isomorphic-dompurify",
    ],
    fix: "Update to jsdom 29 or later: isomorphic-dompurify 3.4.0 is the first version that asks for it.",
    status: "active",
  },
  {
    id: "sentry-local-variables",
    title: "Sentry includeLocalVariables on in the server",
    pattern:
      "an init call with includeLocalVariables: true written in its options, in a module that imports @sentry/nextjs, @sentry/node or @sentry/node-core. instrumentation and sentry.server.config are read for this rule; sentry.edge.config and sentry.client.config are not. A value that is not the literal true does not match.",
    reason:
      "Sentry reads the variables of every exception, caught ones too, with a script of its own, and V8 keeps the source of each script outside the JS heap while the debugger is on. Heap snapshots do not show it.",
    measuredCase: SENTRY_CASE,
    falsePositives: [
      "the server throws few exceptions, or is restarted often",
      "localVariablesIntegration is set to captureAllExceptions: false, so caught exceptions are not read",
      "a Sentry version that limits what the debugger keeps (11.30.0 does not)",
    ],
    fix: "Turn includeLocalVariables off in the server.",
    status: "active",
  },
  {
    id: "module-collection-only-added",
    title: "module-level Map, Set or array that is only added to",
    pattern:
      "a Map, Set or array declared at module top level that functions in the module add to (set, add, push, unshift) and nothing in the module removes from (delete, clear, shift, pop, splice, length assignment).",
    reason: "A collection that lives as long as the process and only grows retains what each request adds.",
    measuredCase: COLLECTION_CASE,
    falsePositives: [
      "a bounded cache that evicts elsewhere, or by a size limit this scan does not read",
      "a collection filled once at startup",
    ],
    fix: "Bound it (a size limit with eviction, a TTL) or key it by something that repeats.",
    status: "candidate",
  },
  {
    id: "interval-never-cleared",
    title: "setInterval never cleared",
    pattern: "a setInterval call in a module that has no clearInterval call, at module level or inside a function. Skipped inside React effects, which do not run on the server.",
    reason: "An interval keeps its callback and everything it closes over alive for the life of the process; one per request adds up.",
    measuredCase: null,
    falsePositives: ["one interval started once at startup for the life of the server is intended"],
    fix: "Keep the handle and call clearInterval, or start the interval once.",
    status: "candidate",
  },
  {
    id: "listener-per-request",
    title: "process.on or addEventListener registered inside a function",
    pattern:
      "process.on, process.addListener or addEventListener called inside a function body, in a module that removes no listener. Skipped in 'use client' modules and inside React effects, which do not run per request.",
    reason: "A listener registered on a long-lived emitter stays there with its closure until it is removed.",
    measuredCase: null,
    falsePositives: ["a function that runs once at startup"],
    fix: "Register once at module level, or remove the listener when the work is done.",
    status: "candidate",
  },
  {
    id: "abort-signal-per-request-proxy",
    title: "AbortSignal created in the proxy or middleware file outside axios",
    pattern:
      "in the proxy or middleware file, AbortSignal.timeout, AbortSignal.any or new AbortController inside a function, other than as an axios option (that case is the active axios rule).",
    reason: "The axios case retains one abort listener per signal; whether the same holds for other clients is not measured.",
    measuredCase: null,
    falsePositives: ["the signal is released when the request ends; not every client retains it"],
    fix: "Not measured. Confirm with next-leak before changing the code.",
    status: "candidate",
  },
];

export const RULES: ScanRule[] = validateRules(CATALOG);
export const ACTIVE_RULES = RULES.filter((rule) => rule.status === "active");
export const CANDIDATE_RULES = RULES.filter((rule) => rule.status === "candidate");
