import path from "node:path";
import { describe, expect, it } from "vitest";
import { locationKey, projectRelative, resolveCodeLocations, variableKey } from "./code-locations.js";
import type { CodeLocation, HeapDiff, ScopeVariable } from "./heap-diff.js";

function diffWith(...locations: CodeLocation[][]): HeapDiff {
  return {
    typeDeltas: [],
    grownNodes: locations.map((codeLocations, index) => ({
      kind: "grown" as const,
      nodeType: "object",
      name: "Array",
      retainedBytes: 1,
      retainerChain: "",
      moduleIds: [],
      nodeId: index,
      ...(codeLocations.length > 0 && { codeLocations }),
    })),
    newNodes: [],
  };
}

// One generated line: columns 0–9 from the first source, 10 onwards from the second.
const MAP = JSON.stringify({
  version: 3,
  sources: ["webpack://app/./app/api/leak/route.ts", "webpack://app/./lib/store.ts"],
  mappings: "AAAA,UCAA",
});

const reader = (files: Record<string, string>) => {
  const asked: string[] = [];
  return {
    asked,
    read: async (file: string): Promise<string> => {
      asked.push(file);
      const content = files[file];
      if (content === undefined) throw new Error("ENOENT");
      return content;
    },
  };
};

describe("resolveCodeLocations", () => {
  const script = "/srv/app/.next/standalone/.next/server/app/api/leak/route.js";

  it("reads the map next to the script and takes the source at the position", async () => {
    const r = reader({ [`${script}.map`]: MAP });
    const first = { script, line: 0, column: 3 };
    const second = { script, line: 0, column: 346 };
    const resolved = await resolveCodeLocations(diffWith([first, second], [second]), "/srv/app", r.read);
    expect(resolved.get(locationKey(first))).toBe("webpack://app/./app/api/leak/route.ts");
    expect(resolved.get(locationKey(second))).toBe("webpack://app/./lib/store.ts");
    // One read per script, however many functions it holds.
    expect(r.asked).toEqual([`${script}.map`]);
  });

  it("falls back to the same chunk in the app's own .next", async () => {
    const r = reader({ [path.join("/srv/app", ".next", "server/app/api/leak/route.js.map")]: MAP });
    const location = { script, line: 0, column: 20 };
    const resolved = await resolveCodeLocations(diffWith([location]), "/srv/app", r.read);
    expect(resolved.get(locationKey(location))).toBe("webpack://app/./lib/store.ts");
    expect(r.asked).toHaveLength(2);
  });

  it("takes the first source of a line when the position comes before any mapping", async () => {
    const shifted = JSON.stringify({ version: 3, sources: ["webpack://app/./lib/store.ts"], mappings: "UAAA" });
    const location = { script, line: 0, column: 2 };
    const resolved = await resolveCodeLocations(diffWith([location]), null, reader({ [`${script}.map`]: shifted }).read);
    expect(resolved.get(locationKey(location))).toBe("webpack://app/./lib/store.ts");
  });

  it("leaves a script unresolved without a map, a readable one or a mapped line", async () => {
    const location = { script, line: 0, column: 20 };
    expect((await resolveCodeLocations(diffWith([location]), "/srv/app", reader({}).read)).size).toBe(0);
    expect((await resolveCodeLocations(diffWith([location]), null, reader({ [`${script}.map`]: "{" }).read)).size).toBe(0);
    expect((await resolveCodeLocations(diffWith([location]), null, reader({ [`${script}.map`]: "{}" }).read)).size).toBe(0);
    const elsewhere = { script, line: 7, column: 0 };
    expect((await resolveCodeLocations(diffWith([elsewhere]), null, reader({ [`${script}.map`]: MAP }).read)).size).toBe(0);
  });

  it("names a module-named script and one in node_modules without reading anything", async () => {
    const r = reader({});
    const evaluated = { script: "webpack-internal:///(rsc)/./lib/store.ts", line: 5, column: 13 };
    const runtime = { script: "/srv/app/node_modules/next/dist/compiled/next-server/app-page.runtime.dev.js", line: 98, column: 1 };
    const resolved = await resolveCodeLocations(diffWith([evaluated, runtime]), "/srv/app", r.read);
    expect(resolved.get(locationKey(evaluated))).toBe(evaluated.script);
    expect(resolved.get(locationKey(runtime))).toBe(runtime.script);
    expect(r.asked).toEqual([]);
  });

  it("makes a dev server's file:// sources relative to the app", async () => {
    const devScript = "/srv/app/.next/dev/server/chunks/[root-of-the-server]__0n._.js";
    const sectioned = JSON.stringify({
      version: 3,
      sections: [{ offset: { line: 84, column: 0 }, map: { sources: ["file:///srv/app/lib/store.ts"], mappings: "AAAA" } }],
    });
    const location = { script: devScript, line: 84, column: 4 };
    const resolved = await resolveCodeLocations(diffWith([location]), "/srv/app", reader({ [`${devScript}.map`]: sectioned }).read);
    expect(resolved.get(locationKey(location))).toBe("[project]/lib/store.ts");
  });
});

describe("projectRelative", () => {
  it("keeps what is not a file URL, and a file outside the app", () => {
    expect(projectRelative("turbopack:///[project]/lib/a.ts", "/srv/app")).toBe("turbopack:///[project]/lib/a.ts");
    expect(projectRelative("file:///srv/node_modules/pkg/index.js", "/srv/app")).toBe("/srv/node_modules/pkg/index.js");
    expect(projectRelative("file:///srv/app/lib/a.ts", null)).toBe("/srv/app/lib/a.ts");
    expect(projectRelative("file://%", "/srv/app")).toBe("file://%");
  });

  it("marks the app's files as the project's and its node_modules as packages", () => {
    expect(projectRelative("file:///srv/app/lib/a%20b.ts", "/srv/app")).toBe("[project]/lib/a b.ts");
    expect(projectRelative("file:///srv/app/node_modules/pkg/index.js", "/srv/app")).toBe("/node_modules/pkg/index.js");
  });
});

describe("scope variables", () => {
  const script = "/srv/app/.next/server/chunks/proxy.js";
  // `seen` shows once in the first source's columns and twice in the second's.
  const CODE = "seen=[];  seen.push(1);seen.length;other.seen";
  const withVariable = (variable: ScopeVariable): HeapDiff => {
    const diff = diffWith([{ script, line: 0, column: 3 }]);
    return { ...diff, grownNodes: diff.grownNodes.map((finding) => ({ ...finding, scopeVariable: variable })) };
  };

  it("resolves a variable to the source most of its occurrences map to", async () => {
    const variable = { name: "seen", script, lines: [0] };
    const r = reader({ [`${script}.map`]: MAP, [script]: CODE });
    const resolved = await resolveCodeLocations(withVariable(variable), "/srv/app", r.read);
    expect(resolved.get(variableKey(variable))).toBe("webpack://app/./lib/store.ts");
  });

  it("leaves a variable unresolved when its name is too short to tell apart", async () => {
    const variable = { name: "e", script, lines: [0] };
    const r = reader({ [`${script}.map`]: MAP, [script]: "e=[];      e.push(1);e" });
    expect((await resolveCodeLocations(withVariable(variable), null, r.read)).has(variableKey(variable))).toBe(false);
  });

  it("leaves a variable unresolved without the script, its map or an occurrence", async () => {
    const variable = { name: "seen", script, lines: [0, 9] };
    const unresolved = async (files: Record<string, string>) =>
      !(await resolveCodeLocations(withVariable(variable), null, reader(files).read)).has(variableKey(variable));
    expect(await unresolved({ [`${script}.map`]: MAP })).toBe(true);
    expect(await unresolved({ [script]: CODE })).toBe(true);
    expect(await unresolved({ [`${script}.map`]: MAP, [script]: "nothing here" })).toBe(true);
  });

  it("does not look inside a dependency's script", async () => {
    const inPackage = "/srv/app/node_modules/next/dist/server.js";
    const variable = { name: "seen", script: inPackage, lines: [0] };
    const r = reader({ [`${inPackage}.map`]: MAP, [inPackage]: CODE });
    expect((await resolveCodeLocations(withVariable(variable), null, r.read)).has(variableKey(variable))).toBe(false);
  });
});
