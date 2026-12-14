import { describe, expect, it } from "vitest";
import { makeRunReport } from "./run-report.fixture.js";
import { parseRun, routeVerdict, RUN_SCHEMA_VERSION, type RunRoute } from "./run-schema.js";

const written = (): unknown => JSON.parse(JSON.stringify(makeRunReport()));

describe("the run.json contract", () => {
  it("reads a run as it is written", () => {
    const run = parseRun(written());
    expect(run.schemaVersion).toBe(RUN_SCHEMA_VERSION);
    expect(run.routes.length).toBeGreaterThan(0);
  });

  it("reads a run written before the version existed", () => {
    const { schemaVersion: _dropped, ...older } = written() as Record<string, unknown>;
    expect(parseRun(older).schemaVersion).toBeUndefined();
  });

  it("keeps what it does not describe", () => {
    const run = parseRun({ ...(written() as object), somethingNew: 1 }) as Record<string, unknown>;
    expect(run["somethingNew"]).toBe(1);
    expect(run["workDir"]).toBeDefined();
  });

  it("reads where a route's request path came from", () => {
    const run = written() as { routes: Array<Record<string, unknown>> };
    run.routes[0] = { ...run.routes[0], requestPath: "/cn/about", requestPathFrom: 'param "lang" from /[lang]' };
    expect(parseRun(run).routes[0]).toMatchObject({ requestPath: "/cn/about", requestPathFrom: 'param "lang" from /[lang]' });
    run.routes[0] = { ...run.routes[0], requestPathFrom: 3 };
    expect(() => parseRun(run)).toThrow();
  });

  it.each(["appDir", "startedAt", "harness", "environment", "parameters", "routes"])(
    "refuses a run without %s",
    (field) => {
      const { [field]: _dropped, ...rest } = written() as Record<string, unknown>;
      expect(() => parseRun(rest)).toThrow();
    }
  );
});

describe("routeVerdict", () => {
  const measured = (extra: Partial<RunRoute> = {}): RunRoute => ({
    route: "/",
    status: "measured",
    trend: { verdict: "leak", growthPerCycle: 1, deltas: [1, 1, 1] },
    confidence: { level: "high", warnings: [] },
    ...extra,
  });

  it("is the measured verdict", () => {
    expect(routeVerdict(measured())).toBe("leak");
  });

  it("is the audit's verdict when it withdrew the measured one", () => {
    const route = measured({
      confidence: { level: "low", warnings: [], supersededVerdict: "inconclusive" },
    });
    expect(routeVerdict(route)).toBe("inconclusive");
  });

  it("is a leak when the process died of memory", () => {
    expect(routeVerdict({ route: "/", status: "died-of-heap" })).toBe("leak");
    expect(routeVerdict({ route: "/", status: "died-of-memory" })).toBe("leak");
  });

  it("is null when the route was not measured", () => {
    expect(routeVerdict({ route: "/", status: "skipped", reason: "no params" })).toBeNull();
    expect(routeVerdict({ route: "/", status: "failed", reason: "500" })).toBeNull();
  });
});

describe("knownCausesInRange", () => {
  const base = {
    appDir: "/app",
    startedAt: "2026-12-09T00:00:00Z",
    harness: { verified: false },
    environment: { nodeVersion: "v24", nextVersion: "16.3.2", nextLeakVersion: "0.0.0" },
    parameters: { warmupRequests: 1, loadRequests: 1, connections: 1, cycles: 1, idleMs: 0, maxOldSpaceMb: 512, minGrowthPerCycle: 1 },
    routes: [],
  };

  it("parses when present and when absent", () => {
    const cause = { id: "a", issue: "https://github.com/vercel/next.js/issues/1", title: "t", trigger: "x", fixedIn: null };
    expect(parseRun({ ...base, knownCausesInRange: [cause] }).knownCausesInRange).toEqual([cause]);
    expect(parseRun(base).knownCausesInRange).toBeUndefined();
  });
});

describe("routes a run did not select", () => {
  const run = (routes: unknown[]) => ({
    appDir: "/app",
    startedAt: "2026-12-09T00:00:00Z",
    harness: { verified: false },
    environment: { nodeVersion: "v24", nextVersion: null, nextLeakVersion: "0.0.0" },
    parameters: {
      warmupRequests: 1,
      loadRequests: 1,
      connections: 1,
      cycles: 1,
      idleMs: 0,
      maxOldSpaceMb: 512,
      minGrowthPerCycle: 1,
    },
    routes,
  });

  it("parses a not-selected route and has no verdict for it", () => {
    const parsed = parseRun(run([{ route: "/a", status: "not-selected", reason: "budget", tier: "history" }]));
    expect(parsed.routes[0]?.status).toBe("not-selected");
    expect(routeVerdict(parsed.routes[0] as RunRoute)).toBeNull();
  });

  it("still parses a run written without the new status", () => {
    expect(parseRun(run([{ route: "/a", status: "skipped", reason: "x" }])).routes).toHaveLength(1);
  });

  it("has no verdict for a route whose verdict is unconfirmed", () => {
    const route: RunRoute = {
      route: "/",
      status: "measured",
      unconfirmed: "repetition 2 did not run",
      trend: { verdict: "leak", growthPerCycle: 1, deltas: [1, 1, 1] },
    };
    expect(routeVerdict(route)).toBeNull();
    expect(routeVerdict({ ...route, unconfirmed: undefined })).toBe("leak");
  });
});
