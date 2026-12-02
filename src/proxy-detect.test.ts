import path from "node:path";
import { describe, expect, it } from "vitest";
import { detectBuiltProxy, detectSourceProxy } from "./proxy-detect.js";

const reader = (files: Record<string, unknown>) => async (file: string): Promise<string> => {
  const content = files[path.basename(file)];
  if (content === undefined) throw new Error("ENOENT");
  return typeof content === "string" ? content : JSON.stringify(content);
};

const MATCHERS = [{ regexp: "^/x$", originalSource: "/((?!_next/static).*)" }, { regexp: "^/y$" }];

describe("detectBuiltProxy", () => {
  it("reads a proxy on the Node.js runtime from the functions config", async () => {
    const read = reader({
      "functions-config-manifest.json": { version: 1, functions: { "/_middleware": { runtime: "nodejs", matchers: MATCHERS } } },
      "middleware-manifest.json": { version: 3, middleware: {} },
    });
    expect(await detectBuiltProxy("/app", read)).toEqual({ runtime: "nodejs", matchers: ["/((?!_next/static).*)"] });
  });

  it("reads an edge middleware from the middleware manifest", async () => {
    const read = reader({
      "functions-config-manifest.json": { version: 1, functions: {} },
      "middleware-manifest.json": { version: 3, middleware: { "/": { name: "middleware", matchers: MATCHERS } } },
    });
    expect(await detectBuiltProxy("/app", read)).toEqual({ runtime: "edge", matchers: ["/((?!_next/static).*)"] });
  });

  it("finds none in an app without one, or with manifests it cannot read", async () => {
    expect(
      await detectBuiltProxy(
        "/app",
        reader({ "functions-config-manifest.json": { functions: {} }, "middleware-manifest.json": { middleware: {} } })
      )
    ).toBeNull();
    expect(await detectBuiltProxy("/app", reader({}))).toBeNull();
    expect(await detectBuiltProxy("/app", reader({ "functions-config-manifest.json": "{", "middleware-manifest.json": "[]" }))).toBeNull();
  });

  it("takes a proxy without matchers as matching everything", async () => {
    const read = reader({ "functions-config-manifest.json": { functions: { "/_middleware": { runtime: "nodejs" } } } });
    expect(await detectBuiltProxy("/app", read)).toEqual({ runtime: "nodejs", matchers: [] });
  });
});

describe("detectSourceProxy", () => {
  it("finds proxy.ts or middleware.ts in the app or its src/", async () => {
    const only = (file: string) => async (candidate: string) => candidate === file;
    expect(await detectSourceProxy("/app", only("/app/proxy.ts"))).toEqual({ runtime: null, matchers: [] });
    expect(await detectSourceProxy("/app", only(path.join("/app", "src", "middleware.js")))).toEqual({ runtime: null, matchers: [] });
    expect(await detectSourceProxy("/app", async () => false)).toBeNull();
  });

  it("looks at the real filesystem by default", async () => {
    expect(await detectSourceProxy("/nonexistent-next-leak-app")).toBeNull();
  });
});
