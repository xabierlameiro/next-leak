import { describe, expect, it } from "vitest";
import type { HeapDiff, NodeFinding } from "./heap-diff.js";
import { renderIssueMarkdown } from "./issue-report.js";
import { formatMarkdown } from "./markdown-report.js";
import { pendingTimerBytes, pendingTimersText } from "./pending-timers.js";
import { formatReport } from "./report.js";
import { makeRunReport } from "./run-report.fixture.js";

const MB = 1024 * 1024;

const finding = (name: string, megabytes: number, kind: NodeFinding["kind"] = "grown"): NodeFinding => ({
  kind,
  nodeType: "object",
  name,
  retainedBytes: megabytes * MB,
  retainerChain: "",
  moduleIds: [],
});

const diffOf = (...nodes: NodeFinding[]): HeapDiff => ({
  typeDeltas: [],
  grownNodes: nodes.filter((node) => node.kind === "grown"),
  newNodes: nodes.filter((node) => node.kind === "new"),
});

// The top findings of a route that races its work against a 60 s setTimeout
// it never clears (Next 16.4.1, Node 22.24).
const MEASURED = diffOf(
  finding("TimersList", 156.3),
  finding("system / Context", 6.5),
  finding("Timeout", 97.3, "new"),
  finding("Timeout", 58, "new")
);

describe("pendingTimerBytes", () => {
  it("finds the timers behind the measured route", () => {
    expect(pendingTimerBytes(MEASURED)).toBeCloseTo(156.3 * MB);
  });

  it("adds up the lists of different durations, grown or new", () => {
    expect(pendingTimerBytes(diffOf(finding("TimersList", 30), finding("TimersList", 20, "new")))).toBe(50 * MB);
  });

  it("asks for half of the largest finding", () => {
    expect(pendingTimerBytes(diffOf(finding("TimersList", 10), finding("Map", 20)))).toBe(10 * MB);
    expect(pendingTimerBytes(diffOf(finding("TimersList", 9.9), finding("Map", 20)))).toBeNull();
    expect(pendingTimerBytes(diffOf(finding("TimersList", 9.9), finding("Map", 20, "new")))).toBeNull();
  });

  it("ignores the few timers any server keeps", () => {
    expect(pendingTimerBytes(diffOf(finding("TimersList", 1)))).toBe(MB);
    expect(pendingTimerBytes(diffOf(finding("TimersList", 0.99)))).toBeNull();
  });

  it("has nothing to say without timers or without a diff", () => {
    expect(pendingTimerBytes(diffOf(finding("Map", 20)))).toBeNull();
    expect(pendingTimerBytes(diffOf())).toBeNull();
    expect(pendingTimerBytes(null)).toBeNull();
  });
});

describe("the pending timers note", () => {
  const NOTE = "156.3 MB held by timers that had not fired yet";

  const reportWith = (diff: HeapDiff | null) => {
    const report = makeRunReport();
    const route = report.routes.find((entry) => entry.route === "/leaky");
    if (route?.status !== "measured") throw new Error("fixture broken");
    route.diff = diff;
    route.attribution = null;
    return { report, route };
  };

  it("tells a timeout from an interval", () => {
    expect(pendingTimersText(MEASURED)).toBe(
      `${NOTE}. A setTimeout releases it when it fires or is cleared; a setInterval only when it is cleared`
    );
  });

  it("is in every report, next to the verdict it explains", () => {
    const { report, route } = reportWith(MEASURED);
    expect(formatReport(report)).toContain(`      note: ${NOTE}`);
    expect(formatReport(report)).toMatch(/✖ \/leaky\s+leak/);
    expect(formatMarkdown(report)).toContain(`- \`/leaky\`: ${NOTE}`);
    expect(renderIssueMarkdown(route, report)).toContain(`**Pending timers:** ${NOTE}`);
  });

  it("is absent when something else grew", () => {
    const { report, route } = reportWith(diffOf(finding("Map", 20)));
    for (const output of [formatReport(report), formatMarkdown(report), renderIssueMarkdown(route, report)]) {
      expect(output).not.toContain("had not fired");
      expect(output).not.toContain("Pending timers");
    }
  });
});
