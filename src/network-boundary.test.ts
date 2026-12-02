import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * SECURITY.md promises that measuring an app sends nothing anywhere: the only
 * requests are the load against 127.0.0.1. The modules that do reach the
 * internet are the bisect's (the npm registry, api.github.com, nodejs.org), so
 * the promise holds as long as no measurement entry point imports them. This
 * follows the imports instead of trusting a list of files someone has to keep.
 */

const SRC = path.dirname(fileURLToPath(import.meta.url));

/** The modules that make requests beyond the loopback interface. */
const NETWORK_MODULES = ["next-versions.ts", "candidate-prs.ts", "node-dist.ts"];

/** What `next-leak <dir>`, `dev`, `build` and `analyze` run. */
const MEASUREMENT_ENTRIES = ["runner.ts", "build-run.ts", "bootstrap.ts", "self-check.ts", "analyze.ts", "dev-compile.ts", "dev-edits.ts"];

function localImports(file: string): string[] {
  const source = readFileSync(path.join(SRC, file), "utf8");
  const imports: string[] = [];
  for (const match of source.matchAll(/(?:from|import)\s+["'](\.\/[^"']+)["']/g)) {
    const specifier = match[1];
    if (specifier !== undefined) {
      imports.push(specifier.replace(/^\.\//, "").replace(/\.js$/, ".ts"));
    }
  }
  return imports;
}

function reachable(entry: string): Set<string> {
  const seen = new Set<string>();
  const pending = [entry];
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    if (seen.has(file)) continue;
    seen.add(file);
    pending.push(...localImports(file));
  }
  return seen;
}

describe("network boundary", () => {
  it.each(MEASUREMENT_ENTRIES)("%s reaches no module that leaves the machine", (entry) => {
    const modules = reachable(entry);
    expect(modules.size).toBeGreaterThan(1);
    expect(NETWORK_MODULES.filter((file) => modules.has(file))).toEqual([]);
  });

  it("knows where the network modules are used: the bisect only", () => {
    const viaBisect = new Set([...reachable("bisect-run.ts"), ...reachable("bisect-node.ts")]);
    expect(NETWORK_MODULES.every((file) => viaBisect.has(file))).toBe(true);
  });
});
