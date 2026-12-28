import { describe, expect, it } from "vitest";
import {
  canariesBetween,
  compareUrl,
  fetchNextVersions,
  parseRange,
  versionsBetween,
} from "./next-versions.js";

const REGISTRY = {
  versions: Object.fromEntries(
    [
      "16.3.8",
      "16.4.0-canary.1",
      "16.4.0-canary.2",
      "16.4.0-rc.0",
      "16.4.0",
      "16.4.1",
      "16.4.2",
      "16.4.3",
      "16.4.4-canary.0",
      "16.5.0-experimental.1",
      "16.5.0",
      "not-a-version",
    ].map((version) => [version, {}])
  ),
};

describe("parseRange", () => {
  it("reads <good>..<bad>", () => {
    expect(parseRange("16.4.2..16.4.3")).toEqual({ good: "16.4.2", bad: "16.4.3" });
    expect(parseRange("16.4.0..16.5.0-canary.61")).toEqual({ good: "16.4.0", bad: "16.5.0-canary.61" });
  });

  it("drops the v of a tag, which the registry does not use", () => {
    expect(parseRange("v16.4.2..v16.4.3")).toEqual({ good: "16.4.2", bad: "16.4.3" });
    expect(parseRange("v22.12.0..22.20.0", "Node.js")).toEqual({ good: "22.12.0", bad: "22.20.0" });
  });

  it("says what is wrong with anything else", () => {
    expect(parseRange("16.4.2")).toMatch(/not a range/);
    expect(parseRange("16.4.2..16.4.3..16.4.4")).toMatch(/not a range/);
    expect(parseRange("16.4..16.4.3")).toMatch(/two exact Next.js versions/);
    expect(parseRange("16.4.2..16.4")).toMatch(/two exact Next.js versions/);
    expect(parseRange("16.4.3..16.4.2")).toBe("the good end (16.4.3) has to come before the bad end (16.4.2)");
    expect(parseRange("16.4.3..16.4.3")).toMatch(/has to come before/);
  });
});

describe("versionsBetween", () => {
  it("takes stable releases after the good end, up to the bad one, in order", () => {
    expect(versionsBetween(REGISTRY, { good: "16.4.0", bad: "16.4.3" }, { canary: false })).toEqual([
      "16.4.1",
      "16.4.2",
      "16.4.3",
    ]);
  });

  it("adds canaries, not betas, release candidates or experiments, when asked", () => {
    expect(versionsBetween(REGISTRY, { good: "16.3.8", bad: "16.5.0" }, { canary: true })).toEqual([
      "16.4.0-canary.1",
      "16.4.0-canary.2",
      "16.4.0",
      "16.4.1",
      "16.4.2",
      "16.4.3",
      "16.4.4-canary.0",
      "16.5.0",
    ]);
  });
});

describe("fetchNextVersions", () => {
  it("asks for the abbreviated document and returns its versions", async () => {
    let seen: { url: string; accept: unknown } | undefined;
    const document = await fetchNextVersions(async (url, init) => {
      seen = { url, accept: (init.headers as Record<string, string>)["accept"] };
      return new Response(JSON.stringify({ versions: { "16.4.2": {} } }));
    });
    expect(seen).toEqual({ url: "https://registry.npmjs.org/next", accept: "application/vnd.npm.install-v1+json" });
    expect(Object.keys(document.versions)).toEqual(["16.4.2"]);
  });

  it("fails clearly on an error status or a document without versions", async () => {
    await expect(fetchNextVersions(async () => new Response("", { status: 503 }))).rejects.toThrow(
      "the npm registry answered 503 for next's versions"
    );
    await expect(fetchNextVersions(async () => new Response("{}"))).rejects.toThrow("has no version list");
    await expect(
      fetchNextVersions(async () => new Response(JSON.stringify({ versions: null })))
    ).rejects.toThrow("has no version list");
  });
});

describe("compareUrl", () => {
  it("links the two release tags", () => {
    expect(compareUrl("16.4.2", "16.4.3")).toBe("https://github.com/vercel/next.js/compare/v16.4.2...v16.4.3");
  });
});

describe("canariesBetween", () => {
  it("lists the canaries between a release and the next minor, no betas or stables", () => {
    expect(canariesBetween(REGISTRY, "16.3.8", "16.4.0")).toEqual(["16.4.0-canary.1", "16.4.0-canary.2"]);
  });

  it("finds none between adjacent patch releases", () => {
    expect(canariesBetween(REGISTRY, "16.4.2", "16.4.3")).toEqual([]);
  });
});
