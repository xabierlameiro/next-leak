import { z } from "zod";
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
export const runSchema = z.looseObject({
  schemaVersion: z.number().int().optional(),
  appDir: z.string(),
  startedAt: z.string(),
  harness: z.looseObject({ verified: z.boolean() }),
  environment: z.looseObject({
    nodeVersion: z.string(),
    nextVersion: z.string().nullable(),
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
  routes: z.array(
    z.looseObject({
      route: z.string(),
      status: z.enum(["measured", "skipped", "failed", "not-exercised", "died-of-heap", "died-of-memory"]),
      /** Why a route was skipped, failed or died. */
      reason: z.string().optional(),
      /** Bytes of retained growth per 1000 requests, on a measured route. */
      growthPer1000Requests: z.number().optional(),
      requestsPerCycle: z.number().optional(),
      trend: z
        .looseObject({ verdict, growthPerCycle: z.number(), deltas: z.array(z.number()) })
        .optional(),
      confidence: z
        .looseObject({
          level: z.enum(["high", "low"]),
          warnings: z.array(z.looseObject({ code: z.string(), detail: z.string() })),
          supersededVerdict: verdict.optional(),
        })
        .optional(),
    })
  ),
});

export type Run = z.infer<typeof runSchema>;
export type RunRoute = Run["routes"][number];

/** Reads a parsed `run.json`, throwing with zod's message when a contract field is missing. */
export function parseRun(value: unknown): Run {
  return runSchema.parse(value);
}

/**
 * The verdict a route ends with, as the report and `--fail-on` read it: the
 * audit can withdraw the measured one, and a process that died of memory is a
 * leak. Null when the route was skipped or failed.
 */
export function routeVerdict(route: RunRoute): TrendVerdict | null {
  if (route.status === "died-of-heap" || route.status === "died-of-memory") {
    return "leak";
  }
  if (route.status !== "measured") {
    return null;
  }
  return route.confidence?.supersededVerdict ?? route.trend?.verdict ?? null;
}
