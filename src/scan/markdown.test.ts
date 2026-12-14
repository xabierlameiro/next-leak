import { describe, expect, it } from "vitest";
import { formatScanMarkdown } from "./markdown.js";
import type { ScanReport } from "./scan.js";

const base: ScanReport = {
  schemaVersion: 1,
  appDir: "/repo",
  rules: ["a", "b"],
  findings: [],
  notParsed: [],
  skipped: [],
  elapsedMs: 1,
};

const finding = {
  rule: "perf-entries-uncleared",
  file: "lib/perf.ts",
  line: 7,
  column: 1,
  routes: ["/api/version"],
  command: "npx next-leak . --routes /api/version",
};

describe("formatScanMarkdown", () => {
  it("lists each finding with the command in a code span, in its own titled section", () => {
    const text = formatScanMarkdown({ ...base, findings: [finding], coveredChanged: true });
    expect(text).toContain("### Static scan (not measured)");
    expect(text).toContain("possible retention in lib/perf.ts:7 (rule perf-entries-uncleared)");
    expect(text).toContain("`npx next-leak . --routes /api/version`");
    expect(text).toContain("do not change any verdict");
  });

  it("says no rule applies when the changed files have no finding", () => {
    const text = formatScanMarkdown({ ...base, coveredChanged: true });
    expect(text).toContain("### Static scan (not measured)");
    expect(text).toContain("None of the 2 active rules applies to the changed files");
    expect(text).not.toContain("possible retention");
  });

  it("is empty when no changed file is covered", () => {
    expect(formatScanMarkdown({ ...base, findings: [finding], coveredChanged: false })).toBe("");
  });

  it("never calls a finding a leak, and keeps a file name from breaking the line", () => {
    const text = formatScanMarkdown({ ...base, findings: [{ ...finding, file: "a`b\nc.ts" }] });
    expect(text.replaceAll("next-leak", "")).not.toMatch(/\bleak/i);
    expect(text).toContain("possible retention in a'b c.ts:7");
  });
});
