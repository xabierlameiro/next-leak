import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { HeapDiff } from "./heap-diff.js";
import { knownCausesInRange, loadSignatures, matchSignatures, readNextVersion } from "./signatures.js";

const testSignature = {
  id: "test-sig",
  title: "test signature",
  nextRange: ">=15.0.0 <16.1.0",
  cause: "because",
  issue: "https://github.com/vercel/next.js/issues/1",
  historical: true,
  trigger: "a fetch under load",
  match: { chainIncludes: "undici" },
};

function diffWithChain(chain: string): HeapDiff {
  return {
    typeDeltas: [{ type: "ArrayBuffer", deltaBytes: 5_000_000 }],
    grownNodes: [
      {
        kind: "grown",
        nodeType: "object",
        name: "Array",
        retainedBytes: 1,
        retainerChain: chain,
        moduleIds: [],
      },
    ],
    newNodes: [],
  };
}

describe("loadSignatures", () => {
  it("validates the built-in catalog at load time", () => {
    const signatures = loadSignatures();
    expect(signatures.length).toBeGreaterThan(0);
  });

  it("fails loudly on malformed entries", () => {
    expect(() => loadSignatures([{ id: "broken" }])).toThrow();
    expect(() =>
      loadSignatures([{ ...testSignature, nextRange: "not-a-range" }])
    ).toThrow();
    expect(() => loadSignatures([{ ...testSignature, match: {} }])).toThrow();
  });
});

describe("matchSignatures", () => {
  const signatures = loadSignatures([testSignature]);

  it("matches when the version satisfies the range and the chain hits", () => {
    const matched = matchSignatures(diffWithChain("x <- undici:Client <- y"), "16.0.1", signatures);
    expect(matched).toEqual([
      {
        id: "test-sig",
        title: "test signature",
        cause: "because",
        issue: "https://github.com/vercel/next.js/issues/1",
        historical: true,
      },
    ]);
  });

  it("never matches on unknown or out-of-range versions", () => {
    const diff = diffWithChain("x <- undici:Client <- y");
    expect(matchSignatures(diff, null, signatures)).toEqual([]);
    expect(matchSignatures(diff, "16.1.0", signatures)).toEqual([]);
    expect(matchSignatures(diff, "not-a-version", signatures)).toEqual([]);
  });

  it("supports type-delta rules", () => {
    const byDelta = loadSignatures([
      {
        ...testSignature,
        id: "delta-sig",
        match: { typeDeltaAbove: { type: "ArrayBuffer", bytes: 1_000_000 } },
      },
    ]);
    expect(matchSignatures(diffWithChain("no hit"), "16.0.0", byDelta)).toHaveLength(1);
  });
});

describe("readNextVersion", () => {
  it("reads the version from the standalone bundle", async () => {
    const appDir = await mkdtemp(path.join(tmpdir(), "next-leak-version-"));
    const pkgDir = path.join(appDir, ".next", "standalone", "node_modules", "next");
    await mkdir(pkgDir, { recursive: true });
    await writeFile(path.join(pkgDir, "package.json"), JSON.stringify({ version: "16.0.1" }));
    expect(await readNextVersion(appDir)).toBe("16.0.1");
  });

  it("returns null when no next package is present", async () => {
    const appDir = await mkdtemp(path.join(tmpdir(), "next-leak-version-"));
    expect(await readNextVersion(appDir)).toBeNull();
  });
});

// Signature annotations end up in public issue drafts: a silently loosened
// match rule would attach the wrong known cause to someone's report.
describe("signature matching precision", () => {
  const chainSig = loadSignatures([testSignature]);
  const deltaSig = loadSignatures([
    {
      ...testSignature,
      id: "delta-sig",
      match: { typeDeltaAbove: { type: "ArrayBuffer", bytes: 2_000_000 } },
    },
  ]);

  it("requires the chain substring to actually appear", () => {
    expect(matchSignatures(diffWithChain("undici"), "16.0.0", chainSig)).toHaveLength(1);
    expect(matchSignatures(diffWithChain("undic"), "16.0.0", chainSig)).toHaveLength(0);
    expect(matchSignatures(diffWithChain("UNDICI"), "16.0.0", chainSig)).toHaveLength(0);
  });

  it("matches type deltas at or above the threshold, and only for that type", () => {
    const withDelta = (type: string, deltaBytes: number) => ({
      typeDeltas: [{ type, deltaBytes }],
      grownNodes: [],
      newNodes: [],
    });
    expect(matchSignatures(withDelta("ArrayBuffer", 2_000_000), "16.0.0", deltaSig)).toHaveLength(1);
    expect(matchSignatures(withDelta("ArrayBuffer", 1_999_999), "16.0.0", deltaSig)).toHaveLength(0);
    expect(matchSignatures(withDelta("string", 9_000_000), "16.0.0", deltaSig)).toHaveLength(0);
  });

  it("checks new nodes' chains too, not only grown ones", () => {
    const diff = {
      typeDeltas: [],
      grownNodes: [],
      newNodes: [
        {
          kind: "new" as const,
          nodeType: "object",
          name: "n",
          retainedBytes: 1,
          retainerChain: "x <- undici:Client",
          moduleIds: [],
        },
      ],
    };
    expect(matchSignatures(diff, "16.0.0", chainSig)).toHaveLength(1);
  });

  it("gates strictly on the declared range boundaries", () => {
    const diff = diffWithChain("undici");
    // range is ">=15.0.0 <16.1.0"
    expect(matchSignatures(diff, "15.0.0", chainSig)).toHaveLength(1);
    expect(matchSignatures(diff, "14.9.9", chainSig)).toHaveLength(0);
    expect(matchSignatures(diff, "16.0.999", chainSig)).toHaveLength(1);
    expect(matchSignatures(diff, "16.1.0", chainSig)).toHaveLength(0);
  });

  it("carries every field the report prints", () => {
    const [matched] = matchSignatures(diffWithChain("undici"), "16.0.0", chainSig);
    expect(matched).toEqual({
      id: "test-sig",
      title: "test signature",
      cause: "because",
      issue: "https://github.com/vercel/next.js/issues/1",
      historical: true,
    });
  });

  it("ships a catalog whose entries are all well-formed and linked to their source", () => {
    for (const signature of loadSignatures()) {
      // A Next.js issue, or Node's own documentation for a cause that lives in Node.
      expect(signature.issue).toMatch(/^https:\/\/(github\.com\/vercel\/next\.js|nodejs\.org\/api)\//);
      expect(signature.cause.length).toBeGreaterThan(20);
      expect(typeof signature.historical).toBe("boolean");
    }
  });

  it("rejects malformed entries field by field", () => {
    expect(() => loadSignatures([{ ...testSignature, issue: "not-a-url" }])).toThrow();
    expect(() => loadSignatures([{ ...testSignature, id: "" }])).toThrow();
    expect(() => loadSignatures([{ ...testSignature, historical: "yes" }])).toThrow();
    expect(() => loadSignatures([{ ...testSignature, extra: 1 }])).toThrow();
  });
});

describe("readNextVersion fallbacks", () => {
  it("falls back to the app's own node_modules when there is no standalone bundle", async () => {
    const { mkdir, mkdtemp, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const pathModule = await import("node:path");
    const appDir = await mkdtemp(pathModule.join(tmpdir(), "next-leak-version-"));
    const pkgDir = pathModule.join(appDir, "node_modules", "next");
    await mkdir(pkgDir, { recursive: true });
    await writeFile(pathModule.join(pkgDir, "package.json"), JSON.stringify({ version: "15.4.2" }));
    expect(await readNextVersion(appDir)).toBe("15.4.2");
  });

  it("returns null when the package.json has no version field", async () => {
    const { mkdir, mkdtemp, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const pathModule = await import("node:path");
    const appDir = await mkdtemp(pathModule.join(tmpdir(), "next-leak-version-"));
    const pkgDir = pathModule.join(appDir, "node_modules", "next");
    await mkdir(pkgDir, { recursive: true });
    await writeFile(pathModule.join(pkgDir, "package.json"), JSON.stringify({ name: "next" }));
    expect(await readNextVersion(appDir)).toBeNull();
  });
});

describe("shipped catalog contents", () => {
  it("marks each seeded signature with its real historical status", () => {
    const byId = new Map(loadSignatures().map((signature) => [signature.id, signature]));
    // #90433 was fixed upstream; #94919 in 16.3.0; #100492 is open.
    expect(byId.get("standalone-fetch-undici-retention")?.historical).toBe(true);
    expect(byId.get("rsc-render-tree-per-request")?.historical).toBe(true);
    expect(byId.get("rsc-render-tree-per-request")?.nextRange).toBe(">=15.0.0 <16.3.0");
    expect(byId.get("use-cache-default-handler-slab")?.historical).toBe(false);
  });

  it("reads retained response buffers as native memory held through undici", () => {
    const MB = 1024 * 1024;
    const ids = (chain: string, nativeBytes: number) =>
      matchSignatures(
        { ...diffWithChain(chain), typeDeltas: [{ type: "native", deltaBytes: nativeBytes }] },
        "15.3.0"
      ).map((signature) => signature.id);
    expect(ids("undici <- fetch", 64 * MB)).toContain("standalone-fetch-undici-retention");
    // Undici under keep-alive load, and a store of buffers of the app's own.
    expect(ids("undici <- fetch", MB)).toEqual([]);
    expect(ids("system / Context#object[.cache]", 64 * MB)).toEqual([]);
  });

  // `v8.writeHeapSnapshot` on Node 22: any other name is a rule that never fires.
  it("only waits for node types V8 snapshots have", () => {
    const types = ["hidden", "array", "string", "object", "code", "closure", "regexp", "number", "native", "synthetic", "concatenated string", "sliced string", "symbol", "bigint", "object shape"];
    for (const signature of loadSignatures()) {
      if (signature.match.typeDeltaAbove !== undefined) {
        expect(types, signature.id).toContain(signature.match.typeDeltaAbove.type);
      }
    }
  });
});

// The top findings and type deltas of a run on the vercel/next.js#100492
// reproduction (16.4.6, 8,000 distinct URLs).
describe("use cache slab signature", () => {
  const MB = 1024 * 1024;
  const slabDiff = (nativeBytes: number, chain = "system / Context#object[.memoryCache] <- #closure[.context]"): HeapDiff => ({
    typeDeltas: [
      { type: "native", deltaBytes: nativeBytes },
      { type: "object", deltaBytes: 3.5 * MB },
    ],
    grownNodes: [
      { kind: "grown", nodeType: "object", name: "LRUCache", retainedBytes: 67.9 * MB, retainerChain: chain, moduleIds: [] },
    ],
    newNodes: [],
  });
  const ids = (diff: HeapDiff, version: string) => matchSignatures(diff, version).map((signature) => signature.id);

  it("matches the measured diff on the measured versions", () => {
    expect(ids(slabDiff(62.5 * MB), "16.4.6")).toContain("use-cache-default-handler-slab");
    expect(ids(slabDiff(62.5 * MB), "16.5.0-canary.61")).toContain("use-cache-default-handler-slab");
  });

  it("needs both the handler in the chain and the native growth", () => {
    expect(ids(slabDiff(1 * MB), "16.4.6")).not.toContain("use-cache-default-handler-slab");
    expect(ids(slabDiff(62.5 * MB, "Server#object[._events]"), "16.4.6")).not.toContain("use-cache-default-handler-slab");
  });

  it("stays out of versions nobody measured", () => {
    expect(ids(slabDiff(62.5 * MB), "16.3.6")).toEqual([]);
  });
});

// Chains taken from runs on the two reproductions: vercel/next.js#97938
// (16.3.4, Node 22.23) and #99983 (next dev 16.4.6 and 16.5.0-canary.17).
describe("signatures matched by chain alone", () => {
  const diffWith = (chain: string): HeapDiff => ({
    typeDeltas: [{ type: "native", deltaBytes: 40 * 1024 * 1024 }],
    grownNodes: [],
    newNodes: [{ kind: "new", nodeType: "array", name: "", retainedBytes: 40 * 1024 * 1024, retainerChain: chain, moduleIds: [] }],
  });
  const ids = (chain: string, version: string) => matchSignatures(diffWith(chain), version).map((signature) => signature.id);
  const SIGNALS =
    "Set#object[.table] <- system / Context#object[.gcPersistentSignals] <- transferableAbortController#closure[.context]";
  const CHANNELS =
    "Map#object[.table] <- system / Context#object[.reactDebugChannelsByHtmlRequestId] <- setReactDebugChannelForHtmlRequest#closure[.context]";

  it("names the AbortSignal composites on the releases that leaked them", () => {
    expect(ids(SIGNALS, "16.3.4")).toEqual(["use-cache-abort-signal-composites"]);
    expect(ids(SIGNALS, "16.3.0")).toEqual(["use-cache-abort-signal-composites"]);
    // Node's set holds any app's composites too: past the fix it is not this cause.
    expect(ids(SIGNALS, "16.3.5")).toEqual([]);
    expect(ids(SIGNALS, "16.2.6")).toEqual([]);
  });

  it("names the dev server's debug channels on the measured versions", () => {
    expect(ids(CHANNELS, "16.4.0")).toEqual(["dev-react-debug-channels"]);
    expect(ids(CHANNELS, "16.5.0-canary.17")).toEqual(["dev-react-debug-channels"]);
    expect(ids(CHANNELS, "16.3.6")).toEqual([]);
  });

  it("names the sandbox's timeout ids before the fix", () => {
    // The chain next-leak printed on the vercel/next.js#95094 reproduction.
    const TIMEOUTS =
      "TimeoutsManager#object[.resources] <- system / Context#object[.timeoutsManager] <- destroy#closure[.context]";
    expect(ids(TIMEOUTS, "16.2.4")).toEqual(["middleware-sandbox-timeout-ids"]);
    expect(ids(TIMEOUTS, "16.3.0")).toEqual([]);
    expect(ids(SIGNALS, "16.2.4")).toEqual([]);
  });

  it("names undici's abort listener on the releases that keep it", () => {
    // The chain of a run on a proxy.ts calling axios with AbortSignal.timeout (16.3.5, Node 22.23).
    const LISTENER =
      "system / Context#object[.previous] <- abort#closure[.context] <- Listener#object[.callback] <- Object#object[.next] " +
      "<- #array[.6] <- Map#object[.table] <- AbortSignal#object[.<symbol kEvents>]";
    // The same build, measured again, reached it from the registry's side.
    const HELD =
      "system / Context#object[.previous] <- abort#closure[.context] <- Object#object[.abort] <- system / WeakCell#hidden[.1]";
    expect(ids(HELD, "16.3.5")).toEqual(["proxy-fetch-abort-listener-cycle"]);
    expect(ids(LISTENER, "16.3.5")).toEqual(["proxy-fetch-abort-listener-cycle"]);
    expect(ids(LISTENER, "16.4.0-canary.29")).toEqual(["proxy-fetch-abort-listener-cycle"]);
    expect(ids(LISTENER, "15.3.0")).toEqual([]);
    expect(ids(SIGNALS, "16.3.5")).toEqual([]);
  });

  it("names the awaiter of after(), and not the abort listeners of the requests it keeps", () => {
    // The two chains of one run on the vercel/next.js#98561 reproduction (16.5.1, Node 22.23).
    const AWAITER =
      "AwaiterMulti#object[.promises] <- AwaiterOnce#object[.awaiter] <- system / Context#object[.this] <- #closure[.context] " +
      "<- Object#object[.waitUntil]";
    const LISTENER =
      "system / Context#object[.previous] <- abort#closure[.context] <- Listener#object[.callback] <- Object#object[.next] " +
      "<- #array[.6] <- Map#object[.table] <- AbortSignal#object[.<symbol kEvents>]";
    const node = (retainerChain: string, megabytes: number) => ({
      kind: "grown" as const,
      nodeType: "object",
      name: "",
      retainedBytes: megabytes * 1024 * 1024,
      retainerChain,
      moduleIds: [],
    });
    const matched = (nodes: ReturnType<typeof node>[], version: string) =>
      matchSignatures({ typeDeltas: [], grownNodes: nodes, newNodes: [] }, version).map((signature) => signature.id);
    expect(matched([node(AWAITER, 1223.4), node(LISTENER, 1)], "16.5.1")).toEqual(["after-unsettled-promise"]);
    expect(matched([node(AWAITER, 1223.4)], "16.6.0-canary.6")).toEqual(["after-unsettled-promise"]);
    expect(matched([node(AWAITER, 1223.4)], "16.3.5")).toEqual([]);
    // Two causes of comparable size are both named.
    expect(matched([node(AWAITER, 12), node(LISTENER, 8)], "16.5.1")).toEqual([
      "proxy-fetch-abort-listener-cycle",
      "after-unsettled-promise",
    ]);
  });

  it("does not name a cause that holds a fraction of what grew", () => {
    // A route handler with uncleared 60 s timers and no proxy (16.4.1, Node 22.24).
    const HELD =
      "system / Context#object[.previous] <- abort#closure[.context] <- Object#object[.abort] <- system / WeakCell#hidden[.1]";
    const matched = (listenerBytes: number, kind: "grown" | "new") => {
      const timers = { kind, nodeType: "object", name: "TimersList", retainedBytes: 1000, retainerChain: "", moduleIds: [] };
      const listener = { ...timers, kind: "grown" as const, name: "system / Context", retainedBytes: listenerBytes, retainerChain: HELD };
      return matchSignatures(
        { typeDeltas: [], grownNodes: kind === "grown" ? [timers, listener] : [listener], newNodes: kind === "new" ? [timers] : [] },
        "16.4.1"
      ).map((signature) => signature.id);
    };
    expect(matched(42, "grown")).toEqual([]);
    expect(matched(99, "new")).toEqual([]);
    expect(matched(100, "grown")).toEqual(["proxy-fetch-abort-listener-cycle"]);
  });

  it("names the shared cache controls of ISR paths", () => {
    // The chain of the vercel/next.js#99335 reproduction on 16.4.0-canary.50.
    const CONTROLS =
      "Map#object[.table] <- system / PropertyArray#hidden[.2] <- SharedCacheControls#closure[.properties] <- system / Context#object[.1]";
    expect(ids(CONTROLS, "16.4.0-canary.50")).toEqual(["isr-shared-cache-controls"]);
    expect(ids(CONTROLS, "16.2.4")).toEqual([]);
  });

  it("names marks and measures left in Node's performance timeline", () => {
    // The chain next-leak printed for cal.com's /api/version on Next 16.4.3.
    const MEASURES =
      "system / Context#object[.measureEntryBuffer] <- getEntriesByType#closure[.context] <- (object properties)#array[.34] <- PerformanceObserverEntryList#object[.properties]";
    expect(ids(MEASURES, "16.4.3")).toEqual(["perf-hooks-entries-never-cleared"]);
    expect(ids("system / Context#object[.markEntryBuffer] <- mark#closure[.context]", "15.5.0")).toEqual([
      "perf-hooks-entries-never-cleared",
    ]);
    expect(ids("PerformanceObserverEntryList#object[.properties]", "16.4.3")).toEqual([]);
  });

  it("marks the fixed one historical and the open one not", () => {
    const byId = new Map(loadSignatures().map((signature) => [signature.id, signature]));
    expect(byId.get("use-cache-abort-signal-composites")?.historical).toBe(true);
    expect(byId.get("dev-react-debug-channels")?.historical).toBe(false);
  });
});

describe("knownCausesInRange", () => {
  const none = new Set<string>();

  it("lists #97938 with its fix on 16.3.2", () => {
    const causes = knownCausesInRange("16.3.2", "server", none);
    expect(causes.find((cause) => cause.issue.endsWith("/97938"))).toMatchObject({
      id: "use-cache-abort-signal-composites",
      fixedIn: "16.3.5",
    });
  });

  it("marks an open cause with a null fix", () => {
    const causes = knownCausesInRange("16.4.6", "server", none);
    expect(causes.find((cause) => cause.issue.endsWith("/100492"))?.fixedIn).toBeNull();
  });

  it("leaves a dev-only cause out of a server run, and lists it on dev", () => {
    expect(knownCausesInRange("16.4.6", "server", none).map((cause) => cause.id)).not.toContain("dev-react-debug-channels");
    expect(knownCausesInRange("16.4.6", "dev", none).map((cause) => cause.id)).toEqual(["dev-react-debug-channels"]);
  });

  it("adds nothing outside every range", () => {
    expect(knownCausesInRange("17.0.0", "server", none)).toEqual([]);
    expect(knownCausesInRange("17.0.0", "dev", none)).toEqual([]);
  });

  it("does not repeat a cause a route matched", () => {
    const ids = knownCausesInRange("16.3.2", "server", new Set(["use-cache-abort-signal-composites"])).map((cause) => cause.id);
    expect(ids).not.toContain("use-cache-abort-signal-composites");
  });

  it("adds nothing when the version is unknown", () => {
    expect(knownCausesInRange(null, "server", none)).toEqual([]);
    expect(knownCausesInRange("not a version", "server", none)).toEqual([]);
  });

  it("only counts Next.js issues", () => {
    const ids = knownCausesInRange("16.4.3", "server", none).map((cause) => cause.id);
    expect(ids).not.toContain("perf-hooks-entries-never-cleared");
  });

  it("gives every catalog entry a trigger", () => {
    for (const signature of loadSignatures()) {
      expect(signature.trigger.length).toBeGreaterThan(0);
    }
  });
});
