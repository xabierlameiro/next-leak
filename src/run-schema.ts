import * as z from "zod/mini";
import "./zod-messages.js";
import type { Parser } from "./parser.js";
import type { TrendVerdict } from "./trend.js";

/**
 * Version of the part of `run.json` described here. It goes up when a field
 * below is removed, renamed or changes meaning; a new field does not move it.
 */
export const RUN_SCHEMA_VERSION = 1;

const verdict = z.enum(["leak", "stable", "inconclusive", "saturating", "pressure"]);

/**
 * The fields of `run.json` that are a contract.
 *
 * The file carries much more (samples, timings, findings, attribution), and
 * that part follows the tool: it changes with what a run records. What is here
 * is what a script needs to act on a run, and it is read loosely so a file
 * written by a later version still parses. `schemaVersion` is absent from
 * files written before 0.25.0, which have the same fields.
 */
const runSchema: Parser<Run> = z.looseObject({
  schemaVersion: z.optional(z.int()),
  appDir: z.string(),
  startedAt: z.string(),
  harness: z.looseObject({ verified: z.boolean() }),
  environment: z.looseObject({
    nodeVersion: z.string(),
    nextVersion: z.nullable(z.string()),
    nextLeakVersion: z.string(),
  }),
  parameters: z.looseObject({
    warmupRequests: z.number(),
    loadRequests: z.number(),
    connections: z.number(),
    cycles: z.number(),
    idleMs: z.number(),
    maxOldSpaceMb: z.number(),
    minGrowthPerCycle: z.number(),
  }),
  knownCausesInRange: z.optional(
    z.array(
      z.looseObject({
        id: z.string(),
        issue: z.string(),
        title: z.string(),
        trigger: z.string(),
        fixedIn: z.nullable(z.string()),
      })
    )
  ),
  routes: z.array(
    z.looseObject({
      route: z.string(),
      status: z.enum(["measured", "skipped", "failed", "not-exercised", "not-selected", "died-of-heap", "died-of-memory"]),
      /** Why a route was skipped, failed or died. */
      reason: z.optional(z.string()),
      /** Why a measured route's verdict was never confirmed. */
      unconfirmed: z.optional(z.string()),
      /** Bytes of retained growth per 1000 requests, on a measured route. */
      growthPer1000Requests: z.optional(z.number()),
      requestsPerCycle: z.optional(z.number()),
      /** Concrete path a measured route was requested at, and where it came from when the app showed it. */
      requestPath: z.optional(z.string()),
      requestPathFrom: z.optional(z.string()),
      /** Hash of the route's built code, on a Turbopack build. */
      contentHash: z.optional(z.string()),
      trend: z.optional(
        z.looseObject({ verdict, growthPerCycle: z.number(), deltas: z.array(z.number()) })
      ),
      confidence: z.optional(
        z.looseObject({
          level: z.enum(["high", "low"]),
          warnings: z.array(z.looseObject({ code: z.string(), detail: z.string() })),
          supersededVerdict: z.optional(verdict),
        })
      ),
    })
  ),
});

export type RunRoute = {
  [key: string]: unknown;
  route: string;
  status:
    | "measured"
    | "skipped"
    | "failed"
    | "not-exercised"
    | "not-selected"
    | "died-of-heap"
    | "died-of-memory";
  reason?: string | undefined;
  unconfirmed?: string | undefined;
  growthPer1000Requests?: number | undefined;
  requestsPerCycle?: number | undefined;
  requestPath?: string | undefined;
  requestPathFrom?: string | undefined;
  contentHash?: string | undefined;
  trend?: { [key: string]: unknown; verdict: TrendVerdict; growthPerCycle: number; deltas: number[] } | undefined;
  confidence?:
    | {
        [key: string]: unknown;
        level: "high" | "low";
        warnings: { [key: string]: unknown; code: string; detail: string }[];
        supersededVerdict?: TrendVerdict | undefined;
      }
    | undefined;
};

export type Run = {
  [key: string]: unknown;
  schemaVersion?: number | undefined;
  appDir: string;
  startedAt: string;
  harness: { [key: string]: unknown; verified: boolean };
  environment: { [key: string]: unknown; nodeVersion: string; nextVersion: string | null; nextLeakVersion: string };
  parameters: {
    [key: string]: unknown;
    warmupRequests: number;
    loadRequests: number;
    connections: number;
    cycles: number;
    idleMs: number;
    maxOldSpaceMb: number;
    minGrowthPerCycle: number;
  };
  routes: RunRoute[];
  knownCausesInRange?:
    | { [key: string]: unknown; id: string; issue: string; title: string; trigger: string; fixedIn: string | null }[]
    | undefined;
};

/** Reads a parsed `run.json`, throwing with zod's message when a contract field is missing. */
export function parseRun(value: unknown): Run {
  return runSchema.parse(value);
}

/**
 * The verdict a route ends with, as the report and `--fail-on` read it: the
 * audit can withdraw the measured one, and a process that died of memory is a
 * leak. Null when the route was skipped, failed or not selected, and when
 * the verdict is unconfirmed: `--fail-on` does not act on those.
 */
export function routeVerdict(route: RunRoute): TrendVerdict | null {
  if (route.status === "died-of-heap" || route.status === "died-of-memory") {
    return "leak";
  }
  if (route.status !== "measured" || route.unconfirmed !== undefined) {
    return null;
  }
  return route.confidence?.supersededVerdict ?? route.trend?.verdict ?? null;
}
