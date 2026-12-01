import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * SECURITY.md tells a reader which environment variables next-leak reads and
 * which hosts its code names. Scanners report both; a table that drifts from
 * the code is worse than none. These tests read the source, not a list.
 */

const SRC = path.dirname(fileURLToPath(import.meta.url));
const POLICY = readFileSync(path.join(SRC, "..", "SECURITY.md"), "utf8");

/** Source files that ship: not tests, fixtures or the calibration corpus. */
function shippedSources(): Array<{ file: string; text: string }> {
  return readdirSync(SRC)
    .filter((file) => file.endsWith(".ts"))
    .filter((file) => !file.endsWith(".test.ts") && !file.endsWith(".fixture.ts"))
    .map((file) => ({ file, text: readFileSync(path.join(SRC, file), "utf8") }));
}

/** Environment variable names a file reads, string constants resolved. */
export function envNamesIn(text: string): string[] {
  const constants = new Map<string, string>();
  for (const match of text.matchAll(/const\s+([A-Z_][A-Z0-9_]*)\s*=\s*"([A-Z_][A-Z0-9_]*)"/g)) {
    if (match[1] !== undefined && match[2] !== undefined) constants.set(match[1], match[2]);
  }
  const names = new Set<string>();
  for (const match of text.matchAll(/\benv\??\.(?!\w+\()([A-Z_][A-Z0-9_]*)\b/g)) {
    if (match[1] !== undefined) names.add(match[1]);
  }
  for (const match of text.matchAll(/\benv\??\.?\[\s*(?:"([A-Z_][A-Z0-9_]*)"|([A-Z_][A-Z0-9_]*))\s*\]/g)) {
    const literal = match[1];
    const constant = match[2] === undefined ? undefined : constants.get(match[2]);
    if (literal !== undefined) names.add(literal);
    if (constant !== undefined) names.add(constant);
  }
  return [...names];
}

/** Hosts named in http(s) URLs, loopback and placeholders left out. */
export function hostsIn(text: string): string[] {
  const hosts = new Set<string>();
  for (const match of text.matchAll(/https?:\/\/([a-z0-9.-]+\.[a-z]{2,})/gi)) {
    if (match[1] !== undefined) hosts.add(match[1].toLowerCase());
  }
  return [...hosts];
}

describe("envNamesIn and hostsIn", () => {
  it("find literal, dotted and constant-indexed reads", () => {
    const text = `const KEY = "NEXT_LEAK_WITH_HEADROOM";
      process.env["NEXT_LEAK_DIR"]; process.env.PORT; options.env?.["NODE_OPTIONS"]; process.env[KEY]; env["XDG_CACHE_HOME"]`;
    expect(envNamesIn(text).sort()).toEqual(
      ["NEXT_LEAK_DIR", "NEXT_LEAK_WITH_HEADROOM", "NODE_OPTIONS", "PORT", "XDG_CACHE_HOME"].sort()
    );
  });

  it("find external hosts and skip loopback", () => {
    expect(hostsIn("fetch('http://127.0.0.1:3000/x'); 'https://api.github.com/repos' 'http://control.local'")).toEqual([
      "api.github.com",
      "control.local",
    ]);
  });
});

describe("SECURITY.md", () => {
  const sources = shippedSources();

  it("names every environment variable the shipped code reads", () => {
    const read = [...new Set(sources.flatMap(({ text }) => envNamesIn(text)))].sort();
    expect(read.length).toBeGreaterThan(5);
    expect(read.filter((name) => !POLICY.includes(`\`${name}\``))).toEqual([]);
  });

  it("names every external host the shipped code mentions", () => {
    const named = [...new Set(sources.flatMap(({ text }) => hostsIn(text)))]
      // A URL base for parsing request paths, never resolved or requested.
      .filter((host) => host !== "control.local")
      .sort();
    expect(named).toContain("api.github.com");
    expect(named.filter((host) => !POLICY.includes(`\`${host}\``))).toEqual([]);
  });
});
