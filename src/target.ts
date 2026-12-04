import { access, readFile } from "node:fs/promises";
import path from "node:path";
import {
  appPathsManifestSchema,
  pagesManifestSchema,
  prerenderManifestSchema,
  routesManifestSchema,
  type AppPathsManifest,
  type PagesManifest,
  type PrerenderManifest,
  type RoutesManifest,
} from "./manifests.js";

export type TargetErrorCode = "NO_BUILD" | "NO_STANDALONE" | "NO_SERVER" | "BAD_MANIFEST";

export class TargetError extends Error {
  readonly code: TargetErrorCode;

  constructor(code: TargetErrorCode, message: string) {
    super(message);
    this.name = "TargetError";
    this.code = code;
  }
}

export type ValidatedTarget = {
  appDir: string;
  /**
   * Absolute path to the standalone `server.js`. At the root of
   * `.next/standalone` for a single-package app; under the app's path relative
   * to the workspace root for a monorepo.
   */
  standaloneServer: string;
  /**
   * Set for a custom server (`--server`): the directory it runs from, which is
   * the app's, not the file's. A custom server calls `next()` against the
   * `.next` beside it and has no standalone tree.
   */
  serverCwd?: string;
  appPaths: AppPathsManifest;
  pages: PagesManifest;
  /** Absent on builds that do not emit it; nothing downstream reads it. */
  routes: RoutesManifest | undefined;
  /**
   * Absent on builds with nothing prerendered. Carries which routes revalidate
   * and the `previewModeId` needed to make them re-render under load.
   */
  prerender: PrerenderManifest | undefined;
  /** The app sets `trailingSlash: true`: every page path is served with a slash at its end. */
  trailingSlash?: true;
};

/**
 * Notes, on each path prerendered for a dynamic route, the status the build
 * rendered it with when that is on record.
 *
 * A prerendered path is not always a page: Next prerenders whatever the route
 * returned, and writes the status beside the HTML. On vercel/examples'
 * `solutions/blog` (Next 16.0.10) the page reads `params.slug` without awaiting
 * it, finds no post and calls `notFound()`, so all three paths under
 * `/blog/[slug]` are prerendered 404 pages with `"status": 404` in their
 * `.meta`. Requesting those measures the not-found page.
 */
async function recordBuildStatuses(
  nextDir: string,
  prerender: PrerenderManifest | undefined
): Promise<void> {
  const dynamic = Object.entries(prerender?.routes ?? {}).filter(
    ([, entry]) => typeof entry.srcRoute === "string"
  );
  await Promise.all(
    dynamic.map(async ([concrete, entry]) => {
      try {
        const meta: unknown = JSON.parse(
          await readFile(path.join(nextDir, "server", "app", `${concrete}.meta`), "utf8")
        );
        const status = (meta as { status?: unknown } | null)?.status;
        if (typeof status === "number") {
          entry.buildStatus = status;
        }
      } catch {
        // No `.meta` (Pages Router, older builds): nothing on record.
      }
    })
  );
}

/** Whether the build was configured with `trailingSlash: true`; false when it does not say. */
async function usesTrailingSlash(nextDir: string): Promise<boolean> {
  try {
    const parsed: unknown = JSON.parse(
      await readFile(path.join(nextDir, "required-server-files.json"), "utf8")
    );
    return (parsed as { config?: { trailingSlash?: unknown } } | null)?.config?.trailingSlash === true;
  } catch {
    return false;
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

async function readManifest<T>(file: string, parse: (raw: unknown) => T): Promise<T> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch (cause) {
    throw new TargetError(
      "BAD_MANIFEST",
      `Could not read ${file}: ${cause instanceof Error ? cause.message : String(cause)}`
    );
  }
  try {
    return parse(raw);
  } catch {
    throw new TargetError(
      "BAD_MANIFEST",
      `${file} does not match the expected Next.js manifest shape. ` +
        `This Next.js version may not be supported yet.`
    );
  }
}

/**
 * Where the standalone build actually put `server.js`.
 *
 * A single-package app puts it at the root of the standalone tree. A monorepo
 * does not: Next preserves the app's path relative to the workspace root it
 * detected, so an app in `client/` ships its server at
 * `.next/standalone/client/server.js`, with `node_modules` hoisted one level
 * above it. Looking only at the root of the tree told those users their build
 * had no standalone output at all, and the only way past the message was to
 * move the tree by hand — which is what #71 did before it could run.
 *
 * That suffix is the app directory's own chain, so the candidates are
 * enumerable without walking the build: `client`, then `apps/client`, and so
 * on. A handful of `access` calls, and no guess about which `server.js` in a
 * tree full of dependencies is the right one.
 */
async function findStandaloneServer(
  appDir: string,
  standaloneDir: string
): Promise<string | undefined> {
  const atRoot = path.join(standaloneDir, "server.js");
  if (await exists(atRoot)) {
    return atRoot;
  }
  let current = path.resolve(appDir);
  let suffix = "";
  for (;;) {
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    suffix = suffix === "" ? path.basename(current) : path.join(path.basename(current), suffix);
    const candidate = path.join(standaloneDir, suffix, "server.js");
    if (await exists(candidate)) {
      return candidate;
    }
    current = parent;
  }
}

/**
 * Validates that `appDir` contains a production build with
 * `output: "standalone"` and readable route manifests. Fails fast with an
 * actionable message otherwise.
 */
export async function validateTarget(appDir: string, customServer?: string): Promise<ValidatedTarget> {
  const nextDir = path.resolve(appDir, ".next");
  if (!(await exists(nextDir))) {
    throw new TargetError(
      "NO_BUILD",
      `No .next directory in ${path.resolve(appDir)} — run "next build" first.`
    );
  }

  if (customServer !== undefined && !(await exists(customServer))) {
    throw new TargetError("NO_SERVER", `No server file at ${customServer} (--server).`);
  }
  const standaloneServer =
    customServer ?? (await findStandaloneServer(appDir, path.join(nextDir, "standalone")));
  if (standaloneServer === undefined) {
    // This is the first wall every new user hits, so the message carries the
    // exact fix — three real apps needed hand-patching before this existed.
    throw new TargetError(
      "NO_STANDALONE",
      `No ${path.join(nextDir, "standalone", "server.js")}.\n` +
        `next-leak measures the standalone server bundle. Build it without touching your config:\n\n` +
        `    NEXT_PRIVATE_STANDALONE=1 next build\n\n` +
        `(with your own build script: NEXT_PRIVATE_STANDALONE=1 npm run build). Next reads that\n` +
        `variable as the default for "output"; to keep it, set output: "standalone" in next.config.\n` +
        `Either way it only changes how the build is packaged — not how your app behaves.\n` +
        `An app with its own server file is measured with --server <file> instead.`
    );
  }

  // A build has an App Router manifest, a Pages Router manifest, or both.
  // Requiring the App Router one made every Pages-only app fail with a raw
  // ENOENT, which is both wrong (server leaks are not App Router exclusive)
  // and unreadable.
  const appPathsFile = path.join(nextDir, "server", "app-paths-manifest.json");
  const pagesFile = path.join(nextDir, "server", "pages-manifest.json");
  const appPaths = (await exists(appPathsFile))
    ? await readManifest(appPathsFile, (raw) => appPathsManifestSchema.parse(raw))
    : {};
  const pages = (await exists(pagesFile))
    ? await readManifest(pagesFile, (raw) => pagesManifestSchema.parse(raw))
    : {};

  if (Object.keys(appPaths).length === 0 && Object.keys(pages).length === 0) {
    throw new TargetError(
      "BAD_MANIFEST",
      `No routes found in ${nextDir}/server: neither app-paths-manifest.json nor ` +
        `pages-manifest.json is present. Rebuild the app with "next build".`
    );
  }

  // Read only to validate the build's shape; nothing downstream consumes it.
  const routesFile = path.join(nextDir, "routes-manifest.json");
  const routes = (await exists(routesFile))
    ? await readManifest(routesFile, (raw) => routesManifestSchema.parse(raw))
    : undefined;

  // Absent on an app with nothing prerendered, which is not an error: it just
  // means no route needs driving through revalidation.
  const prerenderFile = path.join(nextDir, "prerender-manifest.json");
  const prerender = (await exists(prerenderFile))
    ? await readManifest(prerenderFile, (raw) => prerenderManifestSchema.parse(raw))
    : undefined;

  await recordBuildStatuses(nextDir, prerender);

  return {
    appDir: path.resolve(appDir),
    standaloneServer,
    ...(customServer !== undefined && { serverCwd: path.resolve(appDir) }),
    appPaths,
    pages,
    routes,
    prerender,
    ...((await usesTrailingSlash(nextDir)) && { trailingSlash: true as const }),
  };
}
