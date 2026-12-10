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

  it("takes one representative, then goes round-robin over the first segments", () => {
    const segments = ["alpha", "beta", "gamma", "delta", "epsilon"];
    const routes = segments.flatMap((segment) =>
      Array.from({ length: 100 }, (_, index) => page(`/${segment}/p${String(index).padStart(3, "0")}`))
    );
    const ordered = orderForMeasuring(routes, { modeOf: staticModes() });
    expect(ordered).toHaveLength(500);
    expect(ordered[0]).toMatchObject({ tier: "static-representative", path: "/alpha/p000" });
    expect(ordered.slice(1).every((r) => r.tier === "static-member")).toBe(true);
    // One from each group before a second from any: alpha's first is the representative.
    expect(ordered.slice(1, 6).map((r) => r.path)).toEqual([
      "/alpha/p001",
      "/beta/p000",
      "/delta/p000",
      "/epsilon/p000",
      "/gamma/p000",
    ]);
    expect(new Set(ordered.slice(6, 11).map((r) => r.path.split("/")[1])).size).toBe(5);
  });

  it("keeps / in a group of its own and separates route kinds", () => {
    const routes: DiscoveredRoute[] = [
      page("/"),
      page("/docs"),
      page("/docs/x"),
      { path: "/docs/y", kind: "route-handler", dynamic: false },
    ];
    const ordered = orderForMeasuring(routes, { modeOf: staticModes() });
    expect(tiers(ordered)).toEqual([
      "static-representative:/",
      "static-representative:/docs/y",
      "static-member:/docs",
      "static-member:/docs/x",
    ]);
  });

  // Shaped like supabase www (4af253c): 17 routes run code per request, 75
  // static pages over 41 first segments, two route kinds.
  it("takes two representatives of a supabase-shaped set, and the members in the order they had", () => {
    const perRequest = Array.from({ length: 17 }, (_, i) => `/live/r${String(i).padStart(2, "0")}`);
    const statics: DiscoveredRoute[] = [];
    for (let segment = 0; segment < 41; segment += 1) {
      const name = `s${String(segment).padStart(2, "0")}`;
      statics.push(page(`/${name}`));
      if (segment < 34) {
        statics.push(page(`/${name}/more`));
      }
    }
    statics.push({ path: "/s00/handler", kind: "route-handler", dynamic: false });
    const routes = [...perRequest.map(page), ...statics];
    expect(statics).toHaveLength(76);
    const ordered = orderForMeasuring(routes, { modeOf: staticModes(perRequest) });
    expect(ordered.filter((r) => r.tier === "per-request")).toHaveLength(17);
    const reps = ordered.filter((r) => r.tier === "static-representative").map((r) => r.path);
    expect(reps).toEqual(["/s00", "/s00/handler"]);
    const members = ordered.filter((r) => r.tier === "static-member").map((r) => r.path);
    expect(members).toHaveLength(74);
    // First round: one from each first-segment group, in group order.
    expect(members.slice(0, 5)).toEqual(["/s00/more", "/s01", "/s02", "/s03", "/s04"]);
    expect(members.slice(41, 43)).toEqual(["/s01/more", "/s02/more"]);
  });

  // Shaped like mui docs: the pages router only.
  it("takes one representative of a set of pages of one kind", () => {
    const routes = Array.from({ length: 60 }, (_, i) => page(`/g${i % 18}/p${i}`));
    const ordered = orderForMeasuring(routes, { modeOf: staticModes() });
    expect(ordered.filter((r) => r.tier === "static-representative")).toHaveLength(1);
    expect(ordered.filter((r) => r.tier === "static-member")).toHaveLength(59);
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

  describe("unchanged since the base run", () => {
    const hashes = (entries: Record<string, string>) => new Map(Object.entries(entries));
    const stable = (...paths: string[]) => new Map(paths.map((p) => [p, "stable"]));

    it("puts a route with the base run's hash and a stable base verdict after every other tier", () => {
      const routes = ["/a", "/b", "/c", "/d"].map(page);
      const ordered = orderForMeasuring(routes, {
        modeOf: staticModes(["/b"]),
        history: stable("/a", "/b", "/c", "/d"),
        contentHashes: hashes({ "/a": "1", "/b": "2", "/c": "2", "/d": "1" }),
        baseContentHashes: hashes({ "/a": "1", "/b": "1", "/c": "1", "/d": "9" }),
      });
      expect(tiers(ordered)).toEqual([
        "per-request:/b",
        "static-representative:/c",
        "static-member:/d",
        "unchanged:/a",
      ]);
    });

    it("measures in the usual order when there is no hash on either side", () => {
      const routes = ["/a", "/b"].map(page);
      const base = { modeOf: staticModes(), history: stable("/a", "/b") };
      const usual = tiers(orderForMeasuring(routes, base));
      expect(tiers(orderForMeasuring(routes, { ...base, contentHashes: hashes({ "/a": "1" }) }))).toEqual(usual);
      expect(tiers(orderForMeasuring(routes, { ...base, baseContentHashes: hashes({ "/a": "1" }) }))).toEqual(usual);
    });

    it("keeps a route whose base verdict was not stable in the history tier, whatever its hash", () => {
      const routes = ["/a", "/b"].map(page);
      const ordered = orderForMeasuring(routes, {
        modeOf: staticModes(),
        history: new Map([["/a", "leak"], ["/b", "saturating"]]),
        contentHashes: hashes({ "/a": "1", "/b": "1" }),
        baseContentHashes: hashes({ "/a": "1", "/b": "1" }),
      });
      expect(tiers(ordered)).toEqual(["history:/a", "history:/b"]);
    });

    it("keeps a route the base run never saw in the history tier", () => {
      const routes = ["/a", "/new"].map(page);
      const ordered = orderForMeasuring(routes, {
        modeOf: staticModes(),
        history: stable("/a"),
        contentHashes: hashes({ "/a": "1", "/new": "1" }),
        baseContentHashes: hashes({ "/a": "1" }),
      });
      expect(tiers(ordered)).toEqual(["history:/new", "unchanged:/a"]);
    });

    it("does not choose a representative among the unchanged routes", () => {
      const routes = ["/a", "/b"].map(page);
      const ordered = orderForMeasuring(routes, {
        modeOf: staticModes(),
        history: stable("/a", "/b"),
        contentHashes: hashes({ "/a": "1", "/b": "2" }),
        baseContentHashes: hashes({ "/a": "1", "/b": "1" }),
      });
      expect(tiers(ordered)).toEqual(["static-representative:/b", "unchanged:/a"]);
    });
  });
});
