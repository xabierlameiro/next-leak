import { describe, expect, it } from "vitest";
import { ACTIVE_RULES, CANDIDATE_RULES, RULES, validateRules, type ScanRule } from "./rules.js";
import { MATCHERS } from "./matchers.js";

const base: ScanRule = {
  id: "some-rule",
  title: "t",
  pattern: "p",
  reason: "r",
  measuredCase: { where: "w", figures: "f", afterFix: "a", synthetic: false },
  falsePositives: ["x"],
  fix: "f",
  status: "active",
};

describe("rule catalog", () => {
  it("has the active rules and the candidates, each with a matcher", () => {
    expect(ACTIVE_RULES.map((rule) => rule.id)).toEqual([
      "perf-entries-uncleared",
      "axios-signal-in-proxy",
      "dompurify-shared-jsdom",
      "sentry-local-variables",
    ]);
    expect(CANDIDATE_RULES.length).toBeGreaterThanOrEqual(4);
    for (const rule of RULES) expect(MATCHERS[rule.id], rule.id).toBeTypeOf("function");
  });

  it("gives every active rule a measured case that is not synthetic", () => {
    for (const rule of ACTIVE_RULES) expect(rule.measuredCase?.synthetic).toBe(false);
  });

  it("cites the app the collection candidate was measured on, and keeps it a candidate", () => {
    const rule = RULES.find((entry) => entry.id === "module-collection-only-added");
    expect(rule?.status).toBe("candidate");
    expect(rule?.measuredCase?.synthetic).toBe(false);
    expect(rule?.measuredCase?.where).toContain("data-table-filters");
  });
});

describe("validateRules", () => {
  it("accepts a well-formed active rule", () => {
    expect(validateRules([base])).toHaveLength(1);
  });

  it("throws for an active rule with a synthetic measured case", () => {
    const rule = { ...base, measuredCase: { ...base.measuredCase!, synthetic: true } };
    expect(() => validateRules([rule])).toThrow(/some-rule/);
  });

  it("throws for an active rule with no measured case", () => {
    expect(() => validateRules([{ ...base, measuredCase: null }])).toThrow(/measured case/);
  });

  it("lets a candidate have no measured case, or a synthetic one", () => {
    expect(validateRules([{ ...base, status: "candidate", measuredCase: null }])).toHaveLength(1);
    expect(validateRules([{ ...base, status: "candidate", measuredCase: { ...base.measuredCase!, synthetic: true } }])).toHaveLength(1);
  });

  it("throws for a missing field, an unknown field or a repeated id", () => {
    expect(() => validateRules([{ ...base, fix: "" }])).toThrow();
    expect(() => validateRules([{ ...base, extra: 1 }])).toThrow();
    expect(() => validateRules([base, base])).toThrow(/twice/);
    expect(() => validateRules("no")).toThrow();
  });
});
