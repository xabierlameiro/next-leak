import { describe, expect, it } from "vitest";
import type { RouteReport } from "./run-types.js";
import { sharedCulpritNotes, sharedCulprits, sharedSaturationNote } from "./shared-culprit.js";

type Owner = "app" | "dependency" | "framework" | "unattributed";

function measured(route: string, owner: Owner, name: string | null, verdict = "leak"): RouteReport {
  return {
    status: "measured",
    route,
    trend: { verdict },
    confidence: {},
    attribution: {
      route: { owner, source: owner === "app" ? name : null, packageName: owner === "app" ? null : name, dominance: 1 },
      findings: [],
    },
  } as unknown as RouteReport;
}

const skipped = { status: "skipped", route: "/s", reason: "dynamic" } as unknown as RouteReport;

describe("sharedCulprits", () => {
  it("groups the leaking routes that name the same file or package", () => {
    const routes = [
      measured("/", "app", "lib/seen.ts"),
      measured("/api/leak", "app", "lib/seen.ts"),
      measured("/a", "dependency", "heavy-lib"),
      measured("/b", "dependency", "heavy-lib"),
      measured("/own", "app", "app/own/page.tsx"),
    ];
    expect(sharedCulprits({ routes })).toEqual([
      { label: "lib/seen.ts (your code)", routes: ["/", "/api/leak"] },
      { label: "heavy-lib (dependency)", routes: ["/a", "/b"] },
    ]);
  });

  it("counts neither stable routes, the framework, nor routes without an owner", () => {
    const routes = [
      measured("/", "app", "lib/seen.ts"),
      measured("/stable", "app", "lib/seen.ts", "stable"),
      measured("/f1", "framework", "next"),
      measured("/f2", "framework", "next"),
      measured("/u1", "app", null),
      measured("/u2", "app", null),
      { ...measured("/none", "app", "lib/seen.ts"), attribution: null } as RouteReport,
      skipped,
    ];
    expect(sharedCulprits({ routes })).toEqual([]);
    expect(sharedCulpritNotes({ routes })).toEqual([]);
  });
});

describe("sharedCulpritNotes", () => {
  const routes = [measured("/", "app", "lib/seen.ts"), measured("/api/leak", "app", "lib/seen.ts")];
  const note =
    "lib/seen.ts (your code) is the culprit on 2 routes (/, /api/leak): the leak is in code they share, not in one route";

  it("says the culprit is shared", () => {
    expect(sharedCulpritNotes({ routes })).toEqual([note]);
  });

  it("points at the proxy when the app has one", () => {
    expect(sharedCulpritNotes({ routes, proxy: { runtime: "nodejs", matchers: ["/((?!_next).*)"] } })).toEqual([
      note,
      "this app has a proxy on the nodejs runtime, matching /((?!_next).*): it runs before every route it matches, so check what it imports",
    ]);
    expect(sharedCulpritNotes({ routes, proxy: { runtime: null, matchers: [] } })[1]).toBe(
      "this app has a proxy: it runs before every route it matches, so check what it imports"
    );
  });

  it("does not mention the proxy when nothing is shared", () => {
    expect(sharedCulpritNotes({ routes: [routes[0] as RouteReport], proxy: { runtime: "edge", matchers: [] } })).toEqual([]);
  });
});

const MB = 1024 * 1024;

function saturating(route: string, growthMb: number, finalHeapMb: number): RouteReport {
  return {
    status: "measured",
    route,
    trend: { verdict: "saturating" },
    confidence: {},
    attribution: null,
    growthPer1000Requests: growthMb * MB,
    samples: [finalHeapMb * MB],
  } as unknown as RouteReport;
}

describe("sharedSaturationNote", () => {
  it("reads routes that saturate along one curve as one finding", () => {
    // As printed by the first umami run (Next 16.4.6): growth and final heap per page.
    const routes = [
      saturating("/", 0.4, 107.7),
      saturating("/dashboard", 0.42, 108.9),
      saturating("/login", 0.39, 108.1),
      saturating("/settings/teams", 0.41, 108.8),
      saturating("/sso", 0.41, 108.1),
      saturating("/websites", 0.42, 109.0),
    ];

    const [note, ...rest] = sharedSaturationNote({ routes });

    expect(rest).toEqual([]);
    expect(note).toContain("6 routes saturate along the same curve (about +0.41 MB/1000 req, ending near 109 MB");
    expect(note).toContain("/, /dashboard, /login, /settings/teams, /sso and 1 more");
    expect(note).toContain("one finding rather than 6");
    expect(sharedCulpritNotes({ routes })).toEqual([note]);
  });

  it("stays quiet when routes share a verdict but not a curve", () => {
    // timlrx/tailwind-nextjs-starter-blog: four saturating routes, each with its own cache.
    const routes = [
      saturating("/blog/[...slug]", 0.17, 50.5),
      saturating("/blog/page/[page]", 0.28, 44.5),
      saturating("/tags/[tag]", 0.35, 47.4),
      saturating("/tags/[tag]/page/[page]", 0.33, 47.6),
    ];

    expect(sharedSaturationNote({ routes })).toEqual([]);
  });

  it("needs three routes, and ignores other verdicts", () => {
    expect(
      sharedSaturationNote({ routes: [saturating("/a", 0.4, 108), saturating("/b", 0.4, 108), skipped] })
    ).toEqual([]);
    expect(
      sharedSaturationNote({
        routes: [measured("/x", "app", "a.ts"), measured("/y", "app", "a.ts"), measured("/z", "app", "a.ts")],
      })
    ).toEqual([]);
  });
});
