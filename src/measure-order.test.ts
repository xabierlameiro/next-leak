import { describe, expect, it } from "vitest";
import type { DiscoveredRoute } from "./manifests.js";
import { orderForMeasuring } from "./measure-order.js";

const page = (path: string): DiscoveredRoute => ({ path, kind: "page", dynamic: path.includes("[") });
const staticModes = (perRequest: readonly string[] = [], revalidated: readonly string[] = []) =>
  (route: DiscoveredRoute) =>
    perRequest.includes(route.path) ? "per-request" : revalidated.includes(route.path) ? "revalidated" : "static";

const tiers = (ordered: ReturnType<typeof orderForMeasuring>) => ordered.map((r) => `${r.tier}:${r.path}`);

describe("orderForMeasuring", () => {
  it("puts routes a base run flagged, and routes it never saw, first", () => {
    const routes = ["/a", "/b", "/c", "/d", "/e", "/f", "/g"].map(page);
    const history = new Map([
      ["/a", "stable"],
      ["/b", "leak"],
      ["/c", "died-of-memory"],
      ["/d", "stable"],
      ["/e", "pressure"],
      ["/f", "inconclusive"],
    ]);
    const ordered = orderForMeasuring(routes, { modeOf: staticModes(["/a"]), history });
    expect(tiers(ordered)).toEqual([
      "history:/b",
      "history:/c",
      "history:/e",
      "history:/f",
      "history:/g",
      "per-request:/a",
      "static-representative:/d",
    ]);
  });

  it("flags saturating and died-of-heap too", () => {
    const history = new Map([
      ["/a", "saturating"],
      ["/b", "died-of-heap"],
      ["/c", "stable"],
    ]);
    const ordered = orderForMeasuring(["/a", "/b", "/c"].map(page), { modeOf: staticModes(), history });
    expect(ordered.map((r) => r.tier)).toEqual(["history", "history", "static-representative"]);
  });

  it("flags nothing from an empty or absent history", () => {
    const routes = ["/a", "/b"].map(page);
    for (const history of [undefined, new Map<string, string>()]) {
      const ordered = orderForMeasuring(routes, { modeOf: staticModes(["/a", "/b"]), history });
      expect(ordered.every((r) => r.tier === "per-request")).toBe(true);
    }
  });

  it("counts revalidated as per-request, each route its own group", () => {
    const routes = ["/blog/a", "/blog/b", "/blog/c"].map(page);
    const ordered = orderForMeasuring(routes, { modeOf: staticModes(["/blog/a"], ["/blog/b"]) });
    expect(tiers(ordered)).toEqual([
      "per-request:/blog/a",
      "per-request:/blog/b",
      "static-representative:/blog/c",
    ]);
  });

  it("takes one representative per first segment, then goes round-robin", () => {
    const segments = ["alpha", "beta", "gamma", "delta", "epsilon"];
    const routes = segments.flatMap((segment) =>
      Array.from({ length: 100 }, (_, index) => page(`/${segment}/p${String(index).padStart(3, "0")}`))
    );
    const ordered = orderForMeasuring(routes, { modeOf: staticModes() });
    expect(ordered).toHaveLength(500);
    expect(ordered.slice(0, 5).map((r) => r.tier)).toEqual(Array(5).fill("static-representative"));
    expect(ordered.slice(0, 5).map((r) => r.path)).toEqual(
      ["alpha", "beta", "delta", "epsilon", "gamma"].map((s) => `/${s}/p000`)
    );
    expect(ordered.slice(5).every((r) => r.tier === "static-member")).toBe(true);
    // One from each group before a second from any.
    const firstRound = ordered.slice(5, 10).map((r) => r.path.split("/")[1]);
    expect(new Set(firstRound).size).toBe(5);
    expect(ordered.slice(5, 10).every((r) => r.path.endsWith("/p001"))).toBe(true);
    expect(ordered.slice(10, 15).every((r) => r.path.endsWith("/p002"))).toBe(true);
  });

  it("keeps / in a group of its own and separates router kinds", () => {
    const routes: DiscoveredRoute[] = [
      page("/"),
      page("/docs"),
      page("/docs/x"),
      { path: "/docs/y", kind: "route-handler", dynamic: false },
    ];
    const ordered = orderForMeasuring(routes, { modeOf: staticModes() });
    expect(tiers(ordered)).toEqual([
      "static-representative:/",
      "static-representative:/docs",
      "static-representative:/docs/y",
      "static-member:/docs/x",
    ]);
  });

  it("uses a configured route as the representative of its group", () => {
    const routes = ["/docs/a", "/docs/b", "/docs/c"].map(page);
    const ordered = orderForMeasuring(routes, { modeOf: staticModes(), configured: ["/docs/c"] });
    expect(tiers(ordered)).toEqual([
      "static-representative:/docs/c",
      "static-member:/docs/a",
      "static-member:/docs/b",
    ]);
  });

  it("gives the same output for any input order", () => {
    const routes = Array.from({ length: 60 }, (_, i) => page(`/s${i % 4}/p${i}`)).concat(
      page("/"),
      page("/live"),
      page("/new")
    );
    const input = {
      modeOf: staticModes(["/live"]),
      history: new Map([
        ...routes.filter((r) => r.path !== "/new").map((r): [string, string] => [r.path, "stable"]),
        ["/s1/p1", "leak"],
      ]),
      configured: ["/s2/p6"],
    };
    const expected = orderForMeasuring(routes, input);
    const rotated = [...routes.slice(17), ...routes.slice(0, 17)];
    for (const shuffled of [[...routes].reverse(), rotated]) {
      expect(orderForMeasuring(shuffled, input)).toEqual(expected);
    }
    // "/new" is missing from a non-empty history.
    expect(expected.find((r) => r.path === "/new")?.tier).toBe("history");
    expect(expected.find((r) => r.path === "/s2/p6")?.tier).toBe("static-representative");
  });

  it("does not modify its input and returns every route once", () => {
    const routes = ["/b", "/a"].map(page);
    const ordered = orderForMeasuring(routes, { modeOf: staticModes() });
    expect(routes.map((r) => r.path)).toEqual(["/b", "/a"]);
    expect(ordered.map((r) => r.path).sort()).toEqual(["/a", "/b"]);
  });
});
