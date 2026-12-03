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
