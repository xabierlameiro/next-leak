import { createHash } from "node:crypto";
import { readFile, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { toRequestPath, withoutLocale, type DiscoveredRoute } from "./manifests.js";

const sha256 = (data: string | Buffer): string => createHash("sha256").update(data).digest("hex");

const exists = (file: string): Promise<boolean> =>
  stat(file).then(
    () => true,
    () => false
  );

/**
 * Whether `.next` was written by Turbopack. Measured 2026-12-10 (Next 16.5.1):
 * a Turbopack build has an empty `.next/turbopack` file and a
 * `[turbopack]_runtime.js` in `server/chunks`; a webpack build has neither.
 * A webpack build is left out: its traces do not list the route's own code and
 * its entry files change with the directory it was built in.
 */
export async function isTurbopackBuild(nextDir: string): Promise<boolean> {
  if (await exists(path.join(nextDir, "turbopack"))) {
    return true;
  }
  const chunks = path.join(nextDir, "server", "chunks");
  return (
    (await exists(path.join(chunks, "[turbopack]_runtime.js"))) ||
    (await exists(path.join(chunks, "ssr", "[turbopack]_runtime.js")))
  );
}

const LOCKFILES = ["pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock", "bun.lockb"];
const CONFIG_NAMES = ["next.config.js", "next.config.mjs", "next.config.cjs", "next.config.ts", "next.config.mts", "next.config.cts"];

const underNodeModules = (file: string): boolean => file.split(/[\\/]/).includes("node_modules");

/** The server entry of each route, relative to `.next/server`: an App Router route wins a path collision. */
function entriesByPath(
  appPaths: Record<string, string>,
  pages: Record<string, string>,
  locales: readonly string[]
): Map<string, string> {
  const entries = new Map<string, string>();
  for (const [key, file] of Object.entries(appPaths)) {
    const parsed = toRequestPath(key);
    if (parsed !== null && !entries.has(parsed.path)) {
      entries.set(parsed.path, file);
    }
  }
  for (const [key, file] of Object.entries(pages)) {
    const routePath = withoutLocale(key, locales);
    if (!entries.has(routePath)) {
      entries.set(routePath, file);
    }
  }
  return entries;
}

/** The first lockfile from `start` upward; the walk ends at a directory with `.git` (checked) or at the root. */
async function nearestLockfile(start: string): Promise<{ file: string; name: string } | null> {
  let dir = path.resolve(start);
  for (;;) {
    const names = await readdir(dir).catch(() => [] as string[]);
    const name = LOCKFILES.find((candidate) => names.includes(candidate));
    if (name !== undefined) {
      return { file: path.join(dir, name), name };
    }
    const parent = path.dirname(dir);
    if (names.includes(".git") || parent === dir) {
      return null;
    }
    dir = parent;
  }
}

export type ContentHashInput = {
  appDir: string;
  /** Where `server.js` is: `next.config.*` is looked for here when the app dir has none. */
  standaloneDir: string;
  appPaths: Record<string, string>;
  pages: Record<string, string>;
  locales?: readonly string[];
  /** The installed Next version, when known. */
  nextVersion?: string | null;
};

/**
 * A hash of what a route is made of, to tell whether its code is the same as
 * in another build: sha256 over the sorted (path, content hash) of its server
 * entry and of the files its `.nft.json` trace lists outside `node_modules`,
 * plus `next.config.*`, the nearest lockfile up to the repository root and the
 * Next version, which move no trace.
 *
 * Paths are relative to the app dir, so two builds in different directories
 * agree. Measured 2026-12-09 (Next 16.5.1, 11 routes, Turbopack): equal across
 * two builds of one commit, in another directory and with the build cache, and
 * different on exactly the routes a change reaches.
 *
 * Routes of a webpack build, and routes with no trace, get no entry.
 */
export async function contentHashes(
  routes: readonly DiscoveredRoute[],
  input: ContentHashInput
): Promise<Map<string, string>> {
  const hashes = new Map<string, string>();
  const nextDir = path.join(input.appDir, ".next");
  if (!(await isTurbopackBuild(nextDir))) {
    return hashes;
  }
  const serverDir = path.join(nextDir, "server");
  const entries = entriesByPath(input.appPaths, input.pages, input.locales ?? []);
  const fileHashes = new Map<string, Promise<string | null>>();
  const hashFile = (file: string): Promise<string | null> => {
    let known = fileHashes.get(file);
    if (known === undefined) {
      known = readFile(file).then(sha256, () => null);
      fileHashes.set(file, known);
    }
    return known;
  };
  const rel = (file: string): string => path.relative(input.appDir, file).split(path.sep).join("/");

  const shared: Array<[string, string]> = [];
  for (const dir of [input.appDir, input.standaloneDir]) {
    const names = await readdir(dir).catch(() => [] as string[]);
    const config = CONFIG_NAMES.find((name) => names.includes(name));
    if (config !== undefined) {
      const hash = await hashFile(path.join(dir, config));
      if (hash !== null) {
        shared.push([`config:${config}`, hash]);
        break;
      }
    }
  }
  const lock = await nearestLockfile(input.appDir);
  if (lock !== null) {
    const hash = await hashFile(lock.file);
    if (hash !== null) {
      shared.push([`lockfile:${lock.name}`, hash]);
    }
  }
  if (input.nextVersion != null) {
    shared.push([`next:${input.nextVersion}`, ""]);
  }

  for (const route of routes) {
    const entry = entries.get(route.path);
    if (entry === undefined) {
      continue;
    }
    const entryFile = path.join(serverDir, entry);
    let trace: unknown;
    try {
      trace = JSON.parse(await readFile(`${entryFile}.nft.json`, "utf8"));
    } catch {
      continue;
    }
    const listed = (trace as { files?: unknown } | null)?.files;
    if (!Array.isArray(listed)) {
      continue;
    }
    const files = new Set<string>([entryFile]);
    for (const item of listed) {
      if (typeof item === "string") {
        const file = path.resolve(path.dirname(entryFile), item);
        if (!underNodeModules(file)) {
          files.add(file);
        }
      }
    }
    const parts: Array<[string, string]> = [...shared];
    for (const file of files) {
      const hash = await hashFile(file);
      // A listed file the build did not keep is not a difference between builds.
      if (hash !== null) {
        parts.push([rel(file), hash]);
      }
    }
    parts.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    hashes.set(route.path, sha256(parts.map(([name, hash]) => `${name}\0${hash}\n`).join("")));
  }
  return hashes;
}
