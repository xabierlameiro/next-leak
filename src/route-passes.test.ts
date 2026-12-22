import { describe, expect, it } from "vitest";
import type { WarningCode } from "./confidence.js";
import { LoadError } from "./load.js";
import type { DiscoveredRoute } from "./manifests.js";
import type { MeasurementContext } from "./run-types.js";
import { confirmationFor, withProjection } from "./route-passes.js";
import { makeRunReport } from "./run-report.fixture.js";
import type { MeasuredRoute } from "./run-types.js";
import type { TrendVerdict } from "./trend.js";

function measured(verdict: TrendVerdict, codes: WarningCode[]): MeasuredRoute {
  const base = makeRunReport().routes.find((route) => route.status === "measured");
  if (base?.status !== "measured") throw new Error("fixture has no measured route");
  return {
    ...base,
    trend: { ...base.trend, verdict },
    confidence: {
      level: codes.length === 0 ? "high" : "low",
      warnings: codes.map((code) => ({ code, detail: code })),
    },
  };
}

describe("confirmationFor", () => {
  it.each<WarningCode>([
    "unsettled",
    "settle-unverified",
    "load-incomplete",
    "spiky-growth",
    "near-threshold",
    "thin-evidence",
    "warm-up-baseline",
    "first-cycle-step",
    "growth-acquitted",
  ])("confirms a stable whose sample carries %s, within the budget", (code) => {
    expect(confirmationFor(measured("stable", [code]))).toEqual({
      reason: `low confidence (${code})`,
      budgeted: true,
    });
  });

  it.each<WarningCode>([
    "abandon-ineffective",
    "abandon-before-response",
    "near-heap-ceiling",
    "cache-residency",
    "repetitions-disagree",
  ])("leaves %s alone: a second run of the same experiment cannot change it", (code) => {
    expect(confirmationFor(measured("stable", [code]))).toBeNull();
  });

  it("confirms leak and saturating too, but not pressure", () => {
    expect(confirmationFor(measured("saturating", ["unsettled"]))?.budgeted).toBe(true);
    expect(confirmationFor(measured("leak", ["unsettled"]))?.budgeted).toBe(true);
    expect(confirmationFor(measured("pressure", ["unsettled"]))).toBeNull();
  });

  it("names every warning that earned it", () => {
    expect(confirmationFor(measured("stable", ["unsettled", "cache-residency", "spiky-growth"]))?.reason).toBe(
      "low confidence (unsettled, spiky-growth)"
    );
  });

  it("confirms a borderline leak outside the budget", () => {
    expect(confirmationFor(measured("leak", ["near-threshold", "spiky-growth"]))).toEqual({
      reason: "its growth barely clears the threshold",
      budgeted: false,
    });
  });

  describe("a leak only the re-measurement called", () => {
    // 2000 requests per cycle: the gate is 256 KiB.
    const remeasured = (gates: number): MeasuredRoute => {
      const report = measured("leak", []);
      return {
        ...report,
        requestsPerCycle: 2000,
        resolvedWithCycles: 8,
        trend: { ...report.trend, growthPerCycle: gates * 256 * 1024 },
      };
    };

    it("is confirmed outside the budget though it carries no warning", () => {
      expect(confirmationFor(remeasured(2.2))).toEqual({
        reason: "only the re-measurement called it a leak",
        budgeted: false,
      });
    });

    it("stands alone from eight times the gate", () => {
      expect(confirmationFor(remeasured(7.9))).not.toBeNull();
      expect(confirmationFor(remeasured(8))).toBeNull();
    });

    it("is not confirmed when a first pass called it, or when it is no leak", () => {
      const { resolvedWithCycles: _cycles, ...first } = remeasured(2.2);
      expect(confirmationFor(first)).toBeNull();
      const stable = remeasured(2.2);
      expect(confirmationFor({ ...stable, trend: { ...stable.trend, verdict: "stable" } })).toBeNull();
    });
  });

  it("does not confirm a clean verdict", () => {
    expect(confirmationFor(measured("leak", []))).toBeNull();
    expect(confirmationFor(measured("stable", []))).toBeNull();
  });
});

describe("withProjection", () => {
  // Measured on chakra-ui apps/www `/blog/[slug]`: 26 of 2000 answered in 30 s
  // at 100 connections; a whole pass at that pace is hours.
  const failed = (ok2xx: number) =>
    new LoadError("2000 of 2000 requests failed", {
      sent: 2000,
      ok2xx,
      non2xx: 0,
      errors: 2000 - ok2xx,
      timeouts: 2000 - ok2xx,
      durationSeconds: 30,
    });
  const context = (connections?: number, driven = true): MeasurementContext =>
    ({
      options: { ...(connections !== undefined && { connections }) },
      routeConfig: {},
      target: {
        prerender: {
          version: 4,
          routes: {},
          dynamicRoutes: { "/blog/[slug]": { fallback: driven ? null : false } },
          preview: { previewModeId: "id" },
        },
      },
    }) as unknown as MeasurementContext;
  const route = { path: "/blog/[slug]" } as DiscoveredRoute;

  it("names the projected duration when the limit stopped a driven route's retry", () => {
    const error = failed(26);
    expect(withProjection(context(), route, "/blog/a", error)).toBe(error);
    expect(error.message).toContain(
      "Measuring it again with 10 connections was not started: at the pace it answered the pass would " +
        "take about 385 min, over the 30 min limit — lower --requests"
    );
  });

  it("leaves a pass that fits, a route not driven and a --connections the user set alone", () => {
    for (const [ctx, error] of [
      [context(), failed(2000 - 1)],
      [context(undefined, false), failed(26)],
      [context(100), failed(26)],
    ] as const) {
      const before = error.message;
      withProjection(ctx, route, "/blog/a", error);
      expect(error.message).toBe(before);
    }
  });
});
