import { describe, expect, it } from "vitest";
import { renderIssueMarkdown } from "./issue-report.js";
import type { MeasuredRoute } from "./runner.js";
import { makeRunReport, wrappedStoreFindings } from "./run-report.fixture.js";

function leakyRoute(): MeasuredRoute {
  const route = makeRunReport().routes.find(
    (candidate) => candidate.route === "/leaky" && candidate.status === "measured"
  );
  if (route?.status !== "measured") {
    throw new Error("fixture broken");
  }
  return route;
}

describe("renderIssueMarkdown", () => {
  it("follows the Next.js bug-template section order with full evidence", () => {
    const markdown = renderIssueMarkdown(leakyRoute(), makeRunReport());
    const sections = [
      "### Provide environment information",
      "### To Reproduce",
      "### Current vs. Expected behavior",
      "### Heap evidence",
      "### Verify it yourself",
    ];
    let cursor = -1;
    for (const section of sections) {
      const position = markdown.indexOf(section);
      expect(position, section).toBeGreaterThan(cursor);
      cursor = position;
    }
    expect(markdown).toContain("Next.js: 16.0.1");
    expect(markdown).toContain("npx next-leak <app-dir>");
    expect(markdown).toContain("warm-up 200 requests");
    expect(markdown).toContain("4 × [5000 requests at 100 connections → 30s idle");
    expect(markdown).toContain("29.1 → 30.5 → 33.6 → 35.9 MB");
    expect(markdown).toContain("0.54 MB per 1000 requests");
    expect(markdown).toContain("system / Context#object[.d]");
    expect(markdown).toContain("(historical) fetch retention");
    expect(markdown).toContain("baseline.heapsnapshot");
  });

  it("warns and blocks upstream filing when the leak is app-owned", () => {
    const markdown = renderIssueMarkdown(leakyRoute(), makeRunReport());
    expect(markdown).toContain("> [!WARNING]");
    expect(markdown).toContain("**your own code** (`src/app/leaky/page.tsx`)");
    expect(markdown).toContain("do **not** file this against Next.js");
  });

  it("reads as an upstream draft when the leak is framework-owned", () => {
    const route = leakyRoute();
    route.attribution = {
      findings: [{ owner: "framework", source: null, packageName: "next" }],
      route: { owner: "framework", source: null, packageName: "next", dominance: 1 },
    };
    const markdown = renderIssueMarkdown(route, makeRunReport());
    expect(markdown).not.toContain("> [!WARNING]");
    expect(markdown.startsWith("# Memory leak on route `/leaky`")).toBe(true);
  });
});

// The ISSUE draft is the artifact a Next.js maintainer reads. Weak assertions
// here (most of this file's mutants survived) would let a malformed public
// report ship unnoticed.
describe("renderIssueMarkdown fidelity", () => {
  it("states the exact measured curve, deltas and rate", () => {
    const markdown = renderIssueMarkdown(leakyRoute(), makeRunReport());
    expect(markdown).toContain("29.1 → 30.5 → 33.6 → 35.9 MB");
    expect(markdown).toContain("(per-cycle deltas +3.10, +2.30 MB)");
    expect(markdown).toContain("**0.54 MB per 1000 requests**");
  });

  it("echoes the actual ritual parameters used, not the defaults", () => {
    const report = makeRunReport();
    report.parameters = {
      warmupRequests: 50,
      loadRequests: 300,
      connections: 10,
      cycles: 5,
      idleMs: 7000,
      maxOldSpaceMb: 2048,
      minGrowthPerCycle: 256 * 1024,
    };
    const markdown = renderIssueMarkdown(leakyRoute(), report);
    expect(markdown).toContain("warm-up 50 requests");
    expect(markdown).toContain("5 × [300 requests at 10 connections → 7s idle");
    // The draft is pasted into someone else's tracker: the heap cap it quotes
    // has to be the one the run used, not a literal frozen in the template.
    expect(markdown).toContain("--max-old-space-size=2048");
    expect(markdown).toContain("at least 256 KiB");
  });

  it("reports the environment verbatim", () => {
    const markdown = renderIssueMarkdown(leakyRoute(), makeRunReport());
    expect(markdown).toContain("Node.js: v24.15.0");
    expect(markdown).toContain("OS: linux arm64 (Apple M3)");
    expect(markdown).toContain("Memory: 32 GB");
    expect(markdown).toContain("next-leak: 0.0.0");
  });

  it("prints the container memory limit when there is one", () => {
    const run = makeRunReport();
    expect(renderIssueMarkdown(leakyRoute(), run)).not.toContain("Memory limit");
    run.environment.memoryLimitBytes = 2048 * 1024 * 1024;
    expect(renderIssueMarkdown(leakyRoute(), run)).toContain(
      "Memory: 32 GB\nMemory limit: 2048 MB (container)\n"
    );
  });

  it("says how many objects a finding stands for", () => {
    const route = leakyRoute();
    const base = route.diff?.grownNodes[0];
    if (route.diff === null || base === undefined) throw new Error("fixture broken");
    route.diff.grownNodes = [{ ...base, alike: { count: 159, largestBytes: 1024 } }];
    expect(renderIssueMarkdown(route, makeRunReport())).toContain("1.65 MB in 159 objects retained");
  });

  it("lists findings with size, owner and retainer chain", () => {
    const markdown = renderIssueMarkdown(leakyRoute(), makeRunReport());
    expect(markdown).toContain("**grown** `[object] Array` 1.65 MB retained (app — `src/app/leaky/page.tsx`)");
    expect(markdown).toContain("retainers: `system / Context#object[.d] <- e#closure[.context]`");
  });

  it("names the requested path when it differs from the route template", () => {
    const route = leakyRoute();
    route.route = "/products/[id]";
    route.requestPath = "/products/42";
    const markdown = renderIssueMarkdown(route, makeRunReport());
    expect(markdown).toContain("# Memory leak on route `/products/[id]`");
    expect(markdown).toContain("against `/products/42`");
  });

  // Someone following the steps with a GET reaches another handler, sees a
  // flat curve and closes the issue as not reproducible.
  it("names the method in the reproduction when the route was not measured with GET", () => {
    const route = leakyRoute();
    route.route = "/api/items";
    route.requestPath = "/api/items";
    route.method = "POST";
    const markdown = renderIssueMarkdown(route, makeRunReport());
    expect(markdown).toContain("and runs, against `POST /api/items`:");
    expect(renderIssueMarkdown(leakyRoute(), makeRunReport())).toContain("and runs, against `/leaky`:");
  });

  it("says so explicitly when there are no findings above thresholds", () => {
    const route = leakyRoute();
    route.diff = { typeDeltas: [], grownNodes: [], newNodes: [] };
    expect(renderIssueMarkdown(route, makeRunReport())).toContain("(no findings above thresholds)");
  });

  it("names the dependency, not a file, when a package owns the leak", () => {
    const route = leakyRoute();
    route.attribution = {
      findings: [{ owner: "dependency", source: null, packageName: "heavy-lib" }],
      route: { owner: "dependency", source: null, packageName: "heavy-lib", dominance: 1 },
    };
    const markdown = renderIssueMarkdown(route, makeRunReport());
    expect(markdown).toContain("the dependency **`heavy-lib`**");
    expect(markdown).toContain("do **not** file this against Next.js");
  });
});

describe("renderIssueMarkdown fallbacks", () => {
  it("marks unresolved findings as unattributed", () => {
    const route = leakyRoute();
    route.attribution = null;
    const markdown = renderIssueMarkdown(route, makeRunReport());
    expect(markdown).toContain("(unattributed)");
    expect(markdown).not.toContain("> [!WARNING]");
  });

  it("says (none) when a finding has no retainer chain", () => {
    const route = leakyRoute();
    if (route.diff === null) throw new Error("fixture broken");
    const first = route.diff.grownNodes[0];
    if (first === undefined) throw new Error("fixture broken");
    route.diff.grownNodes = [{ ...first, retainerChain: "" }];
    expect(renderIssueMarkdown(route, makeRunReport())).toContain("retainers: `(none)`");
  });

  it("omits the known-cause block when no signature matched", () => {
    const route = leakyRoute();
    route.signatures = [];
    expect(renderIssueMarkdown(route, makeRunReport())).not.toContain("Matched known causes");
  });

  it("does not label a non-historical signature as historical", () => {
    const route = leakyRoute();
    route.signatures = [
      { id: "x", title: "live issue", cause: "c", issue: "https://github.com/vercel/next.js/issues/2", historical: false },
    ];
    const markdown = renderIssueMarkdown(route, makeRunReport());
    expect(markdown).toContain("- live issue");
    expect(markdown).not.toContain("(historical) live issue");
  });

  it("names the snapshot files and work directory for verification", () => {
    const markdown = renderIssueMarkdown(leakyRoute(), makeRunReport());
    expect(markdown).toContain("`baseline.heapsnapshot` / `after.heapsnapshot`");
    expect(markdown).toContain("in `.next-leak/2026-07-20T12-00-00-000Z`");
  });
});

describe("renderIssueMarkdown as something pasted into a public tracker", () => {
  function withFinding(overrides: { name?: string; retainerChain?: string }): MeasuredRoute {
    const route = leakyRoute();
    if (route.diff === null) throw new Error("fixture broken");
    const first = route.diff.grownNodes[0];
    if (first === undefined) throw new Error("fixture broken");
    route.diff.grownNodes = [{ ...first, ...overrides }];
    return route;
  }

  it("keeps a backtick in a heap name inside its code span", () => {
    const markdown = renderIssueMarkdown(
      withFinding({ name: "x` **forged** `y" }),
      makeRunReport()
    );
    expect(markdown).toContain("**grown** ``[object] x` **forged** `y`` 1.65 MB retained");
  });

  it("fences past the longest run of backticks in the value", () => {
    const markdown = renderIssueMarkdown(
      withFinding({ retainerChain: "a``b <- c`d" }),
      makeRunReport()
    );
    expect(markdown).toContain("retainers: ```a``b <- c`d```");
  });

  it("pads a value that starts or ends with a backtick", () => {
    const markdown = renderIssueMarkdown(withFinding({ retainerChain: "`edge" }), makeRunReport());
    expect(markdown).toContain("retainers: `` `edge ``");
  });

  it("flattens line breaks so a heap string cannot start a new block", () => {
    const markdown = renderIssueMarkdown(
      withFinding({ retainerChain: "a\n\n> [!WARNING]\r\nforged" }),
      makeRunReport()
    );
    expect(markdown).toContain("retainers: `a > [!WARNING] forged`");
  });

  it("does not publish the absolute path of the app", () => {
    const markdown = renderIssueMarkdown(leakyRoute(), makeRunReport());
    expect(markdown).not.toContain("/apps/shop");
  });

  it("names only the directory when the output lives outside the app", () => {
    const run = { ...makeRunReport(), workDir: "/Users/someone/leaks/2026-07-20T12-00-00-000Z" };
    const markdown = renderIssueMarkdown(leakyRoute(), run);
    expect(markdown).toContain("in `2026-07-20T12-00-00-000Z`");
    expect(markdown).not.toContain("/Users/someone");
  });

  // A package name is read out of a source-map path, which the measured app's
  // build wrote. It is no more trusted than a heap name.
  it("keeps a package name inside a code span, in the banner and in the rows", () => {
    const route = leakyRoute();
    route.attribution = {
      findings: [{ owner: "dependency", source: null, packageName: "lib** [x](http://evil) **" }],
      route: {
        owner: "dependency",
        source: null,
        packageName: "lib** [x](http://evil) **",
        dominance: 1,
      },
    };
    const markdown = renderIssueMarkdown(route, makeRunReport());
    expect(markdown).toContain("the dependency **`lib** [x](http://evil) **`**");
    expect(markdown).toContain("(dependency — `lib** [x](http://evil) **`)");
  });

  it("shows the snapshot that could not be read relative to the app", () => {
    const route = leakyRoute();
    route.diff = null;
    route.attributionGap = {
      reason: "snapshot-unreadable",
      detail:
        "heap snapshot is missing: " +
        "/apps/shop/.next-leak/2026-07-20T12-00-00-000Z/leaky/after.heapsnapshot",
    };
    const markdown = renderIssueMarkdown(route, makeRunReport());
    expect(markdown).toContain(
      "heap snapshot is missing: .next-leak/2026-07-20T12-00-00-000Z/leaky/after.heapsnapshot"
    );
    expect(markdown).not.toContain("/apps/shop");
  });

  it("does not publish the app's path from a failure outside the run directory", () => {
    const route = leakyRoute();
    route.diff = null;
    route.attributionGap = {
      reason: "snapshot-unavailable",
      detail: "ENOENT: no such file or directory, open '/apps/shop/.next/standalone/server.js'",
    };
    const markdown = renderIssueMarkdown(route, makeRunReport());
    expect(markdown).toContain("open '<app-dir>/.next/standalone/server.js'");
    expect(markdown).not.toContain("/apps/shop");
  });

  it("keeps a failure message with line breaks inside its list item", () => {
    const route = leakyRoute();
    route.diff = null;
    route.attributionGap = {
      reason: "snapshot-unavailable",
      detail: "first line\n\n# forged heading\r\nlast line",
    };
    const markdown = renderIssueMarkdown(route, makeRunReport());
    expect(markdown).toContain("  - first line # forged heading last line");
  });
});

describe("renderIssueMarkdown without a diff", () => {
  it("reports no findings rather than inventing rows", () => {
    const route = leakyRoute();
    route.diff = null;
    const markdown = renderIssueMarkdown(route, makeRunReport());
    expect(markdown).toContain("(no findings above thresholds)");
    expect(markdown).not.toContain("Stryker");
  });

  // The draft is the artefact that reaches a maintainer. "No findings" for a
  // snapshot nobody could read is a claim the run never made, and the snapshots
  // that go unread are the ones from the largest leaks.
  it("says the attribution is missing, not that nothing grew, when the snapshot could not be read", () => {
    const route = leakyRoute();
    route.diff = null;
    route.attributionGap = {
      reason: "snapshot-unreadable",
      detail: "heap snapshot parses 1225 MB of its 1674 MB, past the 512 MB a single string can hold",
    };
    const markdown = renderIssueMarkdown(route, makeRunReport());
    expect(markdown).toContain("**Attribution unavailable**");
    expect(markdown).toContain("the heap snapshots could not be read");
    expect(markdown).toContain("heap snapshot parses 1225 MB of its 1674 MB");
    expect(markdown).not.toContain("(no findings above thresholds)");
  });

  it("distinguishes a snapshot that was never taken from one that could not be read", () => {
    const route = leakyRoute();
    route.diff = null;
    route.attributionGap = {
      reason: "snapshot-unavailable",
      detail: "the process exited before it handed over a final snapshot",
    };
    const markdown = renderIssueMarkdown(route, makeRunReport());
    expect(markdown).toContain("the final heap snapshot was never taken");
    expect(markdown).not.toContain("(no findings above thresholds)");
  });
});

// This file gets pasted into someone else's tracker. What the run could not
// establish travels with it, or the first reviewer who notices discounts
// everything else in the report.
describe("renderIssueMarkdown measurement caveats", () => {
  const withWarnings = (warnings: Array<{ code: string; detail: string }>) => {
    const run = makeRunReport();
    const leaky = run.routes[1];
    if (leaky?.status !== "measured") throw new Error("fixture broken");
    leaky.confidence = { level: "low", warnings } as never;
    return renderIssueMarkdown(leaky, run);
  };

  it("omits the section entirely when the run was clean", () => {
    const run = makeRunReport();
    const leaky = run.routes[1];
    if (leaky?.status !== "measured") throw new Error("fixture broken");
    expect(renderIssueMarkdown(leaky, run)).not.toContain("Measurement caveats");
  });

  it("lists each caveat above the verification section", () => {
    const markdown = withWarnings([
      { code: "unsettled", detail: "the heap never held steady on cycle 2" },
    ]);
    expect(markdown).toContain("### Measurement caveats");
    expect(markdown).toContain("- the heap never held steady on cycle 2");
    expect(markdown.indexOf("Measurement caveats")).toBeLessThan(
      markdown.indexOf("### Verify it yourself")
    );
  });
});

// A cache being filled by the measurement explains the whole curve, so a draft
// that omits it invites a maintainer to chase a leak that is not there.
describe("cache-driven disclosure", () => {
  function cacheDrivenRoute(): MeasuredRoute {
    const route = leakyRoute();
    return { ...route, trend: { ...route.trend, cacheDriven: true } };
  }

  it("discloses cache residency above the report body", () => {
    const markdown = renderIssueMarkdown(cacheDrivenRoute(), makeRunReport());
    const disclosure = markdown.indexOf("cache keys it had never served");
    const heading = markdown.indexOf("# Memory leak on route");

    expect(disclosure).toBeGreaterThanOrEqual(0);
    expect(disclosure).toBeLessThan(heading);
    expect(markdown).toContain("{n%N}");
  });

  it("says nothing about caches on a route that was not cache-driven", () => {
    const markdown = renderIssueMarkdown(leakyRoute(), makeRunReport());
    expect(markdown).not.toContain("cache keys it had never served");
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
  it("puts the store first in the evidence, with its owner", () => {
    const { report, route } = withWrappedStore();
    const markdown = renderIssueMarkdown(route as MeasuredRoute, report);

    expect(markdown).toContain("`[object] LRUCache` 91.24 MB retained");
    expect(markdown).toContain("· 3 findings around it hold the same bytes");
    expect(markdown).not.toContain("`[object] global`");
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
  it("names the version measured and the ones compared, and the comparison", () => {
    const { report, route } = withNodeComparison();
    const markdown = renderIssueMarkdown(route as MeasuredRoute, report);

    expect(markdown).toContain("Node.js: v22.23.5 (compared with v24.22.3)");
    expect(markdown).toContain("Measured on more than one Node version, by Node version: v22.23.5 leak, holds 747.5 MB · v24.22.3 stable, holds 48.0 MB — the versions differ.");
  });

  it("names only the version on an ordinary run", () => {
    const report = makeRunReport();
    const route = report.routes.find((entry) => entry.route === "/leaky");
    const markdown = renderIssueMarkdown(route as MeasuredRoute, report);

    expect(markdown).toContain("Node.js: v24.15.0\n");
    expect(markdown).not.toContain("more than one Node version");
  });
});

describe("a run on next dev", () => {
  it("gives the dev deployment and the dev command to reproduce", () => {
    const report = { ...makeRunReport(), server: "dev" as const };
    const route = report.routes.find((entry) => entry.route === "/leaky");
    const markdown = renderIssueMarkdown(route as MeasuredRoute, report);

    expect(markdown).toContain("Deployment: next dev, NODE_OPTIONS=--expose-gc --max-old-space-size=");
    expect(markdown).toContain("npx next-leak dev <app-dir>");
    expect(markdown).toContain("measures the server Next forks to render");
    expect(markdown).not.toContain('output: "standalone"');
  });

  it("keeps the standalone steps on a server run", () => {
    const report = makeRunReport();
    const route = report.routes.find((entry) => entry.route === "/leaky");
    const markdown = renderIssueMarkdown(route as MeasuredRoute, report);

    expect(markdown).toContain('Deployment: output "standalone"');
    expect(markdown).toContain(".next/standalone/server.js");
  });
});

describe("what a reproduction needs to know about the run", () => {
  it("says when the load hung up early, and how to ask for it", () => {
    const route = leakyRoute();
    expect(renderIssueMarkdown(route, makeRunReport())).not.toContain("abandonAfterMs");
    const midStream = renderIssueMarkdown({ ...route, abandon: { afterMs: 50, from: "first-byte" } }, makeRunReport());
    expect(midStream).toContain("each is cut 50ms after the first byte, so the cut lands mid-stream");
    expect(midStream).toContain('`{ "abandonAfterMs": 50, "abandonFrom": "first-byte" }` in `next-leak.config.json`');
    const before = renderIssueMarkdown({ ...route, abandon: { afterMs: 5, from: "request" } }, makeRunReport());
    expect(before).toContain("the client is gone before the response starts");
  });

  it("describes a custom server as one, not as the standalone bundle", () => {
    const standalone = renderIssueMarkdown(leakyRoute(), makeRunReport());
    expect(standalone).toContain('Deployment: output "standalone", node --expose-gc');
    expect(standalone).toContain("next-leak boots `.next/standalone/server.js`");
    const custom = renderIssueMarkdown(leakyRoute(), { ...makeRunReport(), customServer: "server/index.js" });
    expect(custom).toContain("Deployment: custom server (<app-dir>/server/index.js), node --expose-gc");
    expect(custom).toContain("npx next-leak <app-dir> --server <app-dir>/server/index.js");
    expect(custom).toContain("starts `<app-dir>/server/index.js` from the app directory");
    expect(custom).not.toContain("standalone");
    const outside = renderIssueMarkdown(leakyRoute(), { ...makeRunReport(), customServer: "../../home/bob/server.js" });
    expect(outside).toContain("--server <path-to>/server.js");
    expect(outside).not.toContain("bob");
  });
});
