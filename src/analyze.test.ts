import { describe, expect, it } from "vitest";
import { formatAnalyze, runAnalyze, type AnalyzeDeps } from "./analyze.js";
import { SnapshotError, type HeapDiff } from "./heap-diff.js";

const MB = 1024 * 1024;

// The shape of the #100492 finding: the LRUCache is what holds the bytes, and
// the containers above it each hold it at almost all of their growth.
const DIFF: HeapDiff = {
  typeDeltas: [{ type: "string", deltaBytes: 6 * MB }],
  grownNodes: [
    {
      kind: "grown",
      nodeType: "object",
      name: "LRUCache",
      retainedBytes: 12 * MB,
      retainerChain: "global → cacheHandler → LRUCache",
      moduleIds: [7],
      nodeId: 2,
    },
  ],
  newNodes: [],
};

function deps(overrides: Partial<AnalyzeDeps> = {}): AnalyzeDeps & { registryDirs: string[] } {
  const registryDirs: string[] = [];
  return {
    registryDirs,
    diff: async () => DIFF,
    registry: async (dir) => {
      registryDirs.push(dir);
      return new Map([[7, "[project]/node_modules/next/dist/server/lib/incremental-cache/index.js"]]);
    },
    nextVersion: async () => "16.4.6",
    size: async () => 50 * MB,
    ...overrides,
  };
}

describe("runAnalyze", () => {
  it("diffs the pair and names the owner from the build's registry", async () => {
    const d = deps();
    const result = await runAnalyze({ baseline: "a.heapsnapshot", after: "b.heapsnapshot", appDir: "/srv/app" }, d);
    expect(d.registryDirs).toEqual(["/srv/app/.next/server"]);
    expect(result.registrySize).toBe(1);
    expect(result.attribution?.route.owner).toBe("framework");
    expect(result.nextVersion).toBe("16.4.6");
    const text = formatAnalyze(result);
    expect(text).toContain("LRUCache 12.0 MB");
    expect(text).toContain("culprit: next (framework)");
    expect(text).toContain("module registry: 1 modules");
  });

  it("without --app, says why no owner or known cause is named", async () => {
    const d = deps();
    const result = await runAnalyze({ baseline: "a.heapsnapshot", after: "b.heapsnapshot", appDir: null }, d);
    expect(d.registryDirs).toEqual([]);
    expect(result.attribution).toBeNull();
    expect(result.signatures).toEqual([]);
    const text = formatAnalyze(result);
    expect(text).toContain("no --app: owners and known causes need the build");
    expect(text).toContain("global → cacheHandler → LRUCache");
  });

  it("without --app, names no owner even when the snapshot itself locates some functions", async () => {
    const result = await runAnalyze(
      { baseline: "a.heapsnapshot", after: "b.heapsnapshot", appDir: null },
      deps({ locations: async () => new Map([["1:2:3", "node_modules/next/dist/server/next-server.js"]]) })
    );
    expect(result.attribution).toBeNull();
    expect(formatAnalyze(result)).not.toContain("(framework)");
  });

  it("names a build without sourcemaps and a missing next version", async () => {
    const result = await runAnalyze(
      { baseline: "a", after: "b", appDir: "/srv/app" },
      deps({ registry: async () => new Map(), nextVersion: async () => null })
    );
    const text = formatAnalyze(result);
    expect(text).toContain("no sourcemaps this can read in .next/server");
    expect(text).toContain("experimental.serverSourceMaps");
    expect(text).toContain("next's package.json not found");
  });

  it("names owners from sourcemaps when the build has no module registry", async () => {
    const located: HeapDiff = {
      ...DIFF,
      grownNodes: DIFF.grownNodes.map((finding) => ({
        ...finding,
        moduleIds: [],
        codeLocations: [{ script: "/srv/app/.next/server/app/api/leak/route.js", line: 0, column: 346 }],
      })),
    };
    const asked: Array<string | null> = [];
    const result = await runAnalyze(
      { baseline: "a", after: "b", appDir: "/srv/app" },
      deps({
        diff: async () => located,
        registry: async () => new Map(),
        locations: async (_diff, appDir) => {
          asked.push(appDir);
          return new Map([["/srv/app/.next/server/app/api/leak/route.js:0:346", "webpack://app/./lib/store.ts"]]);
        },
      })
    );
    expect(asked).toEqual(["/srv/app"]);
    expect(result.locatedSources).toBe(1);
    expect(result.attribution?.route).toMatchObject({ owner: "app", source: "lib/store.ts" });
    const text = formatAnalyze(result);
    expect(text).toContain("owners from sourcemaps: 1 of the functions in retainer chains resolved");
    expect(text).toContain("culprit: lib/store.ts (your code)");
  });

  it("says when nothing grew", async () => {
    const result = await runAnalyze(
      { baseline: "a", after: "b", appDir: null },
      deps({ diff: async () => ({ typeDeltas: [], grownNodes: [], newNodes: [] }) })
    );
    expect(formatAnalyze(result)).toContain("nothing grew between the two snapshots");
  });

  it("turns a missing file into a SnapshotError naming it", async () => {
    const failing = deps({
      size: async () => {
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      },
    });
    await expect(runAnalyze({ baseline: "missing.heapsnapshot", after: "b", appDir: null }, failing)).rejects.toThrow(
      SnapshotError
    );
    await expect(runAnalyze({ baseline: "missing.heapsnapshot", after: "b", appDir: null }, failing)).rejects.toThrow(
      /cannot read the snapshot .*missing\.heapsnapshot/
    );
  });
});
