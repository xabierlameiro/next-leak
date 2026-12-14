import path from "node:path";
import { describe, expect, it } from "vitest";
import { aliasCandidates } from "./aliases.js";
import { parseSource } from "./ast.js";
import { compareOrdinal } from "./project.js";
import { patternCovers } from "./routes.js";
import { firstComment } from "./scan.js";

describe("scan fixes", () => {
  it("replaces every `*` of a paths target, not only the first", () => {
    const aliases = { baseUrl: null, paths: [{ pattern: "@/*", targets: [path.resolve("/r/*/dir/*")] }] };
    expect(aliasCandidates("@/lib", aliases)).toEqual([path.resolve("/r/lib/dir/lib")]);
  });

  it("orders names byte-wise, as sort() without a compare did", () => {
    expect(["b", "a", "B", "_", "é"].sort(compareOrdinal)).toEqual(["B", "_", "a", "b", "é"]);
  });

  it("reads the leading line comments in linear time", () => {
    expect(firstComment("// a\n  // b\ncode // c\n")).toBe("// a\n  // b\n");
    expect(firstComment("code")).toBe("");
    expect(firstComment("// only")).toBe("// only");
    const started = performance.now();
    firstComment(`${" ".repeat(50_000)}x`);
    firstComment(`${"//\n".repeat(20_000)} \n`.repeat(1));
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("strips the position the parser appends and nothing else", () => {
    const result = parseSource("const = ;", "a.js");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.failure.message).not.toMatch(/\(\d+:\d+\)\s*$/);
  });

  it("matches route patterns without regex backtracking", () => {
    expect(patternCovers("/dashboard/:path*", "/dashboard/x")).toBe(true);
    expect(patternCovers("/api/:id?", "/api")).toBe(true);
    expect(patternCovers("/docs/**", "/docs/a")).toBe(true);
    expect(patternCovers("/a/:1x", "/a")).toBeNull();
    expect(patternCovers("/:".repeat(20_000), "/")).toBeNull();
  });
});
