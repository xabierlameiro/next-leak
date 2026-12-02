import { describe, expect, it } from "vitest";
import type { RouteReport } from "./run-types.js";
import { sharedCulpritNotes, sharedCulprits } from "./shared-culprit.js";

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
