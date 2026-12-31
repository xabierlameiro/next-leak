import { describe, expect, it } from "vitest";
import { coverageLine, formatReport } from "./report.js";
import { makeRunReport, wrappedStoreFindings } from "./run-report.fixture.js";

const MB = 1024 * 1024;

describe("known causes in range", () => {
  const withCauses = () => ({
    ...makeRunReport(),
    knownCausesInRange: [
      {
        id: "use-cache-abort-signal-composites",
        issue: "https://github.com/vercel/next.js/issues/97938",
        title: "`use cache` leaves an AbortSignal.any composite alive per render",
        trigger: "`cacheComponents` with `use cache`",
        fixedIn: "16.3.5" as string | null,
      },
      {
        id: "use-cache-default-handler-slab",
        issue: "https://github.com/vercel/next.js/issues/100492",
        title: "default handler slab",
        trigger: "many distinct URLs",
        fixedIn: null as string | null,
      },
    ],
  });

  it("lists them after the verdicts and before the coverage line, as context", () => {
    const report = withCauses();
    const lines = formatReport(report).split("\n");
    const head = lines.findIndex((line) => line.startsWith("Next 16.0.1 is in the range of known causes this run did not observe:"));
    expect(head).toBeGreaterThan(lines.findIndex((line) => line.includes("✖ /leaky  leak")));
    expect(head).toBeLessThan(lines.findIndex((line) => line === coverageLine(report)));
    expect(lines[head + 1]).toContain("#97938 `use cache` leaves an AbortSignal.any composite alive per render — `cacheComponents` with `use cache`; fixed in 16.3.5");
    expect(lines[head + 2]).toContain("#100492 default handler slab — many distinct URLs; open upstream");
    expect(lines.slice(head, head + 3).join(" ")).not.toMatch(/finding|leak in/i);
  });

  it("prints nothing when the list is empty or absent, or the version is unknown", () => {
    expect(formatReport(makeRunReport())).not.toContain("known causes this run did not observe");
    expect(formatReport({ ...withCauses(), knownCausesInRange: [] })).not.toContain("known causes this run did not observe");
    const unknown = withCauses();
    unknown.environment = { ...unknown.environment, nextVersion: null };
    expect(formatReport(unknown)).not.toContain("known causes this run did not observe");
  });
});

describe("formatReport", () => {
  it("renders verdicts, curves, findings, and non-measured routes", () => {
    const output = formatReport(makeRunReport());
    expect(output).toContain("next-leak — /apps/shop");
    expect(output).toContain(
      "✔ /  stable  (+0.06 MB/1000 req)  heap 29.4 MB → 31.5 MB → 32.3 MB → 32.1 MB"
    );
    expect(output).toContain("✖ /leaky  leak  (+0.54 MB/1000 req)");
    expect(output).toContain("culprit: src/app/leaky/page.tsx (your code)");
    expect(output).toContain(
      "↳ grown [object] Array 1.6 MB — src/app/leaky/page.tsx (your code)"
    );
    expect(output).toContain(
      "⚠ known cause (historical): fetch retention — https://github.com/vercel/next.js/issues/90433"
    );
    expect(output).toContain("– /products/[id]  skipped: needs sample params");
    expect(output).toContain("✖ /broken  failed: route exploded under load");
    expect(output).toContain("snapshots and run.json: /apps/shop/.next-leak/");
  });

  // A route can export several handlers and the curve belongs to one of them.
  it("says which method a route was requested with, and nothing when it was GET", () => {
    const report = makeRunReport();
    const leaky = report.routes[1];
    if (leaky?.status !== "measured") {
      throw new Error("fixture broken");
    }
    expect(formatReport(report)).not.toContain("requested with");
    leaky.method = "POST";
    const lines = formatReport(report).split("\n");
    const verdict = lines.findIndex((line) => line.includes("✖ /leaky  leak"));
    expect(lines.slice(verdict + 1)).toContain(
      '      requested with POST, as "requests" sets it in next-leak.config.json'
    );
    // Said once, under the route it is true of.
    expect(lines.filter((line) => line.includes("requested with"))).toHaveLength(1);
  });

  it("points at the generated bundle in the footer", () => {
    const output = formatReport(makeRunReport());
    expect(output).toContain("report: /apps/shop/.next-leak/2026-07-20T12-00-00-000Z/report.html");
    expect(output).toContain(
      "issue draft (/leaky): /apps/shop/.next-leak/2026-07-20T12-00-00-000Z/ISSUE-leaky.md"
    );
  });

  it("prints the exact re-run command for inconclusive routes", () => {
    const report = makeRunReport();
    const healthy = report.routes[0];
    if (healthy?.status !== "measured") {
      throw new Error("fixture broken");
    }
    healthy.trend = { ...healthy.trend, verdict: "inconclusive" };
    const output = formatReport(report);
    expect(output).toContain("inconclusive means sustained sub-threshold growth");
    expect(output).toContain("next-leak /apps/shop --routes / --cycles 8");
    // The same measurement again, not one of the production build.
    expect(formatReport({ ...report, server: "dev" })).toContain("next-leak dev /apps/shop --routes / --cycles 8");
    expect(formatReport({ ...report, customServer: "server/index.js" })).toContain(
      "next-leak /apps/shop --server /apps/shop/server/index.js --routes / --cycles 8"
    );
  });

  it("says which cycle count a resolved verdict was judged over", () => {
    const report = makeRunReport();
    const healthy = report.routes[0];
    if (healthy?.status !== "measured") throw new Error("fixture broken");
    healthy.resolvedWithCycles = 8;
    const output = formatReport(report);
    expect(output).toContain("(resolved at 8 cycles)");
    // The footer quotes the run's figure and the resolved one, not just the
    // parameter the user passed.
    expect(output).toContain("judged over 4 cycles (8 where resolved)");
  });

  it("says when a route was measured with a larger heap than the run", () => {
    const report = makeRunReport();
    const large = report.routes[0];
    if (large?.status !== "measured") throw new Error("fixture broken");
    expect(formatReport(report)).not.toContain("heap limit:");
    large.maxOldSpaceMb = 2048;
    expect(formatReport(report)).toContain(
      `measured with a 2048 MB heap limit: at the run's ${report.parameters.maxOldSpaceMb} MB it ran out of heap`
    );
  });

  it("reads peak pressure against the limit the route was measured under", () => {
    // cal.com's /apps: stable at 2048 MB after dying at the run's 512 MB.
    const report = makeRunReport();
    const large = report.routes[0];
    if (large?.status !== "measured") throw new Error("fixture broken");
    const sample = { gcExposed: true, rss: 1200 * MB, external: 0, arrayBuffers: 0 };
    large.memorySamples = [301.7, 550.9, 716.1, 553.1, 396.5].map((mb) => ({ ...sample, heapUsed: mb * MB }));
    large.peaks = [{ phase: "cycle 1", heapUsed: 900.2 * MB, external: 0, arrayBuffers: 0, rss: 1200 * MB, polls: 40 }];
    expect(formatReport(report)).toContain("against a 512.0 MB limit");
    large.maxOldSpaceMb = 2048;
    expect(formatReport(report)).not.toContain("against a 512.0 MB limit");
  });

  it("says when a route was loaded with fewer connections than the run", () => {
    const report = makeRunReport();
    const slow = report.routes[0];
    if (slow?.status !== "measured") throw new Error("fixture broken");
    expect(formatReport(report)).not.toContain("loaded with");
    slow.connections = 10;
    expect(formatReport(report)).toContain(
      "loaded with 10 connections: the run's own setting timed out on this route"
    );
  });

  it("prints no hint when nothing is inconclusive", () => {
    expect(formatReport(makeRunReport())).not.toContain("hint:");
  });

  // A reader cannot tell a real `stable` from a run that was simply not
  // sensitive enough unless the gate is on the page next to the verdict.
  it("states the regime every verdict was judged under", () => {
    const output = formatReport(makeRunReport());
    expect(output).toContain("judged over 4 cycles × 5000 requests");
    expect(output).toContain("growth gate 256 KiB/cycle");
    expect(output).toContain("+0.05 MB/1000 req");
    expect(output).toContain("heap cap 512 MB");
  });

  it("reports peak pressure beside a stable verdict without contradicting it", () => {
    // The vercel/next.js#92287 shape: reclaimed after GC, lethal under load.
    const report = makeRunReport();
    report.parameters = { ...report.parameters, maxOldSpaceMb: 6144 };
    const healthy = report.routes[0];
    if (healthy?.status !== "measured") {
      throw new Error("fixture broken");
    }
    healthy.peaks = [
      {
        phase: "cycle 1",
        heapUsed: 3100 * MB,
        external: 3600 * MB,
        arrayBuffers: 3500 * MB,
        rss: 3800 * MB,
        polls: 60,
      },
    ];
    const output = formatReport(report);
    expect(output).toContain("stable");
    expect(output).toContain("peak pressure");
    expect(output).toContain("3800.0 MB");
  });

  it("says nothing about peaks on a proportionate route", () => {
    expect(formatReport(makeRunReport())).not.toContain("peak pressure");
  });

  it("explains a pressure verdict rather than leaving a flat rate to contradict it", () => {
    // The headline rate of a pressure route is flat or negative by definition,
    // so the reader needs to be told which axis the verdict is on — otherwise
    // they trust the number they recognise over the word they do not.
    const report = makeRunReport();
    report.parameters = { ...report.parameters, maxOldSpaceMb: 6144 };
    const route = report.routes[0];
    if (route?.status !== "measured") {
      throw new Error("fixture broken");
    }
    route.trend = { verdict: "pressure", growthPerCycle: -2 * MB, deltas: [-1.5 * MB] };
    route.growthPer1000Requests = -9 * MB;
    route.peaks = [
      {
        phase: "cycle 1",
        heapUsed: 3100 * MB,
        external: 3600 * MB,
        arrayBuffers: 3500 * MB,
        rss: 3800 * MB,
        polls: 60,
      },
    ];
    const output = formatReport(report);

    expect(output).toContain("▲ /  pressure  (-9.00 MB/1000 req)");
    expect(output).toContain("nothing was retained between cycles");
    expect(output).toContain("forced GC that production never runs");
    // The peak note still carries the figure the verdict rests on.
    expect(output).toContain("3800.0 MB");
    expect(output).not.toContain("✔ /  ");
  });

  it("does not claim nothing was retained when the curve was saturating", () => {
    // Measured on the vercel/next.js#100492 reproduction, 2026-11-23: external
    // memory went 5 → 337 MB across four cycles, the post-GC verdict was
    // `saturating`, and peaks promoted it to `pressure`. The line under the
    // headline said nothing was retained between cycles.
    const report = makeRunReport();
    report.parameters = { ...report.parameters, maxOldSpaceMb: 6144 };
    const route = report.routes[0];
    if (route?.status !== "measured") {
      throw new Error("fixture broken");
    }
    route.trend = {
      verdict: "pressure",
      promotedFrom: "saturating",
      growthPerCycle: 69 * MB,
      deltas: [111 * MB, 81 * MB, 14 * MB],
      source: "external",
    };
    route.growthPer1000Requests = 5.75 * MB;
    const output = formatReport(report);

    expect(output).toContain("▲ /  pressure");
    expect(output).not.toContain("nothing was retained between cycles");
    expect(output).toContain("is levelling off");
    expect(output).toContain("forced GC that production never runs");
  });

  it("reports unreclaimed retention beside a stable verdict", () => {
    // The vercel/next.js#96533 shape, measured 2026-08-18: arrayBuffers held
    // between collections against a flat 0.32 MB after one. The pre-collection
    // series does not climb — the gap is the finding.
    const report = makeRunReport();
    const healthy = report.routes[0];
    if (healthy?.status !== "measured") {
      throw new Error("fixture broken");
    }
    const held = [4.11, 0.32, 5.03, 4.44, 3.35, 5.72];
    healthy.unreclaimedSamples = held.map((mb) => ({
      gcExposed: true,
      heapUsed: 40 * MB,
      rss: 190 * MB,
      external: mb * MB,
      arrayBuffers: mb * MB,
    }));
    healthy.memorySamples = healthy.memorySamples.map((sample) => ({
      ...sample,
      external: 0.32 * MB,
      arrayBuffers: 0.32 * MB,
    }));
    const output = formatReport(report);

    expect(output).toContain("stable");
    expect(output).toContain("unreclaimed");
    expect(output).toContain("arrayBuffers");
    expect(output).toContain("what it retains");
  });

  it("says nothing about unreclaimed memory on a route that is flat both ways", () => {
    expect(formatReport(makeRunReport())).not.toContain("unreclaimed");
  });
});

// Renderer regressions: the mutation run showed the report bodies were only
// weakly asserted, so wrong numbers or dropped rows could ship unnoticed.
describe("formatReport numeric fidelity", () => {
  it("prints growth per 1000 requests with sign and two decimals", () => {
    const report = makeRunReport();
    const leaky = report.routes[1];
    if (leaky?.status !== "measured") throw new Error("fixture broken");
    leaky.growthPer1000Requests = -1.5 * 1024 * 1024;
    expect(formatReport(report)).toContain("(-1.50 MB/1000 req)");
  });

  it("says how many nodes a finding stands for", () => {
    const report = makeRunReport();
    const leaky = report.routes[1];
    if (leaky?.status !== "measured" || leaky.diff === null) throw new Error("fixture broken");
    const base = leaky.diff.grownNodes[0];
    if (base === undefined) throw new Error("fixture broken");
    leaky.diff.newNodes = [
      { ...base, kind: "new", name: "Entry", retainedBytes: 3 * MB, alike: { count: 159, largestBytes: MB / 4 } },
    ];
    expect(formatReport(report)).toContain("↳ new [object] Entry 3.0 MB in 159 objects");
  });

  it("lists at most three findings per route", () => {
    const report = makeRunReport();
    const leaky = report.routes[1];
    if (leaky?.status !== "measured" || leaky.diff === null) throw new Error("fixture broken");
    const base = leaky.diff.grownNodes[0];
    if (base === undefined) throw new Error("fixture broken");
    leaky.diff.grownNodes = [base, { ...base, name: "B" }, { ...base, name: "C" }, { ...base, name: "D" }];
    const output = formatReport(report);
    expect(output).toContain("↳ grown [object] Array");
    expect(output).not.toContain("] D ");
  });

  it("renders every non-measured route exactly once in the listing", () => {
    // A skipped route also appears in the config skeleton below the listing;
    // that is a second mention on purpose, not a duplicated row.
    const lines = formatReport(makeRunReport()).split("\n");
    expect(lines.filter((line) => line.includes("skipped:") && line.includes("/products/[id]"))).toHaveLength(1);
    expect(lines.filter((line) => line.includes("/broken"))).toHaveLength(1);
  });
});

// Owner labels are the sentence a user acts on; each branch is asserted.
describe("formatReport owner labels", () => {
  const withOwner = (owner: string, source: string | null, packageName: string | null) => {
    const report = makeRunReport();
    const leaky = report.routes[1];
    if (leaky?.status !== "measured") throw new Error("fixture broken");
    const attribution = { owner, source, packageName } as never;
    leaky.attribution = { findings: [attribution], route: { ...(attribution as object), dominance: 1 } as never };
    return formatReport(report);
  };

  it("names the file for app-owned leaks", () => {
    expect(withOwner("app", "src/app/x.tsx", null)).toContain("culprit: src/app/x.tsx (your code)");
  });

  it("names the package for dependency-owned leaks", () => {
    expect(withOwner("dependency", null, "heavy-lib")).toContain("culprit: heavy-lib (dependency)");
  });

  it("says framework internals when no package resolves", () => {
    expect(withOwner("framework", null, null)).toContain("culprit: Next.js/runtime internals");
    expect(withOwner("framework", null, "next")).toContain("culprit: next (framework)");
  });

  it("prints no culprit line when nothing is attributed", () => {
    expect(withOwner("unattributed", null, null)).not.toContain("culprit:");
  });

  it("falls back to generic wording when the source is missing", () => {
    expect(withOwner("app", null, null)).toContain("your code (your code)");
    expect(withOwner("dependency", null, null)).toContain("a dependency (dependency)");
  });
});

describe("formatReport numeric edge cases", () => {
  it("prints a plus sign for exactly zero growth", () => {
    const report = makeRunReport();
    const healthy = report.routes[0];
    if (healthy?.status !== "measured") throw new Error("fixture broken");
    healthy.growthPer1000Requests = 0;
    expect(formatReport(report)).toContain("(+0.00 MB/1000 req)");
  });

  it("doubles the cycle count in the re-run hint, never halves it", () => {
    const report = makeRunReport();
    report.parameters = { ...report.parameters, cycles: 6 };
    const healthy = report.routes[0];
    if (healthy?.status !== "measured") throw new Error("fixture broken");
    healthy.trend = { ...healthy.trend, verdict: "inconclusive" };
    expect(formatReport(report)).toContain("--cycles 12");
  });

  it("never suggests fewer than six cycles", () => {
    const report = makeRunReport();
    // The 3-cycle minimum is the only run whose doubling reaches the floor.
    report.parameters = { ...report.parameters, cycles: 3 };
    const healthy = report.routes[0];
    if (healthy?.status !== "measured") throw new Error("fixture broken");
    healthy.trend = { ...healthy.trend, verdict: "inconclusive" };
    expect(formatReport(report)).toContain("--cycles 6");
  });
});

// Found while measuring a real GitHub issue (#84648): the reporter observed
// ~15 GB of *process* memory, but the tool only surfaced the JS heap, hiding
// the very distinction it promises to make.
describe("formatReport RSS awareness", () => {
  const withRss = (rssValues: number[], rssPer1000: number) => {
    const report = makeRunReport();
    const healthy = report.routes[0];
    if (healthy?.status !== "measured") throw new Error("fixture broken");
    healthy.memorySamples = rssValues.map((rss) => ({
      gcExposed: true,
      heapUsed: 30 * 1024 * 1024,
      rss,
      external: 0,
      arrayBuffers: 0,
    }));
    healthy.rssPer1000Requests = rssPer1000;
    return formatReport(report);
  };
  const MBs = 1024 * 1024;

  it("flags a flat heap with climbing RSS as a non-heap problem", () => {
    const output = withRss([100 * MBs, 400 * MBs, 900 * MBs, 1500 * MBs], 20 * MBs);
    expect(output).toContain("heap is flat but RSS grows");
    expect(output).toContain("not a JS-heap leak");
    expect(output).toContain("RSS 100.0 MB → 400.0 MB → 900.0 MB → 1500.0 MB");
  });

  it("stays quiet when RSS is stable too", () => {
    expect(withRss([100 * MBs, 101 * MBs, 100 * MBs, 101 * MBs], 0.001 * MBs)).not.toContain(
      "RSS grows"
    );
  });

  // Regression from a real run: short runs made the per-1000-request rate
  // explode on a few MB of ordinary jitter, firing the note on a healthy route.
  it("does not fire on small RSS jitter during short runs", () => {
    const output = withRss([117.5 * MBs, 119.4 * MBs, 120.5 * MBs, 122.5 * MBs], 7.89 * MBs);
    expect(output).not.toContain("RSS grows");
  });

  // From a real run (@sentry/nextjs, Next 16.5.3): the heap levelled off, so the
  // route read `saturating`, while RSS climbed ~160 MB over the last four cycles.
  it("flags climbing RSS on a saturating heap too", () => {
    const report = makeRunReport();
    const route = report.routes[0];
    if (route?.status !== "measured") throw new Error("fixture broken");
    route.trend = { ...route.trend, verdict: "saturating" };
    route.memorySamples = [170, 355, 367, 370, 372, 411, 445, 482, 515].map((mb) => ({
      gcExposed: true,
      heapUsed: 36 * MBs,
      rss: mb * MBs,
      external: 0,
      arrayBuffers: 0,
    }));
    route.rssPer1000Requests = 2 * MBs;
    expect(formatReport(report)).toContain("heap is flat but RSS grows");
  });

  describe("on an inconclusive route, whose heap may be growing too", () => {
    const inconclusive = (samples: Array<{ rss: number; heapUsed: number; external?: number }>) => {
      const report = makeRunReport();
      const route = report.routes[0];
      if (route?.status !== "measured") throw new Error("fixture broken");
      route.trend = { ...route.trend, verdict: "inconclusive" };
      route.memorySamples = samples.map(({ rss, heapUsed, external = 0 }) => ({
        gcExposed: true,
        heapUsed: heapUsed * MBs,
        rss: rss * MBs,
        external: external * MBs,
        arrayBuffers: 0,
      }));
      route.rssPer1000Requests = 20 * MBs;
      return formatReport(report);
    };

    it("flags RSS that climbs by itself, without calling the heap flat", () => {
      const output = inconclusive([170, 320, 360, 400, 440].map((rss, index) => ({ rss, heapUsed: 34 + index })));
      expect(output).toContain("RSS grows +20.00 MB/1000 req, more than the heap and external memory do");
      expect(output).toContain("not a JS-heap leak");
      expect(output).not.toContain("heap is flat");
    });

    it("stays quiet when the heap or external memory is what makes RSS grow", () => {
      const rss = [170, 320, 360, 400, 440];
      expect(inconclusive(rss.map((value, index) => ({ rss: value, heapUsed: 34 + index * 40 })))).not.toContain("RSS grows");
      expect(inconclusive(rss.map((value, index) => ({ rss: value, heapUsed: 34, external: index * 40 })))).not.toContain("RSS grows");
    });

    it("stays quiet on the growth a short run shows by itself", () => {
      expect(inconclusive([164, 322, 335, 339, 341].map((rss) => ({ rss, heapUsed: 34 })))).not.toContain("RSS grows");
    });
  });

  it("requires sustained growth, not one big jump", () => {
    const output = withRss([100 * MBs, 900 * MBs, 905 * MBs, 902 * MBs], 30 * MBs);
    expect(output).not.toContain("RSS grows");
  });
});

// The instrument's opinion of its own reading. A verdict rendered without it
// is exactly the failure mode this audit exists to prevent.
describe("formatReport confidence", () => {
  const withConfidence = (confidence: unknown) => {
    const report = makeRunReport();
    const leaky = report.routes[1];
    if (leaky?.status !== "measured") throw new Error("fixture broken");
    leaky.confidence = confidence as never;
    return formatReport(report);
  };

  it("says nothing when the measurement supports its verdict", () => {
    expect(formatReport(makeRunReport())).not.toContain("low confidence");
  });

  it("prints every warning the audit raised", () => {
    const output = withConfidence({
      level: "low",
      warnings: [
        { code: "unsettled", detail: "the heap never held steady on cycle 2" },
        { code: "load-incomplete", detail: "cycle 1 landed 400 of 5000 requests" },
      ],
    });
    expect(output).toContain("⚠ low confidence: the heap never held steady on cycle 2");
    expect(output).toContain("⚠ low confidence: cycle 1 landed 400 of 5000 requests");
  });

  it("shows the withdrawn verdict, not the measured one", () => {
    const output = withConfidence({
      level: "low",
      warnings: [{ code: "unsettled", detail: "never settled" }],
      supersededVerdict: "inconclusive",
    });
    // The headline must carry the verdict the evidence supports…
    expect(output).toContain("? /leaky  inconclusive");
    expect(output).not.toContain("✖ /leaky  leak");
    // …while still disclosing what was measured.
    expect(output).toContain("measured leak, withdrawn");
  });

  it("does not blame the run when repetitions are what withdrew the verdict", () => {
    // Measured with --repeat 3 on the vercel/next.js#92287 reproduction: this
    // run observed exactly what its verdict needs, and other runs of the same
    // route observed something else. Saying the run failed its own audit here
    // contradicts the warning printed right below it.
    const output = withConfidence({
      level: "low",
      warnings: [
        {
          code: "repetitions-disagree",
          detail: "3 repetitions of this route disagreed (leak, stable, inconclusive)",
        },
      ],
      supersededVerdict: "inconclusive",
    });
    expect(output).not.toContain("withdrawn");
    // The reason is still on the page, with the verdicts that produced it.
    expect(output).toContain("⚠ low confidence: 3 repetitions of this route disagreed");
    // And the headline still carries the verdict the evidence supports.
    expect(output).toContain("? /leaky  inconclusive");
  });

  it("still blames the run when the audit is what withdrew the verdict", () => {
    // The two paths have to stay distinguishable: a run that never settled is
    // a run that did not observe what `leak` requires, and that is worth saying.
    const output = withConfidence({
      level: "low",
      warnings: [
        { code: "unsettled", detail: "never settled" },
        { code: "load-incomplete", detail: "cycle 1 landed 400 of 5000 requests" },
      ],
      supersededVerdict: "inconclusive",
    });
    // The whole sentence, because the clause is the part that has to be true:
    // this is the one path where the run really did fail its own audit.
    expect(output).toContain(
      "measured leak, withdrawn: the run did not observe what that verdict needs"
    );
  });

  it("routes a withdrawn verdict into the inconclusive re-run hint", () => {
    const output = withConfidence({
      level: "low",
      warnings: [{ code: "unsettled", detail: "never settled" }],
      supersededVerdict: "inconclusive",
    });
    expect(output).toContain("--routes /leaky");
  });
});

// An ISR route serves its cache unless the request carries the build's own
// revalidation header. Measured on vercel/next.js#96533: the same app reports
// `leak` with that header and `stable` without it — so a route the run could
// not drive must never be presented as healthy.
describe("formatReport for routes that were not exercised", () => {
  it("says not exercised, never stable", () => {
    const report = makeRunReport();
    report.routes = [
      {
        route: "/posts/[slug]",
        status: "not-exercised",
        reason:
          "revalidates every 3600s, but the build's prerender-manifest.json carries no previewModeId",
      },
    ];
    const output = formatReport(report);

    expect(output).toContain("/posts/[slug]  not exercised:");
    expect(output).toContain("3600s");
    expect(output).not.toContain("stable");
  });
});

describe("formatReport for a path the running app showed", () => {
  it("says where the request path came from", () => {
    const report = makeRunReport();
    const route = report.routes[0];
    if (route?.status !== "measured") throw new Error("fixture broken");
    expect(formatReport(report)).not.toContain("no config or prerender entry named a path");
    route.requestPath = "/cn/llms.txt";
    route.requestPathFrom = 'param "lang" from /[lang]';
    expect(formatReport(report)).toContain(
      'measured at /cn/llms.txt (param "lang" from /[lang]): no config or prerender entry named a path for it'
    );
  });
});

describe("formatReport for ISR routes driven through revalidation", () => {
  it("says the route was driven, and how often it revalidates", () => {
    // Without this line a reader cannot tell a curve measured against a
    // re-render from one measured against a static cache.
    const report = makeRunReport();
    const route = report.routes[0];
    if (route?.status !== "measured") throw new Error("fixture broken");
    route.revalidatedEverySeconds = 3600;
    route.servedFromIsrCache = true;
    route.revalidationDriven = true;
    const output = formatReport(report);

    expect(output).toContain("driven through ISR revalidation");
    expect(output).toContain("revalidates every 3600s");
  });

  it("warns that a driven curve is not the path the users take", () => {
    // Next serves a revalidation request through a different path than a normal
    // one. Measured on vercel/next.js#99077, two builds retaining 7x apart both
    // came out at ~+1810 MB/1000 req when driven.
    const report = makeRunReport();
    const route = report.routes[0];
    if (route?.status !== "measured") throw new Error("fixture broken");
    route.revalidatedEverySeconds = 3600;
    route.servedFromIsrCache = true;
    route.revalidationDriven = true;

    expect(formatReport(report)).toContain("path your users take is not in this number");
  });

  it("says an ISR route was not driven, and why, when every key is fresh", () => {
    const report = makeRunReport();
    const route = report.routes[0];
    if (route?.status !== "measured") throw new Error("fixture broken");
    route.revalidatedEverySeconds = 3600;
    route.servedFromIsrCache = true;
    const output = formatReport(report);

    expect(output).toContain("not driven (revalidates every 3600s)");
    expect(output).toContain("through the path your users take");
  });

  it("says nothing for a route that is not ISR", () => {
    expect(formatReport(makeRunReport())).not.toContain("ISR revalidation");
  });

  it("names the cache, not a period, for a template with nothing prerendered", () => {
    // vercel/next.js#99335: `generateStaticParams() → []` leaves no concrete
    // entry to carry the period, yet every new slug is cached.
    const report = makeRunReport();
    const route = report.routes[0];
    if (route?.status !== "measured") throw new Error("fixture broken");
    route.servedFromIsrCache = true;
    const output = formatReport(report);

    expect(output).toContain("not driven (caches each new key on its first request)");
    expect(output).not.toContain("revalidates every");
  });
});

// The cache-residency line tells the reader to bound the keys. On an ISR route
// that advice buys a different measurement rather than a cleaner one, because a
// bounded key set is served from the cache and the run then drives
// revalidation. Measured on vercel/next.js#99077: +1809.97 and +1815.05 driven,
// +2.34 and +343.05 undriven, for two builds retaining 7x apart.
describe("formatReport on bounding keys of an ISR route", () => {
  it("qualifies the advice when the route is served from the ISR cache", () => {
    const report = makeRunReport();
    const route = report.routes[0];
    if (route?.status !== "measured") throw new Error("fixture broken");
    route.trend = { ...route.trend, cacheDriven: true, growthPerCycle: 5 * 1024 * 1024 };
    route.revalidatedEverySeconds = 3600;
    route.servedFromIsrCache = true;

    expect(formatReport(report)).toContain("{n%N} does not isolate that");
  });

  it("qualifies it too on a template that caches with no period on record", () => {
    const report = makeRunReport();
    const route = report.routes[0];
    if (route?.status !== "measured") throw new Error("fixture broken");
    route.trend = { ...route.trend, cacheDriven: true, growthPerCycle: 5 * 1024 * 1024 };
    route.servedFromIsrCache = true;

    expect(formatReport(report)).toContain("{n%N} does not isolate that");
  });

  it("gives the advice unqualified on a route with no ISR cache behind it", () => {
    const report = makeRunReport();
    const route = report.routes[0];
    if (route?.status !== "measured") throw new Error("fixture broken");
    route.trend = { ...route.trend, cacheDriven: true, growthPerCycle: 5 * 1024 * 1024 };
    const output = formatReport(report);

    expect(output).toContain("bound it with {n%N}");
    expect(output).not.toContain("does not isolate that");
  });
});

// Telling someone a config file exists and leaving them to work out its shape
// is the difference between a run they fix in ten seconds and one they abandon.
describe("formatReport guidance for skipped routes", () => {
  it("prints the config that would measure them", () => {
    const output = formatReport(makeRunReport());

    expect(output).toContain("need sample params");
    expect(output).toContain("next-leak.config.json");
    expect(output).toContain('"/products/[id]"');
    expect(output).toContain('"REPLACE-ME-{n}"');
    expect(output).toContain("keep the `-{n}` after it");
  });

  // The build's value gives the shape, never the value itself: requesting a
  // prerendered path serves the warm cache and reports flat whatever the route
  // retains, which is a false negative the reader has no way to notice.
  it("takes the shape from what the build prerendered, but makes the value move", () => {
    const report = makeRunReport();
    report.prerender = {
      routes: { "/products/widget-1": { initialRevalidateSeconds: 60, srcRoute: "/products/[id]" } },
    };
    const output = formatReport(report);

    expect(output).toContain("widget-{n}");
    expect(output).not.toContain('"widget-1"');
    expect(output).toContain("serves the warm cache");
    expect(output).not.toContain("REPLACE-ME");
  });

  it("says nothing when no route needs configuring", () => {
    const report = makeRunReport();
    report.routes = report.routes.filter((route) => route.status !== "skipped");
    expect(formatReport(report)).not.toContain("need sample params");
  });
});

describe("formatReport carries the load-failure diagnosis", () => {
  it("shows the whole reason, including which knob to reach for", () => {
    const report = makeRunReport();
    report.routes = [
      {
        route: "/p/[slug]",
        status: "failed",
        reason:
          "103 of 300 requests failed against http://127.0.0.1:9/p/1 (0 non-2xx, 70 errors, " +
          "70 timeouts) — the failures are timeouts rather than error responses, so the load " +
          "may simply be more than the app or something it calls can serve; lower " +
          "--connections (currently 5) and re-run before concluding anything about memory",
      },
    ];
    const output = formatReport(report);

    expect(output).toContain("timeouts rather than error responses");
    expect(output).toContain("--connections (currently 5)");
  });
});

// A listing of six routes where four were skipped reads, at a glance, like an
// app that was measured.
describe("formatReport coverage", () => {
  it("states how much of the app the run actually covered", () => {
    // The fixture has two measured routes, one skipped and one failed.
    const output = formatReport(makeRunReport());

    expect(output).toContain("measured 2 of 4 discovered route(s)");
    expect(output).toContain("1 skipped");
    expect(output).toContain("1 failed");
    expect(output).toContain("not a verdict about your app");
  });

  it("counts routes that were reachable but not exercised", () => {
    const report = makeRunReport();
    report.routes = [
      ...report.routes,
      { route: "/isr", status: "not-exercised", reason: "revalidates every 3600s" },
    ];
    const output = formatReport(report);

    expect(output).toContain("measured 2 of 5 discovered route(s)");
    expect(output).toContain("1 not exercised");
  });

  it("says so plainly when everything was measured", () => {
    const report = makeRunReport();
    report.routes = report.routes.filter((route) => route.status === "measured");
    const output = formatReport(report);

    expect(output).toContain("measured all 2 discovered route(s)");
    expect(output).not.toContain("not a verdict");
  });
});

// Death inside the first cycle leaves only the baseline, and once even that is
// missing there is no curve to print — the verdict still has to survive.
describe("a route that ran out of heap", () => {
  const withDeath = (samples: number[]) => {
    const report = makeRunReport();
    report.routes = [
      {
        route: "/heavy",
        status: "died-of-heap",
        requestPath: "/heavy",
        reason: "the measured process ran out of heap",
        memorySamples: samples.map((heapUsed) => ({
          gcExposed: true,
          heapUsed,
          rss: heapUsed * 2,
          external: 0,
          arrayBuffers: 0,
        })),
        peaks: [],
        cyclesCompleted: 2,
        cyclesRequested: 4,
        requestsPerCycle: 400,
      },
    ];
    return report;
  };

  it("says when the system killed it for memory instead", () => {
    const report = withDeath([180 * 1024 * 1024]);
    const [route] = report.routes;
    if (route?.status !== "died-of-heap") throw new Error("fixture");
    report.routes = [{ ...route, status: "died-of-memory", reason: "killed by the out-of-memory killer" }];
    const output = formatReport(report);
    expect(output).toContain("leak  (killed for memory after 2 of 4 cycles)");
    expect(output).toContain("measured all 1 discovered route(s)");
  });

  it("calls it a leak and says how far it got", () => {
    const output = formatReport(withDeath([180 * 1024 * 1024]));

    expect(output).toContain("leak");
    expect(output).toContain("ran out of heap after 2 of 4 cycles");
  });

  it("prints the curve when there is one", () => {
    expect(formatReport(withDeath([100 * 1024 * 1024, 400 * 1024 * 1024]))).toContain("heap ");
  });

  it("omits the curve rather than printing an empty one", () => {
    const output = formatReport(withDeath([]));

    expect(output).toContain("ran out of heap after 2 of 4 cycles");
    expect(output).not.toContain("heap  ");
  });

  it("counts as a measured route, not as one that failed", () => {
    const output = formatReport(withDeath([180 * 1024 * 1024]));

    expect(output).toContain("measured all 1 discovered route(s)");
  });
});

// Two explanations the reader needs before reading the growth figure: a curve
// that bends is a store filling up, and a cache driven with unseen keys fills
// up as a side effect of being measured.
describe("cache and saturation lines", () => {
  function withRoute(changes: Record<string, unknown>): string {
    const run = makeRunReport();
    const routes = run.routes.map((route) =>
      route.status === "measured" && route.route === "/leaky"
        ? { ...route, trend: { ...route.trend, ...changes } }
        : route
    );
    return formatReport({ ...run, routes });
  }

  it("explains a saturating verdict as a bounded store, not a leak", () => {
    const output = withRoute({ verdict: "saturating" });
    expect(output).toContain("~ /leaky  saturating");
    expect(output).toContain("growth is decelerating, not linear");
  });

  it("says a saturating growth under the gate is under the gate", () => {
    const output = withRoute({ verdict: "saturating", growthPerCycle: 0.07 * 1024 * 1024 });
    expect(output).toContain("0.07 MB/cycle, under the 256 KiB/cycle growth gate");
    const above = withRoute({ verdict: "saturating", growthPerCycle: 1024 * 1024 });
    expect(above).not.toContain("under the 256 KiB");
  });

  it("names cache residency when a growing route was driven with unseen keys", () => {
    const output = withRoute({ cacheDriven: true });
    expect(output).toContain("keys this route had never cached");
    expect(output).toContain("{n%N}");
  });

  it("stays quiet about caches on a route that was not cache-driven", () => {
    expect(formatReport(makeRunReport())).not.toContain("keys this route had never cached");
  });
});

// A verdict with no named retainer reads as a thin finding rather than a
// missing one. The summary says which it is.
describe("attribution gaps in the summary", () => {
  it("counts routes whose snapshot could not be read, and names them", () => {
    const run = makeRunReport();
    const routes = run.routes.map((route) =>
      route.status === "measured" && route.route === "/leaky"
        ? {
            ...route,
            diff: null,
            attributionGap: {
              reason: "snapshot-unreadable" as const,
              detail: "heap snapshot parses 900 MB. Around --requests 2000 should keep it diffable",
            },
          }
        : route
    );
    const output = formatReport({ ...run, routes });

    expect(output).toContain("1 route(s) finished without attribution");
    expect(output).toContain("/leaky");
    expect(output).toContain("the verdicts stand");
  });

  it("says nothing when every measured route was attributable", () => {
    expect(formatReport(makeRunReport())).not.toContain("finished without attribution");
  });

  // "Could not be read" sends the reader looking for a file that was never
  // written. The two failures need different next steps, so they read
  // differently.
  it("says a snapshot was never taken, rather than never read", () => {
    const run = makeRunReport();
    const routes = run.routes.map((route) =>
      route.status === "measured" && route.route === "/leaky"
        ? {
            ...route,
            diff: null,
            attributionGap: {
              reason: "snapshot-unavailable" as const,
              detail: "control channel /snapshot?name=after wrote nothing for 300s",
            },
          }
        : route
    );
    const output = formatReport({ ...run, routes });

    expect(output).toContain("their final snapshot could not be taken");
    expect(output).not.toContain("their snapshot could not be read");
  });
});

// A page of `stable` verdicts is the one output that reads the same whether
// the app is healthy or the measurement never worked.
describe("harness verification in the summary", () => {
  const allStable = () => {
    const run = makeRunReport();
    return {
      ...run,
      routes: run.routes.map((route) =>
        route.status === "measured"
          ? { ...route, trend: { ...route.trend, verdict: "stable" as const } }
          : route
      ),
    };
  };

  it("says nothing vouched for the harness when every verdict is stable", () => {
    const output = formatReport(allStable());
    expect(output).toContain("nothing verified the harness this session");
    expect(output).toContain("--self-check");
  });

  it("reports the planted leak when the harness was verified", () => {
    const output = formatReport({
      ...allStable(),
      harness: { verified: true, growthPer1000Requests: 8.16 * MB },
    });
    expect(output).toContain("harness detected a planted leak this session");
    expect(output).toContain("8.16 MB/1000 req");
    expect(output).not.toContain("nothing verified the harness");
  });

  // A positive control proves sensitivity. Read as a warranty on the figures
  // beside it, it travels into someone else's tracker attached to a number
  // nothing checked.
  it("does not let the control read as a check on the measured figures", () => {
    const output = formatReport({
      ...allStable(),
      harness: { verified: true, growthPer1000Requests: 8.16 * MB },
    });
    expect(output).toContain("that is not a check on the figures above");
  });

  it("stays quiet on an unverified run that found a leak", () => {
    // The harness just caught one, so it is not the harness in question.
    expect(formatReport(makeRunReport())).not.toContain("nothing verified the harness");
  });
});

describe("formatReport repetitions", () => {
  const withRepetitions = (repetitions: unknown) => {
    const report = makeRunReport();
    const leaky = report.routes[1];
    if (leaky?.status !== "measured") throw new Error("fixture broken");
    leaky.repetitions = repetitions as never;
    return formatReport(report);
  };

  it("says nothing when the route was measured once", () => {
    expect(formatReport(makeRunReport())).not.toContain("repetitions");
  });

  // Same verdict, different magnitudes: the case vercel/next.js#97424 produced,
  // where two runs read 14.3 and 14.4 and a third read 6.5.
  it("prints the spread even when every repetition agreed", () => {
    const output = withRepetitions([
      { verdict: "leak", growthPer1000Requests: 0.5 * MB },
      { verdict: "leak", growthPer1000Requests: 1.25 * MB },
      { verdict: "leak", growthPer1000Requests: 0.8 * MB },
    ]);
    expect(output).toContain("across 3 repetitions");
    expect(output).toContain("all 3 agreed on leak");
    expect(output).toContain("+0.50 to +1.25 MB/1000 req");
  });

  it("names the verdicts when repetitions disagree", () => {
    const output = withRepetitions([
      { verdict: "leak", growthPer1000Requests: 0.9 * MB },
      { verdict: "stable", growthPer1000Requests: 0.02 * MB },
    ]);
    expect(output).toContain("they disagreed (leak, stable)");
    expect(output).toContain("no single verdict is reported");
  });

  // vercel/next.js#97938 slug route: stable and leak at 4 cycles, then a
  // 16-cycle pass. The verdict printed is that pass's; saying none was
  // reported contradicted the line above it.
  it("names the pass that decided when a longer one settled a disagreement", () => {
    const report = makeRunReport();
    const leaky = report.routes[1];
    if (leaky?.status !== "measured") throw new Error("fixture broken");
    leaky.repetitions = [
      { verdict: "leak", growthPer1000Requests: 1.77 * MB },
      { verdict: "stable", growthPer1000Requests: 1.4 * MB },
      { verdict: "stable", growthPer1000Requests: 1.34 * MB },
    ];
    leaky.settledBy = { cycles: 16 };
    const output = formatReport(report);

    expect(output).toContain(
      "across 3 repetitions: +1.34 to +1.77 MB/1000 req — the first 2 disagreed (leak, stable); a 16-cycle pass decided: stable"
    );
    expect(output).not.toContain("no single verdict is reported");
  });

  it("says why two agreeing passes were settled", () => {
    const report = makeRunReport();
    const leaky = report.routes[1];
    if (leaky?.status !== "measured") throw new Error("fixture broken");
    leaky.repetitions = [
      { verdict: "stable", growthPer1000Requests: 1.43 * MB },
      { verdict: "stable", growthPer1000Requests: 1.68 * MB },
      { verdict: "leak", growthPer1000Requests: 1.5 * MB },
    ];
    leaky.settledBy = { cycles: 16 };
    expect(formatReport(report)).toContain(
      "the first 2 were stable while growing over the threshold; a 16-cycle pass decided: leak"
    );
  });
});

const withWrappedStore = () => {
  const report = makeRunReport();
  const route = report.routes.find((entry) => entry.route === "/leaky");
  if (route?.status !== "measured") throw new Error("fixture broken");
  Object.assign(route, wrappedStoreFindings());
  return { report, route };
};

// vercel/next.js#100492: the store with an owner was the fourth finding, one
// past what the terminal shows, behind three wrappers holding the same bytes.
describe("findings that wrap one another", () => {
  it("names the store, its owner and the wrappers folded into it", () => {
    const output = formatReport(withWrappedStore().report);

    expect(output).toContain(
      "↳ grown [object] LRUCache 91.2 MB — next (default use cache handler) (framework) · 3 findings around it hold the same bytes"
    );
    expect(output).not.toContain("grown [object] global");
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
  it("prints each version's verdict and what it held", () => {
    const output = formatReport(withNodeComparison().report);

    expect(output).toContain("      by Node version: v22.23.5 leak, holds 747.5 MB · v24.22.3 stable, holds 48.0 MB — the versions differ");
  });

  it("prints nothing about versions on an ordinary run", () => {
    expect(formatReport(makeRunReport())).not.toContain("by Node version");
  });
});

describe("a run on next dev", () => {
  it("says so in the header, and why findings name no owner", () => {
    const report = { ...makeRunReport(), server: "dev" as const };
    const output = formatReport(report);

    expect(output.split("\n")[0]).toBe("next-leak — /apps/shop · next dev");
    expect(output).toContain("owners come from the sourcemaps of the dev server's chunks");
  });

  it("says nothing about dev on a server run", () => {
    expect(formatReport(makeRunReport())).not.toContain("next dev");
  });
});

describe("a route whose server Next stopped for a security upgrade", () => {
  it("explains the stop and how to get the route measured", () => {
    const report = makeRunReport();
    report.routes = [
      {
        route: "/",
        status: "failed",
        reason:
          "the measured process exited mid-run. stderr:\n**We strongly recommend you upgrade Next.js.**\nThis command stopped to show the upgrade recommendation.",
      },
    ];
    const output = formatReport(report);

    expect(output).toContain("Next stopped this server to recommend a security upgrade");
    expect(output).toContain("re-run the routes that failed (--routes), or upgrade Next");
  });

  it("adds nothing to any other failure", () => {
    expect(formatReport(makeRunReport())).not.toContain("security upgrade");
  });
});

describe("attribution skipped on an interrupt", () => {
  it("says the snapshots were left on disk, in the summary and next to the route", () => {
    const report = makeRunReport();
    const leaky = report.routes[1];
    if (leaky?.status !== "measured") throw new Error("fixture broken");
    leaky.attributionGap = { reason: "interrupted", detail: "baseline /b, after /a" };
    const output = formatReport(report);
    expect(output).toContain(
      "finished without attribution because the run was interrupted before their snapshots were compared"
    );
  });
});

describe("harness noise in the report", () => {
  it("prints the self-check's noise next to the gate", () => {
    const report = makeRunReport();
    report.harness = {
      verified: true,
      growthPer1000Requests: 8 * 1024 * 1024,
      noisePerCycle: 20 * 1024,
      gatePerCycle: 256 * 1024,
    };
    expect(formatReport(report)).toContain("Harness noise 20 KB/cycle against a 256 KB gate.");
  });

  it("says nothing about noise when the self-check did not measure it", () => {
    const report = makeRunReport();
    report.harness = { verified: true, growthPer1000Requests: 8 * 1024 * 1024 };
    expect(formatReport(report)).not.toContain("Harness noise");
  });
});

describe("culprit shared across routes", () => {
  it("says so under the routes, with the app's proxy", () => {
    const base = makeRunReport();
    const leaky = base.routes.find((route) => route.route === "/leaky");
    if (leaky === undefined) throw new Error("fixture should have /leaky");
    const report = {
      ...base,
      routes: [...base.routes, { ...leaky, route: "/other" }],
      proxy: { runtime: "nodejs" as const, matchers: ["/:path*"] },
    };
    const output = formatReport(report);
    expect(output).toContain(
      "note: src/app/leaky/page.tsx (your code) is the culprit on 2 routes (/leaky, /other): the leak is in code they share, not in one route"
    );
    expect(output).toContain("note: this app has a proxy on the nodejs runtime, matching /:path*");
    expect(formatReport(base)).not.toContain("note: ");
  });
});

describe("routes a run did not select", () => {
  const notSelected = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      route: `/page-${index}`,
      status: "not-selected" as const,
      reason: "time budget ended before this route",
    }));

  it("keeps the coverage line as it was when every route was reached", () => {
    expect(coverageLine(makeRunReport())).toBe(
      "measured 2 of 4 discovered route(s) — 1 skipped, 1 failed; the rest is not a verdict about your app"
    );
  });

  it("counts them in the coverage line and prints no line for them", () => {
    const base = makeRunReport();
    const report = { ...base, routes: [...base.routes, ...notSelected(498)] };
    expect(coverageLine(report)).toBe(
      "measured 2 of 502 discovered route(s) — 1 skipped, 1 failed, 498 not selected (budget): --all measures them; the rest is not a verdict about your app"
    );
    const output = formatReport(report);
    expect(output).not.toContain("/page-0");
    expect(output).toContain("498 not selected (budget): --all measures them");
  });

  it("says only the not-selected count when nothing else was left out", () => {
    const base = makeRunReport();
    const report = { ...base, routes: [...base.routes.slice(0, 2), ...notSelected(3)] };
    expect(coverageLine(report)).toBe(
      "measured 2 of 5 discovered route(s) — 3 not selected (budget): --all measures them; the rest is not a verdict about your app"
    );
  });

  it("shows the verdict of an unconfirmed route followed by the reason", () => {
    const report = makeRunReport();
    const route = report.routes.find((entry) => entry.route === "/leaky");
    if (route?.status !== "measured") throw new Error("fixture should measure /leaky");
    route.unconfirmed = "second repetition did not run";
    expect(formatReport(report)).toContain("✖ /leaky  leak unconfirmed: second repetition did not run  (+0.54 MB/1000 req)");
  });
});
