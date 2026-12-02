import { describe, expect, it } from "vitest";
import type { HeapSample } from "./control-server.js";
import type { DevCompileResult } from "./dev-compile.js";
import type { DevEditsResult } from "./dev-edits.js";
import { isDevMode, runDevMode, type DevModeDeps, type DevModeOptions } from "./dev-modes.js";

const sample: HeapSample = { gcExposed: true, heapUsed: 1, rss: 1, external: 0, arrayBuffers: 0 };

const compiled = (steps: number): DevCompileResult => ({
  appDir: "/app",
  nextVersion: "16.3.5",
  workDir: "/w",
  baseline: sample,
  steps: Array.from({ length: steps }, (_, index) => ({
    route: `/r${index}`,
    kind: "page" as const,
    requestPath: `/r${index}`,
    status: 200,
    compileMs: 1,
    sample,
  })),
  skipped: [],
  rerequest: null,
  stopped: null,
});

const edited = (steps: number): DevEditsResult => ({
  appDir: "/app",
  nextVersion: "16.3.5",
  workDir: "/w",
  devArgs: [],
  routes: ["/"],
  files: ["app/page.tsx"],
  baseline: sample,
  steps: Array.from({ length: steps }, () => ({ file: "app/page.tsx", failed: [], sample })),
  skipped: [],
  stopped: null,
});

const base: DevModeOptions = {
  appDir: "/app",
  compile: false,
  edits: null,
  devFlags: null,
  routes: null,
  maxOldSpaceMb: null,
  readyTimeoutSeconds: null,
  output: null,
  json: false,
};

function harness(steps: number) {
  const calls: Array<Record<string, unknown>> = [];
  const deps: DevModeDeps = {
    compile: async (options) => {
      calls.push({ mode: "compile", ...options });
      return compiled(steps);
    },
    edits: async (options) => {
      calls.push({ mode: "edits", ...options });
      return edited(steps);
    },
  };
  const context = { bootstrapPath: "/b.js", signal: new AbortController().signal, onProgress: () => {} };
  return { calls, deps, context };
}

describe("runDevMode", () => {
  it("knows which options ask for one", () => {
    expect(isDevMode(base)).toBe(false);
    expect(isDevMode({ ...base, compile: true })).toBe(true);
    expect(isDevMode({ ...base, edits: 5 })).toBe(true);
  });

  it("runs --compile with only what was given", async () => {
    const h = harness(2);
    const outcome = await runDevMode({ ...base, compile: true }, h.context, h.deps);
    expect(h.calls).toHaveLength(1);
    expect(h.calls[0]).toMatchObject({ mode: "compile", appDir: "/app", bootstrapPath: "/b.js" });
    for (const absent of ["routeFilter", "maxOldSpaceMb", "readyTimeoutMs", "outputDir", "nodePath", "devArgs"]) {
      expect(h.calls[0]).not.toHaveProperty(absent);
    }
    expect(outcome.output).toContain("next-leak dev --compile");
    expect(outcome.error).toBeNull();
  });

  it("runs --edits with every option mapped", async () => {
    const h = harness(3);
    const outcome = await runDevMode(
      {
        ...base,
        edits: 3,
        devFlags: ["webpack", "no-server-fast-refresh"],
        routes: ["/a"],
        maxOldSpaceMb: 2048,
        readyTimeoutSeconds: 90,
        output: "/out",
      },
      { ...h.context, nodePath: "/opt/node24/bin/node" },
      h.deps
    );
    expect(h.calls[0]).toMatchObject({
      mode: "edits",
      edits: 3,
      devArgs: ["--webpack", "--no-server-fast-refresh"],
      routeFilter: ["/a"],
      maxOldSpaceMb: 2048,
      readyTimeoutMs: 90_000,
      outputDir: "/out",
      nodePath: "/opt/node24/bin/node",
    });
    expect(outcome.output).toContain("next-leak dev --edits");
    expect(outcome.error).toBeNull();
  });

  it("prints the record with --json", async () => {
    const h = harness(1);
    const compile = await runDevMode({ ...base, compile: true, json: true }, h.context, h.deps);
    expect((JSON.parse(compile.output) as DevCompileResult).steps).toHaveLength(1);
    const edits = await runDevMode({ ...base, edits: 1, json: true }, h.context, h.deps);
    expect((JSON.parse(edits.output) as DevEditsResult).files).toEqual(["app/page.tsx"]);
  });

  it("calls a run that measured nothing an error", async () => {
    const h = harness(0);
    expect((await runDevMode({ ...base, compile: true }, h.context, h.deps)).error).toContain("no route was compiled");
    expect((await runDevMode({ ...base, edits: 4 }, h.context, h.deps)).error).toContain("no edit was measured");
  });
});
