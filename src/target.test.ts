import { cp, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { TargetError, validateTarget } from "./target.js";

const FIXTURES = new URL("./__fixtures__/", import.meta.url);

async function makeAppDir(): Promise<string> {
  return mkdtemp(path.join(tmpdir(), "next-leak-test-"));
}

async function makeValidBuild(appDir: string): Promise<void> {
  await mkdir(path.join(appDir, ".next", "standalone"), { recursive: true });
  await mkdir(path.join(appDir, ".next", "server"), { recursive: true });
  await writeFile(path.join(appDir, ".next", "standalone", "server.js"), "// stub\n");
  await cp(
    new URL("app-paths-manifest.json", FIXTURES),
    path.join(appDir, ".next", "server", "app-paths-manifest.json")
  );
  await cp(
    new URL("routes-manifest.json", FIXTURES),
    path.join(appDir, ".next", "routes-manifest.json")
  );
}

/**
 * A monorepo build does not put `server.js` at the root of the standalone
 * tree: Next keeps the app's path relative to the workspace root it detected.
 * Measured on Next 16.3.3 with a pnpm workspace whose app lives in `client/`,
 * the server ships at `.next/standalone/client/server.js` with `node_modules`
 * hoisted above it — and flattening that tree by hand breaks the symlinks it
 * resolves through, so the tool has to meet the build where it is (#71).
 */
async function makeMonorepoBuild(appDir: string, suffix: string): Promise<void> {
  await mkdir(path.join(appDir, ".next", "standalone", suffix), { recursive: true });
  await mkdir(path.join(appDir, ".next", "server"), { recursive: true });
  await writeFile(path.join(appDir, ".next", "standalone", suffix, "server.js"), "// stub\n");
  await cp(
    new URL("app-paths-manifest.json", FIXTURES),
    path.join(appDir, ".next", "server", "app-paths-manifest.json")
  );
}

describe("validateTarget", () => {
  it("finds the standalone server under the app's own path in a monorepo", async () => {
    const appDir = await makeAppDir();
    await makeMonorepoBuild(appDir, path.basename(appDir));
    const target = await validateTarget(appDir);
    expect(target.standaloneServer).toBe(
      path.join(appDir, ".next", "standalone", path.basename(appDir), "server.js")
    );
  });

  it("reads the status the build prerendered each dynamic path with", async () => {
    // vercel/examples solutions/blog: all three posts are prerendered 404 pages.
    const appDir = await makeAppDir();
    await makeValidBuild(appDir);
    await mkdir(path.join(appDir, ".next", "server", "app", "blog"), { recursive: true });
    await writeFile(
      path.join(appDir, ".next", "prerender-manifest.json"),
      JSON.stringify({
        routes: {
          "/blog/vim": { initialRevalidateSeconds: false, srcRoute: "/blog/[slug]" },
          "/blog/ok": { initialRevalidateSeconds: false, srcRoute: "/blog/[slug]" },
          "/blog": { initialRevalidateSeconds: false, srcRoute: null },
        },
      })
    );
    await writeFile(
      path.join(appDir, ".next", "server", "app", "blog", "vim.meta"),
      JSON.stringify({ status: 404, headers: {} })
    );
    await writeFile(path.join(appDir, ".next", "server", "app", "blog", "ok.meta"), JSON.stringify({ headers: {} }));

    const target = await validateTarget(appDir);

    expect(target.prerender?.routes?.["/blog/vim"]?.buildStatus).toBe(404);
    expect(target.prerender?.routes?.["/blog/ok"]?.buildStatus).toBeUndefined();
    expect(target.prerender?.routes?.["/blog"]?.buildStatus).toBeUndefined();
  });

  it("notes a build configured with trailingSlash", async () => {
    const appDir = await makeAppDir();
    await makeValidBuild(appDir);
    expect((await validateTarget(appDir)).trailingSlash).toBeUndefined();
    await writeFile(
      path.join(appDir, ".next", "required-server-files.json"),
      JSON.stringify({ config: { trailingSlash: true } })
    );
    expect((await validateTarget(appDir)).trailingSlash).toBe(true);
  });

  it("still prefers the root server when the build has one", async () => {
    const appDir = await makeAppDir();
    await makeValidBuild(appDir);
    await makeMonorepoBuild(appDir, path.basename(appDir));
    const target = await validateTarget(appDir);
    expect(target.standaloneServer).toBe(path.join(appDir, ".next", "standalone", "server.js"));
  });

  it("fails with NO_BUILD when there is no .next directory", async () => {
    const appDir = await makeAppDir();
    await expect(validateTarget(appDir)).rejects.toMatchObject({
      name: "TargetError",
      code: "NO_BUILD",
    });
  });

  it("walks the user through enabling standalone output, verbatim", async () => {
    // This is the first wall every new user hits: the message IS the product
    // there, and every clause of it is load-bearing — the config snippet, the
    // rebuild step, and the reassurance that packaging is all that changes.
    const appDir = await makeAppDir();
    await mkdir(path.join(appDir, ".next"), { recursive: true });
    const failure = await validateTarget(appDir).catch((cause: TargetError) => cause);
    expect(failure).toBeInstanceOf(TargetError);
    const message = (failure as TargetError).message;
    expect(message).toContain('output: "standalone"');
    expect(message).toContain("NEXT_PRIVATE_STANDALONE=1 next build");
    expect(message).toContain("not how your app behaves");
    expect(message).toContain(path.join(".next", "standalone", "server.js"));
  });

  it("fails with NO_STANDALONE when the standalone server is missing", async () => {
    const appDir = await makeAppDir();
    await mkdir(path.join(appDir, ".next"), { recursive: true });
    await expect(validateTarget(appDir)).rejects.toMatchObject({ code: "NO_STANDALONE" });
  });

  it("fails with BAD_MANIFEST on unreadable or invalid manifests", async () => {
    const appDir = await makeAppDir();
    await makeValidBuild(appDir);
    await writeFile(
      path.join(appDir, ".next", "server", "app-paths-manifest.json"),
      "not json at all"
    );
    await expect(validateTarget(appDir)).rejects.toMatchObject({ code: "BAD_MANIFEST" });
  });

  it("returns parsed manifests and absolute paths for a valid build", async () => {
    const appDir = await makeAppDir();
    await makeValidBuild(appDir);
    const target = await validateTarget(appDir);
    expect(target.standaloneServer).toBe(
      path.join(path.resolve(appDir), ".next", "standalone", "server.js")
    );
    expect(target.appPaths["/page"]).toBe("app/page.js");
    expect(target.routes?.version).toBe(3);
  });

  it("accepts a Pages-only build — server leaks are not App Router exclusive", async () => {
    // Validated end to end against the vercel/next.js#95094 reproduction
    // (Pages Router + middleware), but the unit suite never touched the
    // branch: 11 of target.ts's mutants sat in it with no coverage at all.
    const appDir = await makeAppDir();
    await mkdir(path.join(appDir, ".next", "standalone"), { recursive: true });
    await mkdir(path.join(appDir, ".next", "server"), { recursive: true });
    await writeFile(path.join(appDir, ".next", "standalone", "server.js"), "// stub\n");
    await writeFile(
      path.join(appDir, ".next", "server", "pages-manifest.json"),
      JSON.stringify({ "/about": "pages/about.js", "/api/heap": "pages/api/heap.js" })
    );

    const target = await validateTarget(appDir);
    expect(Object.keys(target.pages)).toEqual(["/about", "/api/heap"]);
    expect(target.appPaths).toEqual({});
  });

  it("names both missing manifests when a build has neither", async () => {
    const appDir = await makeAppDir();
    await mkdir(path.join(appDir, ".next", "standalone"), { recursive: true });
    await mkdir(path.join(appDir, ".next", "server"), { recursive: true });
    await writeFile(path.join(appDir, ".next", "standalone", "server.js"), "// stub\n");

    const failure = await validateTarget(appDir).catch((cause: TargetError) => cause);
    expect(failure).toBeInstanceOf(TargetError);
    expect((failure as TargetError).code).toBe("BAD_MANIFEST");
    const message = (failure as TargetError).message;
    expect(message).toContain("app-paths-manifest.json");
    expect(message).toContain("pages-manifest.json");
    expect(message).toContain('"next build"');
  });

  it("exposes the error code on the class for programmatic handling", () => {
    const error = new TargetError("NO_BUILD", "boom");
    expect(error.code).toBe("NO_BUILD");
    expect(error).toBeInstanceOf(Error);
  });
});

describe("validateTarget with a custom server", () => {
  async function buildWithoutStandalone(): Promise<string> {
    const appDir = await makeAppDir();
    await mkdir(path.join(appDir, ".next", "server"), { recursive: true });
    await cp(
      new URL("app-paths-manifest.json", FIXTURES),
      path.join(appDir, ".next", "server", "app-paths-manifest.json")
    );
    return appDir;
  }

  it("needs no standalone output and runs the file from the app directory", async () => {
    const appDir = await buildWithoutStandalone();
    const server = path.join(appDir, "dist", "server.js");
    await mkdir(path.dirname(server), { recursive: true });
    await writeFile(server, "// custom\n");
    const target = await validateTarget(appDir, server);
    expect(target.standaloneServer).toBe(server);
    expect(target.serverCwd).toBe(path.resolve(appDir));
  });

  it("names a server file that is not there", async () => {
    const appDir = await buildWithoutStandalone();
    await expect(validateTarget(appDir, path.join(appDir, "server.js"))).rejects.toMatchObject({
      code: "NO_SERVER",
      message: expect.stringContaining("(--server)"),
    });
  });

  it("points at --server when there is no standalone output", async () => {
    const appDir = await buildWithoutStandalone();
    await expect(validateTarget(appDir)).rejects.toMatchObject({
      code: "NO_STANDALONE",
      message: expect.stringContaining("--server <file>"),
    });
  });
});
