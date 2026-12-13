import { readFile } from "node:fs/promises";
import * as z from "zod/mini";
import "./zod-messages.js";
import { effectiveVerdict } from "./confidence.js";
import type { RouteReport, RunReport } from "./run-types.js";
import type { Parser } from "./parser.js";
import type { TrendVerdict } from "./trend.js";

const VERDICTS = ["leak", "stable", "inconclusive", "saturating", "pressure"] as const;

/**
 * What a comparison needs from an earlier `run.json`. Read loosely on purpose:
 * the base was written by whatever next-leak version ran on the base branch.
 */
const baseRunSchema: Parser<BaseRun> = z.looseObject({
  parameters: z.looseObject({ cycles: z.number(), loadRequests: z.number() }),
  environment: z.optional(z.looseObject({ nodeVersion: z.optional(z.string()), nextLeakVersion: z.optional(z.string()) })),
  routes: z.array(
    z.looseObject({
      route: z.string(),
      status: z.string(),
      growthPer1000Requests: z.optional(z.number()),
      contentHash: z.optional(z.string()),
      trend: z.optional(z.looseObject({ verdict: z.enum(VERDICTS) })),
      confidence: z.optional(z.looseObject({ supersededVerdict: z.optional(z.enum(VERDICTS)) })),
    })
  ),
});

type BaseRun = {
  [key: string]: unknown;
  parameters: { [key: string]: unknown; cycles: number; loadRequests: number };
  environment?:
    | { [key: string]: unknown; nodeVersion?: string | undefined; nextLeakVersion?: string | undefined }
    | undefined;
  routes: {
    [key: string]: unknown;
    route: string;
    status: string;
    growthPer1000Requests?: number | undefined;
    contentHash?: string | undefined;
    trend?: { [key: string]: unknown; verdict: TrendVerdict } | undefined;
    confidence?: { [key: string]: unknown; supersededVerdict?: TrendVerdict | undefined } | undefined;
  }[];
};
type BaseRoute = BaseRun["routes"][number];

export type RouteChange = {
  route: string;
  verdict: TrendVerdict;
  /** Null when the base run has no verdict for the route: it is new, or was not measured there. */
  baseVerdict: TrendVerdict | null;
  /** Growth per 1000 requests on the base run, when it measured one. */
  baseGrowth: number | null;
  /**
   * `grew` is the same verdict on much more growth: a route that leaked 0.3 MB
   * per 1000 requests and now leaks 3 has not changed its verdict, and has
   * changed.
   */
  change: "regressed" | "improved" | "same" | "grew" | "new";
};

export type Comparison =
  | {
      comparable: true;
      changes: RouteChange[];
      /**
       * Routes one of the two runs did not select, so there is nothing to
       * compare. Absent when there are none.
       */
      notCompared?: string[];
    }
  | { comparable: false; reason: string };

/** How bad a verdict is. The three in the middle are not ordered among themselves. */
const SEVERITY: Record<TrendVerdict, number> = { stable: 0, saturating: 1, inconclusive: 1, pressure: 1, leak: 2 };

const DIED = new Set(["died-of-heap", "died-of-memory"]);

function baseVerdictOf(route: BaseRoute | undefined): TrendVerdict | null {
  if (route === undefined) {
    return null;
  }
  if (DIED.has(route.status)) {
    return "leak";
  }
  return route.status === "measured" ? (route.confidence?.supersededVerdict ?? route.trend?.verdict ?? null) : null;
}

function verdictOf(route: RouteReport): TrendVerdict | null {
  if (DIED.has(route.status)) {
    return "leak";
  }
  return route.status === "measured" ? effectiveVerdict(route) : null;
}

function changeOf(verdict: TrendVerdict, baseVerdict: TrendVerdict | null): RouteChange["change"] {
  if (baseVerdict === null) {
    return "new";
  }
  const difference = SEVERITY[verdict] - SEVERITY[baseVerdict];
  if (difference === 0) {
    return "same";
  }
  return difference > 0 ? "regressed" : "improved";
}

/** Growth has to at least double, and by more than the gate, to count as more of the same. */
const GREW_FACTOR = 2;

/**
 * Same verdict, much more growth. A stable route is left out: its growth is
 * under the gate either way, and the ratio of two small numbers is noise.
 */
function grew(verdict: TrendVerdict, growth: number | null, baseGrowth: number | null, gatePer1000: number): boolean {
  if (verdict === "stable" || growth === null || baseGrowth === null) {
    return false;
  }
  return growth - baseGrowth > gatePer1000 && growth >= GREW_FACTOR * Math.max(baseGrowth, 0);
}

/**
 * `stable` and `saturating` read the same post-GC series, and a route that
 * fills a small store and stops lands on either side of the line between
 * them: five runs of one healthy API route came out stable, saturating,
 * saturating, stable, saturating, all between 0.07 and 0.12 MB per 1000
 * requests against a gate of 0.125. A move
 * between the two is a change only when the growth moved with it, by more
 * than the gate.
 */
function withinNoise(
  verdict: TrendVerdict,
  baseVerdict: TrendVerdict | null,
  growth: number | null,
  baseGrowth: number | null,
  gatePer1000: number
): boolean {
  const pair = new Set([verdict, baseVerdict]);
  if (pair.size !== 2 || !pair.has("stable") || !pair.has("saturating") || growth === null || baseGrowth === null) {
    return false;
  }
  return Math.abs(growth - baseGrowth) <= gatePer1000;
}

const majorOf = (version: string): string => version.replace(/^v/, "").split(".")[0] ?? version;

/**
 * Why the two runs are different experiments, or null when they are not.
 *
 * Load is the obvious one. The other two were measured: the same leak read
 * +7.91 MB per 1000 requests on Node 22.23 and +8.05 on Node 24.22 across 13
 * CI jobs that agreed within 0.02 on one version, so two Node majors compare
 * the runtimes; and the verdict is this tool's own reading of the curve, so a
 * base judged by another version compares the two classifiers.
 */
function incomparable(report: ComparedRun, base: BaseRun): string | null {
  const { cycles, loadRequests } = report.parameters;
  if (base.parameters.cycles !== cycles || base.parameters.loadRequests !== loadRequests) {
    return (
      `the base run used ${base.parameters.cycles} cycles × ${base.parameters.loadRequests} requests ` +
      `and this one ${cycles} × ${loadRequests}`
    );
  }
  const node = report.environment?.nodeVersion;
  const baseNode = base.environment?.nodeVersion;
  if (node !== undefined && baseNode !== undefined && majorOf(node) !== majorOf(baseNode)) {
    return `the base run was measured on Node ${baseNode} and this one on ${node}`;
  }
  const tool = report.environment?.nextLeakVersion;
  const baseTool = base.environment?.nextLeakVersion;
  if (tool !== undefined && baseTool !== undefined && tool !== baseTool) {
    return `the base run was judged by next-leak ${baseTool} and this one by ${tool}; a run on the base branch renews it`;
  }
  return null;
}

/** What a comparison reads from the run being reported. */
export type ComparedRun = Pick<RunReport, "routes" | "parameters"> & {
  environment?: { nodeVersion?: string; nextLeakVersion?: string };
};

/** This run against an earlier one, route by route, when the two are the same experiment. */
export function compareRuns(report: ComparedRun, base: BaseRun): Comparison {
  const reason = incomparable(report, base);
  if (reason !== null) {
    return { comparable: false, reason };
  }
  const { loadRequests, minGrowthPerCycle } = report.parameters;
  const gatePer1000 = (minGrowthPerCycle * 1000) / loadRequests;
  const baseRoutes = new Map(base.routes.map((route) => [route.route, route]));
  const notCompared = new Set<string>();
  for (const route of base.routes) {
    if (route.status === "not-selected") {
      notCompared.add(route.route);
    }
  }
  const changes = report.routes.flatMap((route): RouteChange[] => {
    if (route.status === "not-selected") {
      notCompared.add(route.route);
      return [];
    }
    const verdict = verdictOf(route);
    if (verdict === null) {
      return [];
    }
    const baseRoute = baseRoutes.get(route.route);
    if (baseRoute?.status === "not-selected") {
      return [];
    }
    const baseVerdict = baseVerdictOf(baseRoute);
    const baseGrowth = baseVerdict === null ? null : (baseRoute?.growthPer1000Requests ?? null);
    const growth = route.status === "measured" ? route.growthPer1000Requests : null;
    const moved = changeOf(verdict, baseVerdict);
    const change = withinNoise(verdict, baseVerdict, growth, baseGrowth, gatePer1000) ? "same" : moved;
    return [
      {
        route: route.route,
        verdict,
        baseVerdict,
        baseGrowth,
        change: change === "same" && grew(verdict, growth, baseGrowth, gatePer1000) ? "grew" : change,
      },
    ];
  });
  return notCompared.size === 0
    ? { comparable: true, changes }
    : { comparable: true, changes, notCompared: [...notCompared] };
}

/** Reads the base `run.json` and compares. A file that is not one says so instead of failing the run. */
export async function compareWithFile(
  report: ComparedRun,
  file: string,
  read: (file: string) => Promise<string> = (path) => readFile(path, "utf8")
): Promise<Comparison> {
  try {
    const parsed = baseRunSchema.safeParse(JSON.parse(await read(file)));
    return parsed.success ? compareRuns(report, parsed.data) : { comparable: false, reason: `${file} is not a run.json` };
  } catch (cause) {
    return { comparable: false, reason: `could not read ${file}: ${cause instanceof Error ? cause.message : String(cause)}` };
  }
}

const MB = 1024 * 1024;
function rate(bytes: number): string {
  const sign = bytes >= 0 ? "+" : "";
  return `${sign}${(bytes / MB).toFixed(2)} MB/1000 req`;
}

function growth(bytes: number | null): string {
  return bytes === null ? "" : ` (${rate(bytes)})`;
}

/** What changed for one route, in a few words: a table cell or the end of a line. */
export function describeChange(change: RouteChange): string {
  switch (change.change) {
    case "new":
      return "not in the base run";
    case "same":
      return change.baseVerdict === change.verdict
        ? `same verdict${growth(change.baseGrowth)}`
        : `no change: was ${change.baseVerdict}${growth(change.baseGrowth)}, within the noise of one run`;
    case "grew":
      return `same verdict, growing faster: was ${rate(change.baseGrowth ?? 0)}`;
    case "regressed":
      return `worse: was ${change.baseVerdict}${growth(change.baseGrowth)}`;
    case "improved":
      return `better: was ${change.baseVerdict}${growth(change.baseGrowth)}`;
  }
}

/** The lines the text report adds under the routes. */
export function comparisonLines(comparison: Comparison): string[] {
  if (!comparison.comparable) {
    return [`not compared with the base run: ${comparison.reason}`];
  }
  const moved = comparison.changes.filter((change) => change.change !== "same" && change.change !== "new");
  const skipped = comparison.notCompared?.length ?? 0;
  const notCompared =
    skipped === 0 ? [] : [`${skipped} route(s) were not selected in one of the two runs and are not compared`];
  if (moved.length === 0) {
    return ["against the base run: no route changed its verdict", ...notCompared];
  }
  return [
    "against the base run:",
    ...moved.map((change) => `  ${change.route}  ${change.verdict} — ${describeChange(change)}`),
    ...notCompared,
  ];
}

/**
 * Route -> verdict of a base run, or its status for a route that died or was
 * not measured, to order this run by. Empty when the file cannot be read: the
 * comparison reports that on its own.
 */
export async function historyFromFile(
  file: string,
  read: (file: string) => Promise<string> = (path) => readFile(path, "utf8")
): Promise<Map<string, string>> {
  return (await baseFromFile(file, read)).history;
}

/** `historyFromFile` and the `contentHash` of each route of the base run that carries one. */
export async function baseFromFile(
  file: string,
  read: (file: string) => Promise<string> = (path) => readFile(path, "utf8")
): Promise<{ history: Map<string, string>; contentHashes: Map<string, string> }> {
  const history = new Map<string, string>();
  const contentHashes = new Map<string, string>();
  try {
    const parsed = baseRunSchema.safeParse(JSON.parse(await read(file)));
    if (!parsed.success) {
      return { history, contentHashes };
    }
    for (const route of parsed.data.routes) {
      // A route the base did not select was never seen, so it stays unknown.
      if (route.status !== "not-selected") {
        history.set(route.route, baseVerdictOf(route) ?? route.status);
        if (route.contentHash !== undefined) {
          contentHashes.set(route.route, route.contentHash);
        }
      }
    }
  } catch {
    // Reported by compareWithFile.
  }
  return { history, contentHashes };
}
