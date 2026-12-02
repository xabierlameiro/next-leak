import { readFile } from "node:fs/promises";
import { z } from "zod";
import { effectiveVerdict } from "./confidence.js";
import type { RouteReport, RunReport } from "./run-types.js";
import type { TrendVerdict } from "./trend.js";

const VERDICTS = ["leak", "stable", "inconclusive", "saturating", "pressure"] as const;

/**
 * What a comparison needs from an earlier `run.json`. Read loosely on purpose:
 * the base was written by whatever next-leak version ran on the base branch.
 */
const baseRunSchema = z.looseObject({
  parameters: z.looseObject({ cycles: z.number(), loadRequests: z.number() }),
  routes: z.array(
    z.looseObject({
      route: z.string(),
      status: z.string(),
      growthPer1000Requests: z.number().optional(),
      trend: z.looseObject({ verdict: z.enum(VERDICTS) }).optional(),
      confidence: z.looseObject({ supersededVerdict: z.enum(VERDICTS).optional() }).optional(),
    })
  ),
});

type BaseRun = z.infer<typeof baseRunSchema>;
type BaseRoute = BaseRun["routes"][number];

export type RouteChange = {
  route: string;
  verdict: TrendVerdict;
  /** Null when the base run has no verdict for the route: it is new, or was not measured there. */
  baseVerdict: TrendVerdict | null;
  /** Growth per 1000 requests on the base run, when it measured one. */
  baseGrowth: number | null;
  change: "regressed" | "improved" | "same" | "new";
};

export type Comparison = { comparable: true; changes: RouteChange[] } | { comparable: false; reason: string };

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

/**
 * This run against an earlier one, route by route. Two runs under different
 * load are different experiments, so they are not compared.
 */
export function compareRuns(report: Pick<RunReport, "routes" | "parameters">, base: BaseRun): Comparison {
  const { cycles, loadRequests } = report.parameters;
  if (base.parameters.cycles !== cycles || base.parameters.loadRequests !== loadRequests) {
    return {
      comparable: false,
      reason:
        `the base run used ${base.parameters.cycles} cycles × ${base.parameters.loadRequests} requests ` +
        `and this one ${cycles} × ${loadRequests}`,
    };
  }
  const baseRoutes = new Map(base.routes.map((route) => [route.route, route]));
  const changes = report.routes.flatMap((route): RouteChange[] => {
    const verdict = verdictOf(route);
    if (verdict === null) {
      return [];
    }
    const baseRoute = baseRoutes.get(route.route);
    const baseVerdict = baseVerdictOf(baseRoute);
    return [
      {
        route: route.route,
        verdict,
        baseVerdict,
        baseGrowth: baseVerdict === null ? null : (baseRoute?.growthPer1000Requests ?? null),
        change: changeOf(verdict, baseVerdict),
      },
    ];
  });
  return { comparable: true, changes };
}

/** Reads the base `run.json` and compares. A file that is not one says so instead of failing the run. */
export async function compareWithFile(
  report: Pick<RunReport, "routes" | "parameters">,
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
function growth(bytes: number | null): string {
  if (bytes === null) {
    return "";
  }
  const sign = bytes >= 0 ? "+" : "";
  return ` (${sign}${(bytes / MB).toFixed(2)} MB/1000 req)`;
}

/** What changed for one route, in a few words: a table cell or the end of a line. */
export function describeChange(change: RouteChange): string {
  switch (change.change) {
    case "new":
      return "not in the base run";
    case "same":
      return `same verdict${growth(change.baseGrowth)}`;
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
  const moved = comparison.changes.filter((change) => change.change === "regressed" || change.change === "improved");
  if (moved.length === 0) {
    return ["against the base run: no route changed its verdict"];
  }
  return ["against the base run:", ...moved.map((change) => `  ${change.route}  ${change.verdict} — ${describeChange(change)}`)];
}
