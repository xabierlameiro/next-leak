import { describe, expect, it } from "vitest";
import type { Comparison, RouteChange } from "./compare.js";
import { countsForFailOn, FAIL_ON_EXIT_CODE, failOnMatches, failOnSummary, onlyRegressions, parseFailOn } from "./fail-on.js";
import { makeRunReport } from "./run-report.fixture.js";
import type { RunReport } from "./run-types.js";

type Route = RunReport["routes"][number];
const measured = (report: RunReport, route: string) =>
  report.routes.find((entry) => entry.route === route) as Extract<Route, { status: "measured" }>;

describe("parseFailOn", () => {
  it("takes known verdicts, trimmed and once each", () => {
    expect(parseFailOn("leak, inconclusive,leak")).toEqual(["leak", "inconclusive"]);
    expect(parseFailOn("stable")).toContain('got "stable"');
  });
});

describe("failOnMatches with known causes in range", () => {
  it("does not change which routes fail", () => {
    const report = makeRunReport();
    const before = failOnMatches(report, ["leak"]);
    report.knownCausesInRange = [
      { id: "x", issue: "https://github.com/vercel/next.js/issues/1", title: "t", trigger: "x", fixedIn: null },
    ];
    expect(failOnMatches(report, ["leak"])).toEqual(before);
  });
});

describe("failOnMatches", () => {
  it("matches the reported verdict and ignores routes without one", () => {
    const report = makeRunReport();
    expect(failOnMatches(report, ["leak"])).toEqual([{ route: "/leaky", verdict: "leak" }]);
    expect(failOnMatches(report, ["pressure", "inconclusive"])).toEqual([]);
  });

  it("reads the verdict after the audit, not the raw one", () => {
    const report = makeRunReport();
    const leaky = measured(report, "/leaky");
    leaky.confidence = { ...leaky.confidence, supersededVerdict: "inconclusive" };
    expect(failOnMatches(report, ["leak"])).toEqual([]);
    expect(failOnMatches(report, ["inconclusive"])).toEqual([{ route: "/leaky", verdict: "inconclusive" }]);
  });

  it("counts a route that died of heap or memory as a leak", () => {
    const report = makeRunReport();
    report.routes = [{ route: "/oom", status: "failed", reason: "x" }];
    expect(failOnMatches(report, ["leak"])).toEqual([]);
    report.routes = [
      { ...(measured(makeRunReport(), "/") as object), route: "/oom", status: "died-of-memory", reason: "killed" } as unknown as Route,
    ];
    expect(failOnMatches(report, ["leak"])).toEqual([{ route: "/oom", verdict: "leak" }]);
  });

  it("lets any Node version of a compared route fail the run", () => {
    const report = makeRunReport();
    measured(report, "/").nodeVersions = [
      { version: "v22.20.0", status: "measured", verdict: "stable" },
      { version: "v25.9.0", status: "died-of-memory" },
    ];
    expect(failOnMatches(report, ["leak"])).toEqual([
      { route: "/", verdict: "leak", node: "v25.9.0" },
      { route: "/leaky", verdict: "leak" },
    ]);
  });
});

describe("onlyRegressions", () => {
  const matches = [
    { route: "/old", verdict: "leak" as const },
    { route: "/worse", verdict: "leak" as const },
    { route: "/faster", verdict: "leak" as const },
    { route: "/added", verdict: "leak" as const },
    { route: "/unlisted", verdict: "leak" as const },
  ];
  const change = (route: string, kind: RouteChange["change"]): RouteChange => ({
    route,
    verdict: "leak",
    baseVerdict: kind === "new" ? null : "leak",
    baseGrowth: null,
    change: kind,
  });

  it("keeps what got worse and drops what the base already had", () => {
    const comparison: Comparison = {
      comparable: true,
      changes: [change("/old", "same"), change("/worse", "regressed"), change("/faster", "grew"), change("/added", "new")],
    };
    expect(onlyRegressions(matches, comparison).map((match) => match.route)).toEqual([
      "/worse",
      "/faster",
      "/added",
      "/unlisted",
    ]);
  });

  it("keeps every match when there is no base to tell them apart", () => {
    expect(onlyRegressions(matches, undefined)).toEqual(matches);
    expect(onlyRegressions(matches, { comparable: false, reason: "other load" })).toEqual(matches);
  });
});

describe("failOnSummary", () => {
  it("names each route and exits 2, not 1", () => {
    expect(failOnSummary([{ route: "/a", verdict: "leak" }, { route: "/b", verdict: "pressure", node: "v24.22.0" }])).toBe(
      "--fail-on: 2 route(s) matched — /a (leak), /b (pressure, Node v24.22.0)"
    );
    expect(FAIL_ON_EXIT_CODE).toBe(2);
  });
});

describe("routes that cannot fail a run", () => {
  it("does not match an unconfirmed verdict, and still matches the same route once confirmed", () => {
    const report = makeRunReport();
    const leaky = measured(report, "/leaky");
    expect(failOnMatches(report, ["leak"]).map((match) => match.route)).toEqual(["/leaky"]);
    leaky.unconfirmed = "repetition 2 did not run";
    expect(countsForFailOn(leaky)).toBe(false);
    expect(failOnMatches(report, ["leak"])).toEqual([]);
    delete leaky.unconfirmed;
    expect(countsForFailOn(leaky)).toBe(true);
    expect(failOnMatches(report, ["leak"])).toHaveLength(1);
  });

  it("never matches a route that was not selected", () => {
    const report = makeRunReport();
    report.routes.push({ route: "/x", status: "not-selected", reason: "budget" });
    expect(failOnMatches(report, ["leak", "inconclusive", "saturating", "pressure"]).map((match) => match.route)).not.toContain("/x");
  });

  it("keeps --only-regressions from failing for a route one run did not select", () => {
    const comparison: Comparison = { comparable: true, changes: [], notCompared: ["/leaky"] };
    const matches = [{ route: "/leaky", verdict: "leak" as const }];
    expect(onlyRegressions(matches, comparison)).toEqual([]);
    expect(onlyRegressions(matches, { comparable: true, changes: [] })).toEqual(matches);
  });
});
