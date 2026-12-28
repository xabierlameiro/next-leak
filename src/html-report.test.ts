import { describe, expect, it } from "vitest";
import { renderHtmlReport } from "./html-report.js";
import { makeRunReport, wrappedStoreFindings } from "./run-report.fixture.js";

const MB = 1024 * 1024;

describe("renderHtmlReport", () => {
  const html = renderHtmlReport(makeRunReport());

  it("renders one curve per measured route with verdict badges", () => {
    expect(html).toContain("<polyline");
    expect((html.match(/<svg /g) ?? [])).toHaveLength(2);
    expect(html).toContain(">leak</span>");
    expect(html).toContain(">stable</span>");
    expect(html).toContain("29.4 → 31.5 → 32.3 → 32.1 MB");
  });

  it("includes environment, findings ownership, and non-measured routes", () => {
    expect(html).toContain("node v24.15.0");
    expect(html).toContain("next 16.0.1");
    expect(html).toContain("app: src/app/leaky/page.tsx");
    expect(html).toContain("/products/[id]");
    expect(html).toContain("route exploded under load");
  });

  it("loads no external resources (offline-renderable)", () => {
    expect(html).not.toMatch(/<script[\s>]/i);
    expect(html).not.toMatch(/<link[\s>]/);
    expect(html).not.toMatch(/src="http/);
    expect(html).not.toMatch(/url\(/);
  });

  it("escapes HTML in report-controlled strings", () => {
    const report = makeRunReport();
    report.routes.push({ route: "/<script>", status: "skipped", reason: "x<y" });
    const output = renderHtmlReport(report);
    expect(output).toContain("/&lt;script&gt;");
    expect(output).not.toContain("<script>");
  });
});

// The HTML report carried the most surviving mutants: wrong numbers or a
// dropped route would have shipped unnoticed.
describe("renderHtmlReport fidelity", () => {
  it("plots one point per sample and scales the axis to the data", () => {
    const html = renderHtmlReport(makeRunReport());
    const firstSvg = html.slice(html.indexOf("<svg "), html.indexOf("</svg>"));
    expect((firstSvg.match(/<circle /g) ?? [])).toHaveLength(4);
    expect(firstSvg).toContain("32.3 MB"); // max of the healthy route
    expect(firstSvg).toContain("29.4 MB"); // min of the healthy route
  });

  it("shows the growth rate and finding sizes with two decimals", () => {
    const html = renderHtmlReport(makeRunReport());
    expect(html).toContain("0.54 MB/1000 req");
    expect(html).toContain("1.65 MB");
  });

  it("renders a row per finding with its owner", () => {
    const html = renderHtmlReport(makeRunReport());
    expect(html).toContain("<td>grown</td>");
    expect(html).toContain("app: src/app/leaky/page.tsx");
  });

  it("keeps skipped and failed sections separate", () => {
    const html = renderHtmlReport(makeRunReport());
    expect(html.indexOf("<h2>Skipped</h2>")).toBeGreaterThan(0);
    expect(html.indexOf("<h2>Failed</h2>")).toBeGreaterThan(html.indexOf("<h2>Skipped</h2>"));
  });

  it("omits empty sections entirely", () => {
    const report = makeRunReport();
    report.routes = report.routes.filter((route) => route.status === "measured");
    const html = renderHtmlReport(report);
    expect(html).not.toContain("Skipped");
    expect(html).not.toContain("Failed");
  });

  it("survives a single-sample route without dividing by zero", () => {
    const report = makeRunReport();
    const healthy = report.routes[0];
    if (healthy?.status !== "measured") throw new Error("fixture broken");
    healthy.samples = [10 * 1024 * 1024];
    const html = renderHtmlReport(report);
    expect(html).toContain("<polyline");
    expect(html).not.toContain("NaN");
  });
});

// Closing the arithmetic and fallback survivors: wrong coordinates draw a
// wrong curve, and fallback labels are what a reader sees when attribution
// or findings are absent.
describe("renderHtmlReport exact geometry and fallbacks", () => {
  it("plots the polyline at the exact computed coordinates", () => {
    const html = renderHtmlReport(makeRunReport());
    const points = /points="([^"]+)"/.exec(html)?.[1];
    // 320×96 viewBox, 8px padding, y inverted and scaled to [min,max].
    expect(points).toBe("8.0,88.0 109.3,30.1 210.7,8.0 312.0,13.5");
  });

  it("labels the axis with the route's own max and min", () => {
    const html = renderHtmlReport(makeRunReport());
    const labels = html.match(/class="axis">([^<]+)</g) ?? [];
    expect(labels[0]).toContain("32.3 MB");
    expect(labels[1]).toContain("29.4 MB");
  });

  it("places a circle at every sample coordinate", () => {
    const html = renderHtmlReport(makeRunReport());
    expect(html).toContain('<circle cx="8.0" cy="88.0"');
    expect(html).toContain('<circle cx="312.0" cy="13.5"');
  });

  it("falls back to an em dash when a finding has no owner", () => {
    const report = makeRunReport();
    const leaky = report.routes[1];
    if (leaky?.status !== "measured") throw new Error("fixture broken");
    leaky.attribution = null;
    const html = renderHtmlReport(report);
    expect(html).toContain("<td>—</td>");
  });

  it("shows the package name for dependency-owned findings", () => {
    const report = makeRunReport();
    const leaky = report.routes[1];
    if (leaky?.status !== "measured") throw new Error("fixture broken");
    leaky.attribution = {
      findings: [{ owner: "dependency", source: null, packageName: "heavy-lib" }],
      route: { owner: "dependency", source: null, packageName: "heavy-lib", dominance: 1 },
    };
    expect(renderHtmlReport(report)).toContain("dependency (heavy-lib)");
  });

  it("renders measured routes only in the chart area", () => {
    const report = makeRunReport();
    report.routes = [{ route: "/x", status: "skipped", reason: "why" }];
    const html = renderHtmlReport(report);
    expect(html).not.toContain("<svg ");
    expect(html).toContain("why");
  });

  it("uses distinct verdict colours", () => {
    const html = renderHtmlReport(makeRunReport());
    expect(html).toContain("background:#27ae60"); // stable
    expect(html).toContain("background:#c0392b"); // leak
  });
});

describe("renderHtmlReport axis placement", () => {
  it("keeps the lower axis label inside the viewBox", () => {
    const html = renderHtmlReport(makeRunReport());
    // height is 96; the label sits at height-1 so it never clips outside.
    expect(html).toContain('y="95" class="axis"');
    expect(html).not.toContain('y="97"');
  });

  it("caps the findings table at six rows", () => {
    const report = makeRunReport();
    const leaky = report.routes[1];
    if (leaky?.status !== "measured" || leaky.diff === null) throw new Error("fixture broken");
    const base = leaky.diff.grownNodes[0];
    if (base === undefined) throw new Error("fixture broken");
    leaky.diff.grownNodes = Array.from({ length: 9 }, (_, index) => ({ ...base, name: `N${index}` }));
    const html = renderHtmlReport(report);
    expect((html.match(/<tr><td>grown<\/td>/g) ?? [])).toHaveLength(6);
    expect(html).not.toContain("N7");
  });
});

describe("renderHtmlReport findings that stand for several objects", () => {
  it("says how many", () => {
    const report = makeRunReport();
    const leaky = report.routes[1];
    if (leaky?.status !== "measured" || leaky.diff === null) throw new Error("fixture broken");
    const base = leaky.diff.grownNodes[0];
    if (base === undefined) throw new Error("fixture broken");
    leaky.diff.grownNodes = [{ ...base, alike: { count: 159, largestBytes: 1024 } }];
    expect(renderHtmlReport(report)).toContain("<td>1.65 MB in 159 objects</td>");
  });
});

describe("renderHtmlReport peaks", () => {
  it("tabulates the peak of every class per cycle", () => {
    const html = renderHtmlReport(makeRunReport());
    expect(html).toContain("<th>peak during</th>");
    expect(html).toContain("<td>180.0 MB</td>"); // rss peak of the fixture
  });

  it("adds the warning only when the peak is far from what is retained", () => {
    expect(renderHtmlReport(makeRunReport())).not.toContain("Peak pressure");

    const report = makeRunReport();
    report.parameters = { ...report.parameters, maxOldSpaceMb: 6144 };
    const healthy = report.routes[0];
    if (healthy?.status !== "measured") throw new Error("fixture broken");
    healthy.peaks = [
      {
        phase: "cycle 1",
        heapUsed: 3100 * 1024 * 1024,
        external: 3600 * 1024 * 1024,
        arrayBuffers: 3500 * 1024 * 1024,
        rss: 3800 * 1024 * 1024,
        polls: 60,
      },
    ];
    expect(renderHtmlReport(report)).toContain("Peak pressure");
  });

  it("degrades to silence for a run recorded before peaks existed", () => {
    const report = makeRunReport();
    const healthy = report.routes[0];
    if (healthy?.status !== "measured") throw new Error("fixture broken");
    // Exactly what an older run.json deserialises to.
    (healthy as { peaks?: unknown }).peaks = undefined;
    const html = renderHtmlReport(report);
    expect(html).not.toContain("Peak pressure");
    expect(html).toContain("<polyline");
  });
});

// An empty findings table reads as "nothing grew". It has to stop reading that
// way when the diff never ran, which is what happens on the largest leaks.
describe("renderHtmlReport attribution gap", () => {
  const withGap = (gap: unknown) => {
    const run = makeRunReport();
    const leaky = run.routes[1];
    if (leaky?.status !== "measured") throw new Error("fixture broken");
    leaky.diff = null;
    leaky.attributionGap = gap as never;
    return renderHtmlReport(run);
  };

  it("says why a measured route has no findings table, escaping the detail", () => {
    const html = withGap({
      reason: "snapshot-unreadable",
      detail: "heap snapshot parses 1225 MB of its 1674 MB <limit>",
    });
    expect(html).toContain("No attribution: the heap snapshots could not be read");
    expect(html).toContain("heap snapshot parses 1225 MB of its 1674 MB &lt;limit&gt;");
  });

  it("names a snapshot that was never taken as its own cause", () => {
    const html = withGap({ reason: "snapshot-unavailable", detail: "the process exited first" });
    expect(html).toContain("No attribution: the final heap snapshot was never taken");
  });

  it("stays silent when a route simply had nothing above the thresholds", () => {
    const run = makeRunReport();
    const leaky = run.routes[1];
    if (leaky?.status !== "measured") throw new Error("fixture broken");
    leaky.diff = null;
    expect(renderHtmlReport(run)).not.toContain("No attribution:");
  });
});

describe("renderHtmlReport confidence", () => {
  const withConfidence = (confidence: unknown) => {
    const run = makeRunReport();
    const leaky = run.routes[1];
    if (leaky?.status !== "measured") throw new Error("fixture broken");
    leaky.confidence = confidence as never;
    return renderHtmlReport(run);
  };

  it("shows no warning block for a clean measurement", () => {
    expect(renderHtmlReport(makeRunReport())).not.toContain('class="warn"');
  });

  it("renders each warning, escaping its text", () => {
    const html = withConfidence({
      level: "low",
      warnings: [{ code: "unsettled", detail: "heap moved on <cycle 2>" }],
    });
    expect(html).toContain('<li>heap moved on &lt;cycle 2&gt;</li>');
  });

  it("badges the withdrawn verdict and states what was measured", () => {
    const html = withConfidence({
      level: "low",
      warnings: [],
      supersededVerdict: "inconclusive",
    });
    expect(html).toContain(">inconclusive</span>");
    expect(html).toContain(
      "Measured <strong>leak</strong>, withdrawn: the run did not observe " +
        "what that verdict needs."
    );
  });

  it("drops that badge when repetitions are what withdrew the verdict", () => {
    // The sentence describes the audit. A disagreement is the opposite case —
    // the run observed what it needed — and the warning below says so already.
    const html = withConfidence({
      level: "low",
      warnings: [
        { code: "repetitions-disagree", detail: "3 repetitions disagreed (leak, stable)" },
      ],
      supersededVerdict: "inconclusive",
    });
    expect(html).not.toContain("withdrawn");
    // Nothing at all is emitted in that slot, not merely a different sentence:
    // the curve line and the warning list have to end up adjacent.
    expect(html).toContain(`MB/1000 req</p><ul class="warn">`);
    expect(html).toContain("<li>3 repetitions disagreed (leak, stable)</li>");
    expect(html).toContain(">inconclusive</span>");
  });
});

// A verdict that only exists on the page as a missing row is a verdict lost:
// the status filters are `filter` calls, so a new variant disappears silently
// rather than failing to compile.
describe("a route that ran out of heap", () => {
  const withDeath = () => {
    const report = makeRunReport();
    report.routes = [
      ...report.routes,
      {
        route: "/heavy",
        status: "died-of-heap",
        requestPath: "/heavy",
        reason: "the measured process ran out of heap and was killed by V8 mid-run",
        memorySamples: [
          { gcExposed: true, heapUsed: 180 * MB, rss: 400 * MB, external: 0, arrayBuffers: 0 },
          { gcExposed: true, heapUsed: 460 * MB, rss: 900 * MB, external: 0, arrayBuffers: 0 },
        ],
        peaks: [],
        cyclesCompleted: 1,
        cyclesRequested: 4,
        requestsPerCycle: 400,
      },
    ];
    return report;
  };

  it("shows a route killed for memory the same way, with its own cause", () => {
    const report = withDeath();
    report.routes = report.routes.map((route) =>
      route.status === "died-of-heap" ? { ...route, status: "died-of-memory" as const } : route
    );
    const html = renderHtmlReport(report);
    expect(html).toContain("Killed by the system's out-of-memory killer after 1 of 4 cycles");
  });

  it("shows it as a leak rather than dropping it from the page", () => {
    const html = renderHtmlReport(withDeath());

    expect(html).toContain("/heavy");
    expect(html).toContain(">leak<");
  });

  it("gives the cycles it survived and the readings before the death", () => {
    const html = renderHtmlReport(withDeath());

    expect(html).toContain("Ran out of heap after 1 of 4 cycles");
    expect(html).toContain("180.0 MB");
    expect(html).toContain("460.0 MB");
  });

  it("carries the reason the process died", () => {
    expect(renderHtmlReport(withDeath())).toContain("killed by V8 mid-run");
  });
});

// The report sets its own text colour, so it has to set its own background:
// inheriting the browser's leaves #222 text on a dark page, which is what a
// reader on a dark-mode machine actually got.
describe("readability", () => {
  it("paints its own background rather than inheriting the browser's", () => {
    const html = renderHtmlReport(makeRunReport());
    const bodyRule = /body\{[^}]*\}/.exec(html)?.[0] ?? "";

    expect(bodyRule).toContain("color:#222");
    expect(bodyRule).toContain("background:#fff");
  });
});

const withWrappedStore = () => {
  const report = makeRunReport();
  const route = report.routes.find((entry) => entry.route === "/leaky");
  if (route?.status !== "measured") throw new Error("fixture broken");
  Object.assign(route, wrappedStoreFindings());
  return { report, route };
};

describe("findings that wrap one another", () => {
  it("lists the store first, with its owner and what was folded into it", () => {
    const html = renderHtmlReport(withWrappedStore().report);

    expect(html).toContain("<td>LRUCache · 3 findings around it hold the same bytes</td>");
    expect(html).toContain("next (default use cache handler)");
    expect(html).not.toContain("<td>global</td>");
  });
});

const withNodeComparison = () => {
  const report = makeRunReport();
  report.environment = {
    ...report.environment,
    nodeVersion: "v22.23.5",
    comparedNodeVersions: ["v22.23.5", "v24.22.3"],
  };
  const route = report.routes.find((entry) => entry.route === "/leaky");
  if (route?.status !== "measured") throw new Error("fixture broken");
  route.nodeVersions = [
    { version: "v22.23.5", status: "measured", verdict: "leak", growthPer1000Requests: 0.54 * 1024 * 1024, heldBytes: 747.5 * 1024 * 1024 },
    { version: "v24.22.3", status: "measured", verdict: "stable", growthPer1000Requests: 0, heldBytes: 48 * 1024 * 1024 },
  ];
  return { report, route };
};

describe("a route measured on several Node versions", () => {
  it("shows the comparison and every version in the header", () => {
    const html = renderHtmlReport(withNodeComparison().report);

    expect(html).toContain("by Node version: v22.23.5 leak, holds 747.5 MB · v24.22.3 stable, holds 48.0 MB — the versions differ");
    expect(html).toContain("node v22.23.5 vs v24.22.3");
  });
});

describe("a run on next dev", () => {
  it("names next dev in the title and explains the missing owners", () => {
    const html = renderHtmlReport({ ...makeRunReport(), server: "dev" });

    expect(html).toContain("<h1>next-leak report · next dev</h1>");
    expect(html).toContain("owners come from the sourcemaps of the dev server");
  });

  it("leaves a server run's title alone", () => {
    expect(renderHtmlReport(makeRunReport())).toContain("<h1>next-leak report</h1>");
  });
});

describe("culprit shared across routes", () => {
  it("is called out once, escaped", () => {
    const base = makeRunReport();
    const leaky = base.routes.find((route) => route.route === "/leaky");
    if (leaky === undefined) throw new Error("fixture should have /leaky");
    const output = renderHtmlReport({
      ...base,
      routes: [...base.routes, { ...leaky, route: "/other" }],
      proxy: { runtime: "edge", matchers: ["/<x>"] },
    });
    expect(output).toContain('<p class="warn">src/app/leaky/page.tsx (your code) is the culprit on 2 routes (/leaky, /other)');
    expect(output).toContain("matching /&lt;x&gt;");
  });
});

describe("renderHtmlReport routes without a measurement", () => {
  it("lists not-exercised routes, which it left out before", () => {
    const report = makeRunReport();
    report.routes.push({ route: "/isr", status: "not-exercised", reason: "no revalidation driven" });
    const html = renderHtmlReport(report);
    expect(html).toContain("<h2>Not exercised</h2>");
    expect(html).toContain("<code>/isr</code> — no revalidation driven");
  });

  it("lists not-selected routes and escapes them", () => {
    const report = makeRunReport();
    report.routes.push({ route: "/<b>", status: "not-selected", reason: "budget <over>" });
    const html = renderHtmlReport(report);
    expect(html).toContain("<h2>Not selected</h2>");
    expect(html).toContain("<code>/&lt;b&gt;</code> — budget &lt;over&gt;");
  });

  it("adds neither list when every route was reached", () => {
    const html = renderHtmlReport(makeRunReport());
    expect(html).not.toContain("Not selected");
    expect(html).not.toContain("Not exercised");
  });

  it("shows why a verdict is unconfirmed", () => {
    const report = makeRunReport();
    const route = report.routes.find((entry) => entry.status === "measured");
    if (route?.status !== "measured") throw new Error("fixture should measure a route");
    route.unconfirmed = "repetition 2 did not run";
    expect(renderHtmlReport(report)).toContain("unconfirmed: repetition 2 did not run");
  });
});

describe("the regime of the run", () => {
  it("names the early disconnects and the custom server", () => {
    const run = makeRunReport();
    const plain = renderHtmlReport(run);
    expect(plain).not.toContain("load requests cut");
    expect(plain).not.toContain("own server");
    const html = renderHtmlReport({
      ...run,
      customServer: "<srv>.js",
      routes: run.routes.map((route) =>
        route.status === "measured" ? { ...route, abandon: { afterMs: 50, from: "first-byte" as const } } : route
      ),
    });
    expect(html).toContain("load requests cut 50ms after the first byte, so the cut lands mid-stream");
    expect(html).toContain("measured on the app's own server: <code>&lt;srv&gt;.js</code>");
  });
});
