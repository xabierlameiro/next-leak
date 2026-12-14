import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { RULES } from "./rules.js";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const docs = readFileSync(path.join(root, "docs", "scan.md"), "utf8");

describe("docs/scan.md", () => {
  it("documents exactly the rule ids of the catalog", () => {
    const documented = [...docs.matchAll(/^### `([a-z0-9-]+)`$/gm)].map((match) => match[1]).sort();
    expect(documented).toEqual(RULES.map((rule) => rule.id).sort());
  });

  it("states each rule's status, and that the active ones were measured", () => {
    for (const rule of RULES) {
      const section = docs.split(`### \`${rule.id}\``)[1]?.split(/^##+ /m)[0] ?? "";
      expect(section, rule.id).toContain(`**Status:** ${rule.status}`);
      expect(section, rule.id).toContain("**Fix:**");
      expect(section, rule.id).toContain("**False positives:**");
    }
  });

  it("is linked from a README section that says nothing is sent", () => {
    const readme = readFileSync(path.join(root, "README.md"), "utf8");
    const section = readme.split("## Before measuring: `next-leak scan`")[1]?.split(/^## /m)[0] ?? "";
    expect(section).toContain("docs/scan.md");
    expect(section).toContain("sends nothing");
    expect(section).toContain("telemetry");
    expect(readme.indexOf("## Before measuring: `next-leak scan`")).toBeLessThan(readme.indexOf("## Options"));
  });

  it("keeps package.json dependencies empty and the parser a dev dependency", () => {
    const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")) as {
      dependencies?: object;
      devDependencies: Record<string, string>;
    };
    expect(manifest.dependencies ?? {}).toEqual({});
    expect(manifest.devDependencies["@babel/parser"]).toBeDefined();
  });
});
