import { describe, expect, it } from "vitest";
import { formatMarkdown, headline } from "./markdown-report.js";
import { makeRunReport } from "./run-report.fixture.js";
import type { RouteReport, RunReport } from "./run-types.js";

const leaky = (report: RunReport): Extract<RouteReport, { status: "measured" }> => {
  const route = report.routes.find((entry) => entry.route === "/leaky");
  if (route?.status !== "measured") throw new Error("fixture should measure /leaky");
  return route;
};

describe("formatMarkdown known causes in range", () => {
  it("lists them linked to their issue, and nothing when empty", () => {
    const report: RunReport = {
      ...makeRunReport(),
      knownCausesInRange: [
        {
          id: "x",
          issue: "https://github.com/vercel/next.js/issues/97938",
          title: "composites",
          trigger: "`use cache`",
          fixedIn: "16.3.5",
        },
      ],
    };
    expect(formatMarkdown(report)).toContain(
      "- [#97938](https://github.com/vercel/next.js/issues/97938) composites — `use cache`; fixed in 16.3.5"
    );
    expect(formatMarkdown(report)).toContain("is in the range of known causes this run did not observe:");
    expect(formatMarkdown(makeRunReport())).not.toContain("known causes this run did not observe");
  });
});

describe("formatMarkdown", () => {
  const base = makeRunReport();
  const output = formatMarkdown(base);

  it("gives one row per route with a verdict", () => {
    expect(output.split("\n")[0]).toMatch(/^### <img src="https:\/\/raw\.githubusercontent\.com\/[^"]+\/docs\/logo\.svg" [^>]*> next-leak · ✖ 1 of 2 routes leaks$/);
    expect(output).toContain("| Route | Verdict | Growth | Heap after the last cycle | Culprit |");
    expect(output).toContain("| `/` | ✔ stable | +0.06 MB/1000 req | 32.1 MB |  |");
    expect(output).toMatch(/\| `\/leaky` \| ✖ leak \| \+0\.54 MB\/1000 req \| [\d.]+ MB \| src\/app\/leaky\/page\.tsx \(your code\) \|/);
  });

  it("lists known causes once, linked to their issue", () => {
    const line = "- Known cause (fixed upstream): [fetch retention](https://github.com/vercel/next.js/issues/90433)";
    const twice = formatMarkdown({ ...base, routes: [...base.routes, { ...leaky(base), route: "/other" }] });
    expect(output).toContain(line);
    expect(twice.split(line)).toHaveLength(2);
  });

  it("says when routes share a culprit", () => {
    const shared = formatMarkdown({ ...base, routes: [...base.routes, { ...leaky(base), route: "/other" }] });
    expect(shared).toContain("- src/app/leaky/page.tsx (your code) is the culprit on 2 routes (/leaky, /other)");
  });

  it("folds the routes without a verdict and closes with the regime", () => {
    expect(output).toContain("<details><summary>Routes without a verdict</summary>");
    expect(output).toMatch(/- `[^`]+` skipped: /);
    expect(output).toContain("4 cycles × 5000 requests · next 16.0.1 · node v24.15.0 · [next-leak](https://github.com/xabierlameiro/next-leak) 0.0.0</sub>");
    expect(formatMarkdown({ ...base, server: "dev" })).toContain("next 16.0.1 (next dev)");
  });

  it("reports a route that died as a leak", () => {
    const died = {
      route: "/big|route",
      status: "died-of-heap",
      reason: "out of heap",
      cyclesCompleted: 2,
      cyclesRequested: 4,
      requestsPerCycle: 5000,
      memorySamples: [{ gcExposed: true, heapUsed: 400 * 1024 * 1024, rss: 1, external: 1, arrayBuffers: 1 }],
    } as unknown as RouteReport;
    const text = formatMarkdown({ ...base, routes: [died] });
    expect(text).toContain("| `/big\\|route` | ✖ leak | ran out of heap after 2 of 4 cycles | 400.0 MB |  |");
    expect(text).not.toContain("<details>");
    const noSample = formatMarkdown({ ...base, routes: [{ ...died, status: "died-of-memory", memorySamples: [] } as RouteReport] });
    expect(noSample).toContain("| killed for memory after 2 of 4 cycles |  |  |");
  });

  it("says so when nothing produced a verdict", () => {
    const none = formatMarkdown({
      ...base,
      environment: { ...base.environment, nextVersion: null },
      routes: [{ route: "/x", status: "failed", reason: "500s\nunder load" }],
    });
    expect(none).toContain("No route produced a verdict.");
    expect(none).toContain("- `/x` failed: 500s under load");
    expect(none).toContain("next unknown");
  });

  it("leaves the culprit empty when the owner is not known", () => {
    const route = leaky(base);
    const unattributed = formatMarkdown({ ...base, routes: [{ ...route, attribution: null, signatures: [] }] });
    expect(unattributed).toMatch(/\| `\/leaky` \| ✖ leak \| [^|]+ \| [^|]+ \|  \|/);
    expect(unattributed).not.toContain("Known cause");
  });
});

describe("headline", () => {
  const base = makeRunReport();
  const route = leaky(base);
  const withVerdict = (name: string, verdict: string): RouteReport =>
    ({ ...route, route: name, trend: { ...route.trend, verdict }, confidence: { ...route.confidence, supersededVerdict: undefined } }) as unknown as RouteReport;
  const died = { route: "/d", status: "died-of-heap" } as unknown as RouteReport;

  it("counts the leaks, a death among them", () => {
    expect(headline({ routes: [withVerdict("/a", "leak"), withVerdict("/b", "leak"), withVerdict("/c", "stable")] })).toBe(
      "✖ 2 of 3 routes leak"
    );
    expect(headline({ routes: [died] })).toBe("✖ 1 of 1 route leaks");
  });

  it("says when nothing leaks, and counts each verdict when some are not stable", () => {
    expect(headline({ routes: [withVerdict("/a", "stable")] })).toBe("✔ no leak in 1 route");
    expect(headline({ routes: [withVerdict("/a", "stable"), withVerdict("/b", "saturating")] })).toBe(
      "no leak · 1 stable, 1 saturating"
    );
    expect(
      headline({
        routes: [withVerdict("/a", "inconclusive"), withVerdict("/b", "pressure"), withVerdict("/c", "saturating"), withVerdict("/d", "saturating")],
      })
    ).toBe("no leak · 2 saturating, 1 pressure, 1 inconclusive");
  });

  it("has nothing to say without a verdict", () => {
    expect(headline({ routes: [{ route: "/x", status: "failed", reason: "500" }] })).toBe("no verdict");
  });
});

describe("routes not selected", () => {
  const notSelected = (count: number): RouteReport[] =>
    Array.from({ length: count }, (_, index) => ({
      route: `/page-${index}`,
      status: "not-selected" as const,
      reason: "time budget ended",
      ...(index === 0 && { tier: "history" as const }),
    }));

  it("is unchanged when every route was reached", () => {
    expect(formatMarkdown(makeRunReport())).not.toContain("not selected");
  });

  it("lists them apart from the routes without a verdict, with the shared coverage line", () => {
    const base = makeRunReport();
    const output = formatMarkdown({ ...base, routes: [...base.routes, ...notSelected(2)] });
    expect(output).toContain("<details><summary>Routes not selected (2)</summary>");
    expect(output).toContain("- `/page-0` (history): time budget ended");
    expect(output).toContain("- `/page-1`: time budget ended");
    const without = output.split("Routes without a verdict")[1]?.split("</details>")[0] ?? "";
    expect(without).not.toContain("/page-");
    expect(output).toContain("2 not selected (budget): --all measures them");
  });

  it("caps the list at 50", () => {
    const base = makeRunReport();
    const output = formatMarkdown({ ...base, routes: [...base.routes, ...notSelected(60)] });
    expect(output).toContain("(60)</summary>");
    expect(output).toContain("- `/page-49`");
    expect(output).not.toContain("- `/page-50`");
    expect(output).toContain("- … and 10 more");
  });

  it("shows the reason an unconfirmed verdict is unconfirmed", () => {
    const base = makeRunReport();
    leaky(base).unconfirmed = "repetition 2 did not run";
    expect(formatMarkdown(base)).toContain("✖ leak unconfirmed: repetition 2 did not run");
  });
});
