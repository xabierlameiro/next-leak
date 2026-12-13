import { describe, expect, it } from "vitest";
import { compareRuns, compareWithFile, comparisonLines, describeChange } from "./compare.js";
import { formatMarkdown } from "./markdown-report.js";
import { makeRunReport } from "./run-report.fixture.js";
import type { RouteReport } from "./run-types.js";

const MB = 1024 * 1024;
const report = makeRunReport();
const parameters = { cycles: 4, loadRequests: 5000 };
const measured = (route: string, verdict: string, growth = 0.1 * MB, superseded?: string) => ({
  route,
  status: "measured",
  growthPer1000Requests: growth,
  trend: { verdict },
  ...(superseded !== undefined && { confidence: { supersededVerdict: superseded } }),
});
const base = (...routes: object[]) => ({ parameters, routes }) as Parameters<typeof compareRuns>[1];

describe("compareRuns", () => {
  it("says which routes got worse, better or stayed", () => {
    const comparison = compareRuns(report, base(measured("/", "leak", 2 * MB), measured("/leaky", "stable", 0.05 * MB)));
    if (!comparison.comparable) throw new Error("expected a comparison");
    expect(comparison.changes).toEqual([
      { route: "/", verdict: "stable", baseVerdict: "leak", baseGrowth: 2 * MB, change: "improved" },
      { route: "/leaky", verdict: "leak", baseVerdict: "stable", baseGrowth: 0.05 * MB, change: "regressed" },
    ]);
    const same = compareRuns(report, base(measured("/", "stable"), measured("/leaky", "leak", 0.5 * MB)));
    expect(same.comparable && same.changes.map((change) => change.change)).toEqual(["same", "same"]);
  });

  it("reads the base verdict as reported: superseded, or a death as a leak", () => {
    const comparison = compareRuns(
      report,
      base(measured("/", "leak", 0, "stable"), { route: "/leaky", status: "died-of-heap" })
    );
    expect(comparison.comparable && comparison.changes.map((change) => [change.baseVerdict, change.change])).toEqual([
      ["stable", "same"],
      ["leak", "same"],
    ]);
  });

  it("marks a route the base did not measure as new", () => {
    const comparison = compareRuns(report, base({ route: "/leaky", status: "skipped" }, { route: "/", status: "measured" }));
    expect(comparison.comparable && comparison.changes).toEqual([
      { route: "/", verdict: "stable", baseVerdict: null, baseGrowth: null, change: "new" },
      { route: "/leaky", verdict: "leak", baseVerdict: null, baseGrowth: null, change: "new" },
    ]);
  });

  it("counts a route that died in this run as a leak", () => {
    const died = { route: "/x", status: "died-of-memory" } as unknown as RouteReport;
    const comparison = compareRuns({ parameters: report.parameters, routes: [died] }, base(measured("/x", "saturating")));
    expect(comparison.comparable && comparison.changes[0]).toMatchObject({ verdict: "leak", change: "regressed" });
  });

  it("refuses to compare runs under different load", () => {
    expect(compareRuns(report, { parameters: { cycles: 4, loadRequests: 300 }, routes: [] })).toEqual({
      comparable: false,
      reason: "the base run used 4 cycles × 300 requests and this one 4 × 5000",
    });
    expect(compareRuns(report, { parameters: { cycles: 8, loadRequests: 5000 }, routes: [] }).comparable).toBe(false);
  });

  it("calls the same verdict on much more growth what it is", () => {
    // The fixture's /leaky grows 0.54 MB per 1000 requests against a 0.05 gate.
    const change = (baseGrowth: number, verdict = "leak") => {
      const comparison = compareRuns(report, base(measured("/", "stable", 0), measured("/leaky", verdict, baseGrowth)));
      return comparison.comparable && comparison.changes.map((entry) => entry.change);
    };
    expect(change(0.1 * MB)).toEqual(["same", "grew"]);
    expect(change(-0.2 * MB)).toEqual(["same", "grew"]);
    // Not doubled, or doubled within the gate: the same leak.
    expect(change(0.4 * MB)).toEqual(["same", "same"]);
    expect(change(0.5 * MB)).toEqual(["same", "same"]);
    const grown = compareRuns(report, base(measured("/leaky", "leak", 0.1 * MB)));
    expect(comparisonLines(grown)).toEqual([
      "against the base run:",
      "  /leaky  leak — same verdict, growing faster: was +0.10 MB/1000 req",
    ]);
  });

  it("does not call stable against saturating a change while the growth stays within the gate", () => {
    // The report has / stable at 0.06 MB per 1000 requests; the gate is 0.05.
    const flip = compareRuns(report, base(measured("/", "saturating", 0.09 * MB), measured("/leaky", "leak", 0.5 * MB)));
    if (!flip.comparable) throw new Error("expected a comparison");
    expect(flip.changes[0]).toMatchObject({ verdict: "stable", baseVerdict: "saturating", change: "same" });
    expect(describeChange(flip.changes[0]!)).toBe("no change: was saturating (+0.09 MB/1000 req), within the noise of one run");
    expect(comparisonLines(flip)).toEqual(["against the base run: no route changed its verdict"]);

    const emptied = compareRuns(report, base(measured("/", "saturating", 0.2 * MB)));
    expect(emptied.comparable && emptied.changes[0]?.change).toBe("improved");
    const pressure = compareRuns(report, base(measured("/", "pressure", 0.06 * MB)));
    expect(pressure.comparable && pressure.changes[0]?.change).toBe("improved");
  });

  it("refuses a base from another Node major or another next-leak", () => {
    const withEnvironment = (environment: object) =>
      compareRuns(report, { parameters, routes: [], environment } as Parameters<typeof compareRuns>[1]);
    expect(withEnvironment({ nodeVersion: "v22.23.5", nextLeakVersion: "0.0.0" })).toEqual({
      comparable: false,
      reason: "the base run was measured on Node v22.23.5 and this one on v24.15.0",
    });
    expect(withEnvironment({ nodeVersion: "v24.22.3", nextLeakVersion: "0.21.0" })).toEqual({
      comparable: false,
      reason: "the base run was judged by next-leak 0.21.0 and this one by 0.0.0; a run on the base branch renews it",
    });
    // Another patch of the same Node, or a base that does not say: compared.
    expect(withEnvironment({ nodeVersion: "v24.22.3", nextLeakVersion: "0.0.0" }).comparable).toBe(true);
    expect(withEnvironment({}).comparable).toBe(true);
  });
});

describe("compareWithFile", () => {
  it("compares with a run.json on disk", async () => {
    const file = JSON.stringify(base(measured("/leaky", "stable")));
    const comparison = await compareWithFile(report, "/base/run.json", async () => file);
    expect(comparison.comparable && comparison.changes.find((change) => change.route === "/leaky")?.change).toBe("regressed");
  });

  it("explains a file it cannot use instead of throwing", async () => {
    expect(await compareWithFile(report, "/x.json", async () => "{}")).toEqual({
      comparable: false,
      reason: "/x.json is not a run.json",
    });
    const missing = await compareWithFile(report, "/x.json", async () => {
      throw new Error("ENOENT");
    });
    expect(missing).toEqual({ comparable: false, reason: "could not read /x.json: ENOENT" });
    const odd = await compareWithFile(report, "/x.json", async () => {
      throw "nope"; // eslint-disable-line @typescript-eslint/only-throw-error
    });
    expect(odd).toEqual({ comparable: false, reason: "could not read /x.json: nope" });
    expect((await compareWithFile(report, "/nonexistent-next-leak/run.json")).comparable).toBe(false);
  });
});

describe("describing a comparison", () => {
  const change = { route: "/a", verdict: "leak" as const, baseVerdict: "stable" as const, baseGrowth: 0.05 * MB };

  it("puts each change in a few words", () => {
    expect(describeChange({ ...change, change: "regressed" })).toBe("worse: was stable (+0.05 MB/1000 req)");
    expect(describeChange({ ...change, verdict: "stable", baseVerdict: "leak", baseGrowth: -MB, change: "improved" })).toBe(
      "better: was leak (-1.00 MB/1000 req)"
    );
    expect(describeChange({ ...change, baseVerdict: "leak", baseGrowth: null, change: "same" })).toBe("same verdict");
    expect(describeChange({ ...change, baseVerdict: null, baseGrowth: null, change: "new" })).toBe("not in the base run");
  });

  it("lists only the routes that moved", () => {
    const comparison = compareRuns(report, base(measured("/", "stable"), measured("/leaky", "stable", 0.05 * MB)));
    expect(comparisonLines(comparison)).toEqual([
      "against the base run:",
      "  /leaky  leak — worse: was stable (+0.05 MB/1000 req)",
    ]);
    expect(comparisonLines(compareRuns(report, base(measured("/", "stable"), measured("/leaky", "leak", 0.5 * MB))))).toEqual([
      "against the base run: no route changed its verdict",
    ]);
    expect(comparisonLines({ comparable: false, reason: "x" })).toEqual(["not compared with the base run: x"]);
  });
});

describe("formatMarkdown with a comparison", () => {
  it("adds a column saying what changed", () => {
    const text = formatMarkdown(report, compareRuns(report, base(measured("/leaky", "stable", 0.05 * MB))));
    expect(text).toContain("| Route | Verdict | Growth | Heap after the last cycle | Culprit | Against the base run |");
    expect(text).toContain("| --- | --- | --- | --- | --- | --- |");
    expect(text).toMatch(/\| `\/leaky` \| ✖ leak .* \| worse: was stable \(\+0\.05 MB\/1000 req\) \|/);
    expect(text).toMatch(/\| `\/` \| ✔ stable .* \| not in the base run \|/);
  });

  it("says why when the runs cannot be compared, and keeps the plain table", () => {
    const text = formatMarkdown(report, { comparable: false, reason: "different load" });
    expect(text).toContain("- Not compared with the base run: different load");
    expect(text).not.toContain("Against the base run");
  });
});

describe("routes not selected in one of the runs", () => {
  const notSelected = (route: string) => ({ route, status: "not-selected", reason: "budget" });
  const current = (...routes: object[]) => ({ ...report, routes: routes as RouteReport[] });

  it("neither compares nor calls new a route the base did not select", () => {
    const comparison = compareRuns(report, base(notSelected("/leaky"), measured("/", "stable")));
    if (!comparison.comparable) throw new Error("expected a comparison");
    expect(comparison.changes.map((change) => change.route)).toEqual(["/"]);
    expect(comparison.notCompared).toEqual(["/leaky"]);
  });

  it("does not compare a route this run did not select", () => {
    const comparison = compareRuns(current(notSelected("/leaky")), base(measured("/leaky", "stable")));
    if (!comparison.comparable) throw new Error("expected a comparison");
    expect(comparison.changes).toEqual([]);
    expect(comparison.notCompared).toEqual(["/leaky"]);
  });

  it("keeps a route absent from the base as new, and leaves the field out when nothing was skipped", () => {
    const comparison = compareRuns(report, base(measured("/", "stable")));
    if (!comparison.comparable) throw new Error("expected a comparison");
    expect(comparison.changes.find((change) => change.route === "/leaky")?.change).toBe("new");
    expect("notCompared" in comparison).toBe(false);
  });

  it("counts each route once and says so in one line", () => {
    const comparison = compareRuns(
      current(notSelected("/a"), notSelected("/b"), { ...report.routes[0], route: "/c" }),
      base(notSelected("/a"), measured("/b", "stable"), notSelected("/c"))
    );
    expect(comparisonLines(comparison)).toEqual([
      "against the base run: no route changed its verdict",
      "3 route(s) were not selected in one of the two runs and are not compared",
    ]);
  });

  it("adds no line when every route was compared", () => {
    const lines = comparisonLines(compareRuns(report, base(measured("/", "stable"))));
    expect(lines.some((line) => line.includes("not selected"))).toBe(false);
  });
});
