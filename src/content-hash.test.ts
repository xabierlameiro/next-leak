import { cp, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { contentHashes, isTurbopackBuild } from "./content-hash.js";
import type { DiscoveredRoute } from "./manifests.js";

const routes: DiscoveredRoute[] = ["/a", "/b"].map((p) => ({ path: p, kind: "page", dynamic: false }));
const appPaths = { "/a/page": "app/a/page.js", "/b/page": "app/b/page.js", "/c/route": "app/c/route.js" };

type Build = { turbopack?: boolean; aSource?: string; nodeModules?: string; trace?: boolean; config?: string; lock?: string };

/** An app dir the way a Turbopack build leaves it: /a and /b share a chunk, and /a has its own. */
async function buildApp(options: Build = {}): Promise<string> {
  const appDir = await mkdtemp(path.join(tmpdir(), "next-leak-hash-"));
  const server = path.join(appDir, ".next", "server");
  await mkdir(path.join(server, "app", "a"), { recursive: true });
  await mkdir(path.join(server, "app", "b"), { recursive: true });
  await mkdir(path.join(server, "chunks"), { recursive: true });
  await mkdir(path.join(appDir, "node_modules", "dep"), { recursive: true });
  if (options.turbopack !== false) {
    await writeFile(path.join(appDir, ".next", "turbopack"), "");
  }
  await writeFile(path.join(server, "chunks", "shared.js"), "shared");
  await writeFile(path.join(server, "chunks", "a.js"), options.aSource ?? "a v1");
  await writeFile(path.join(appDir, "node_modules", "dep", "index.js"), options.nodeModules ?? "dep v1");
  for (const [name, own] of [["a", "chunks/a.js"], ["b", "chunks/shared.js"]] as const) {
    await writeFile(path.join(server, "app", name, "page.js"), `// entry ${name}`);
    if (options.trace !== false) {
      const files = [`../../chunks/${own.slice(7)}`, "../../chunks/shared.js", "../../../../node_modules/dep/index.js", "../../chunks/missing.js"];
      await writeFile(path.join(server, "app", name, "page.js.nft.json"), JSON.stringify({ version: 1, files }));
    }
  }
  if (options.config !== undefined) {
    await writeFile(path.join(appDir, "next.config.mjs"), options.config);
  }
  if (options.lock !== undefined) {
    await writeFile(path.join(appDir, "pnpm-lock.yaml"), options.lock);
  }
  return appDir;
}

const hashesOf = (appDir: string) =>
  contentHashes(routes, { appDir, standaloneDir: path.join(appDir, ".next", "standalone"), appPaths, pages: {} });

const withVersion = (appDir: string, nextVersion: string | null) =>
  contentHashes(routes, { appDir, standaloneDir: path.join(appDir, ".next", "standalone"), appPaths, pages: {}, nextVersion });

describe("contentHashes", () => {
  it("gives the same hash to a copy of the build in another directory", async () => {
    const one = await buildApp({ config: "export default {}", lock: "lock v1" });
    const two = await mkdtemp(path.join(tmpdir(), "next-leak-hash-copy-"));
    await cp(one, path.join(two, "nested", "app"), { recursive: true });
    const first = await hashesOf(one);
    expect(first.size).toBe(2);
    expect(first.get("/a")).toMatch(/^[0-9a-f]{64}$/);
    expect(first.get("/a")).not.toBe(first.get("/b"));
    expect(await hashesOf(path.join(two, "nested", "app"))).toEqual(first);
  });

  it("changes only for the routes a traced file reaches", async () => {
    const before = await hashesOf(await buildApp());
    const after = await hashesOf(await buildApp({ aSource: "a v2" }));
    expect(after.get("/a")).not.toBe(before.get("/a"));
    expect(after.get("/b")).toBe(before.get("/b"));
  });

  it("ignores files under node_modules", async () => {
    const before = await hashesOf(await buildApp());
    expect(await hashesOf(await buildApp({ nodeModules: "dep v2" }))).toEqual(before);
  });

  it("changes for every route when next.config or the lockfile changes", async () => {
    const base = await hashesOf(await buildApp({ config: "one", lock: "one" }));
    for (const changed of [{ config: "two", lock: "one" }, { config: "one", lock: "two" }]) {
      const after = await hashesOf(await buildApp(changed));
      expect(after.get("/a")).not.toBe(base.get("/a"));
      expect(after.get("/b")).not.toBe(base.get("/b"));
    }
  });

  it("gives no hash to a webpack build", async () => {
    const appDir = await buildApp({ turbopack: false });
    expect(await isTurbopackBuild(path.join(appDir, ".next"))).toBe(false);
    expect((await hashesOf(appDir)).size).toBe(0);
  });

  it("gives no hash to a route with no trace, or no entry", async () => {
    expect((await hashesOf(await buildApp({ trace: false }))).size).toBe(0);
    const appDir = await buildApp();
    const known = await contentHashes([{ path: "/zzz", kind: "page", dynamic: false }], {
      appDir,
      standaloneDir: appDir,
      appPaths,
      pages: {},
    });
    expect(known.size).toBe(0);
  });

  it("tells a Turbopack build by its runtime when the marker file is absent", async () => {
    const appDir = await buildApp({ turbopack: false });
    await writeFile(path.join(appDir, ".next", "server", "chunks", "[turbopack]_runtime.js"), "");
    expect(await isTurbopackBuild(path.join(appDir, ".next"))).toBe(true);
  });

  it("finds the lockfile two levels up", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "next-leak-mono-"));
    const nested = path.join(root, "apps", "web");
    await mkdir(path.dirname(nested), { recursive: true });
    await cp(await buildApp(), nested, { recursive: true });
    await writeFile(path.join(root, "pnpm-lock.yaml"), "lock v1");
    const before = await hashesOf(nested);
    await writeFile(path.join(root, "pnpm-lock.yaml"), "lock v2");
    const after = await hashesOf(nested);
    expect(after.get("/a")).not.toBe(before.get("/a"));
    expect(after.get("/b")).not.toBe(before.get("/b"));
  });

  it("stops at a .git directory and reads no lockfile above it", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "next-leak-git-"));
    const nested = path.join(root, "repo", "web");
    await mkdir(path.dirname(nested), { recursive: true });
    await cp(await buildApp(), nested, { recursive: true });
    await mkdir(path.join(root, "repo", ".git"));
    await writeFile(path.join(root, "pnpm-lock.yaml"), "lock v1");
    const before = await hashesOf(nested);
    await writeFile(path.join(root, "pnpm-lock.yaml"), "lock v2");
    expect(await hashesOf(nested)).toEqual(before);
    await writeFile(path.join(root, "repo", "pnpm-lock.yaml"), "repo lock");
    expect(await hashesOf(nested)).not.toEqual(before);
  });

  it("changes every hash with the Next version and keeps it for the same one", async () => {
    const appDir = await buildApp();
    const one = await withVersion(appDir, "16.5.1");
    const two = await withVersion(appDir, "16.6.0");
    expect(await withVersion(appDir, "16.5.1")).toEqual(one);
    for (const route of ["/a", "/b"]) {
      expect(two.get(route)).not.toBe(one.get(route));
    }
    expect(await withVersion(appDir, null)).toEqual(await hashesOf(appDir));
  });
});
