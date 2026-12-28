import * as z from "zod/mini";
import "./zod-messages.js";
import type { Parser } from "./parser.js";

/** `.next/server/app-paths-manifest.json`: app path → server bundle. */
export type AppPathsManifest = Record<string, string>;
export const appPathsManifestSchema: Parser<AppPathsManifest> = z.record(z.string(), z.string());

/** `.next/server/pages-manifest.json`: page path → server bundle. */
export type PagesManifest = Record<string, string>;
export const pagesManifestSchema: Parser<PagesManifest> = z.record(z.string(), z.string());

const routeEntrySchema = z.looseObject({
  page: z.string(),
  regex: z.string(),
});

type RouteEntry = { [key: string]: unknown; page: string; regex: string };

/** `.next/routes-manifest.json` — only the fields the tool relies on. */
export type RoutesManifest = {
  [key: string]: unknown;
  version: number;
  basePath: string;
  staticRoutes: RouteEntry[];
  dynamicRoutes: RouteEntry[];
  i18n?: { [key: string]: unknown; locales: string[] } | undefined;
};

export const routesManifestSchema: Parser<RoutesManifest> = z.looseObject({
  version: z.number(),
  basePath: z.string(),
  staticRoutes: z.array(routeEntrySchema),
  dynamicRoutes: z.array(routeEntrySchema),
  i18n: z.optional(z.looseObject({ locales: z.array(z.string()) })),
});

/**
 * `.next/prerender-manifest.json` — only the fields ISR handling relies on.
 *
 * `routes` holds concrete prerendered paths; a dynamic template's revalidation
 * period lives on those entries, linked back by `srcRoute`, not on the
 * `dynamicRoutes` entry for the template itself. On the vercel/next.js#96533
 * reproduction, `/posts/[slug]` carries no period while its 200 concrete
 * `/posts/post-N` entries each carry `initialRevalidateSeconds: 3600` with
 * `srcRoute: "/posts/[slug]"`.
 */
export type PrerenderManifest = {
  [key: string]: unknown;
  routes?:
    | Record<
        string,
        {
          [key: string]: unknown;
          initialRevalidateSeconds?: number | false | undefined;
          srcRoute?: string | null | undefined;
          /**
           * The status the build recorded for this prerendered path, when it
           * is not 200. Not in the manifest: read from the path's `.meta` file
           * when the build is loaded.
           */
          buildStatus?: number | undefined;
        }
      >
    | undefined;
  dynamicRoutes?: Record<string, { [key: string]: unknown; fallback?: unknown }> | undefined;
  preview?: { [key: string]: unknown; previewModeId: string } | undefined;
};

export const prerenderManifestSchema: Parser<PrerenderManifest> = z.looseObject({
  routes: z.optional(
    z.record(
      z.string(),
      z.looseObject({
        // `false` on a route that is prerendered but never revalidates.
        initialRevalidateSeconds: z.optional(z.union([z.number(), z.literal(false)])),
        srcRoute: z.optional(z.nullable(z.string())),
        buildStatus: z.optional(z.number()),
      })
    )
  ),
  // Read only for `fallback`, and left untyped: its shape has changed across
  // Next versions (`null`, `false`, an HTML path, a PPR shell), and a template
  // the tool cannot classify must not fail the whole manifest.
  dynamicRoutes: z.optional(z.record(z.string(), z.looseObject({ fallback: z.optional(z.unknown()) }))),
  preview: z.optional(z.looseObject({ previewModeId: z.string() })),
});

export type RouteKind = "page" | "route-handler" | "rewrite";

export type DiscoveredRoute = {
  /** Request path, e.g. "/" or "/products/[id]". */
  path: string;
  kind: RouteKind;
  /** True when the path needs sample param values before it can be requested. */
  dynamic: boolean;
  /** Set when the route exists but cannot be requested directly. */
  unaddressableReason?: string;
  /** A rewrite with `basePath: false`: it is requested as named, not under the app's base path. */
  outsideBasePath?: true;
};

const INTERNAL_PATHS = new Set(["/_global-error", "/_not-found"]);

/** `(.)`, `(..)`, `(..)(..)`, `(...)` — Next.js intercepting-route markers. */
const INTERCEPTING_SEGMENT = /^(\(\.{1,3}\))+/;

/**
 * Metadata conventions Next.js accepts *only* as a static file, so the route
 * handler it generates just serves bytes and no user code runs on the path.
 * `sitemap`, `robots`, `icon` and `opengraph-image` are deliberately absent:
 * each also has a `.ts`/`.tsx` generating form that a manifest key cannot be
 * told apart from the static one, and that form can leak like any other route.
 */
const STATIC_ASSET_PATHS = new Set(["/favicon.ico"]);

/** Why this path cannot be measured as a route, or undefined when it can. */
function unaddressableReason(routePath: string): string | undefined {
  // Intercepting routes only exist during client navigation; requesting
  // them directly 404s. Surfacing them as "failed" (which is what measuring
  // them produced) blamed the user for a Next.js routing feature.
  if (routePath.split("/").some((segment) => INTERCEPTING_SEGMENT.test(segment))) {
    return "intercepting route — only reachable via client navigation";
  }
  // On a virgin create-next-app this was half the run's wall clock, spent on
  // the one route nobody suspects of leaking.
  if (STATIC_ASSET_PATHS.has(routePath)) {
    return "static asset served by a generated handler — no user code to leak";
  }
  return undefined;
}

/**
 * Turns an app-paths-manifest key into a request path: strips the trailing
 * `/page` or `/route`, route groups `(group)`, and parallel-route slots
 * `@slot`. Returns null for keys that are not requestable routes.
 */
export function toRequestPath(manifestKey: string): { path: string; kind: RouteKind } | null {
  let kind: RouteKind;
  let withoutSuffix: string;
  if (manifestKey.endsWith("/page")) {
    kind = "page";
    withoutSuffix = manifestKey.slice(0, -"/page".length);
  } else if (manifestKey.endsWith("/route")) {
    kind = "route-handler";
    withoutSuffix = manifestKey.slice(0, -"/route".length);
  } else {
    return null;
  }

  const segments = withoutSuffix
    .split("/")
    .filter((segment) => segment !== "")
    .filter((segment) => !(segment.startsWith("(") && segment.endsWith(")")))
    .filter((segment) => !segment.startsWith("@"));

  return { path: `/${segments.join("/")}`, kind };
}

/**
 * Pages Router entries that exist in every build and are not routes a user
 * would measure: the app/document wrappers and the built-in error pages.
 */
const PAGES_INTERNAL = new Set(["/_app", "/_document", "/_error", "/404", "/500"]);

/**
 * Routes from a Pages Router build.
 *
 * Server-side leaks are not an App Router exclusive — vercel/next.js#95094
 * leaks through Pages middleware — and refusing to read this manifest made
 * next-leak fail with a raw ENOENT on any Pages-only app.
 *
 * Statically prerendered pages (`.html` bundles) are kept deliberately: they
 * still travel the server's request path, so a leak there is a real finding,
 * and dropping routes silently is worse than measuring a cheap one.
 */
export function discoverPagesRoutes(
  pages: PagesManifest,
  locales: readonly string[] = []
): DiscoveredRoute[] {
  const routes = new Map<string, DiscoveredRoute>();
  for (const key of Object.keys(pages)) {
    const path = withoutLocale(key, locales);
    if (PAGES_INTERNAL.has(path) || routes.has(path)) {
      continue;
    }
    routes.set(path, {
      path,
      kind: path === "/api" || path.startsWith("/api/") ? "route-handler" : "page",
      dynamic: path.includes("["),
    });
  }
  return [...routes.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * With `i18n` configured, a prerendered page is listed once per locale
 * (`/en/comments`, `/es/comments`) while a rendered one keeps its bare path.
 * Left as they were, the same page was three routes, none of them the one
 * `--routes /comments` asks for, and `/en/404` got past the internal list.
 */
export function withoutLocale(key: string, locales: readonly string[]): string {
  const [, first = "", ...rest] = key.split("/");
  return locales.includes(first) ? `/${rest.join("/")}` : key;
}

export function discoverRoutes(appPaths: AppPathsManifest): DiscoveredRoute[] {
  // Parallel-route slots (@modal/page) collapse onto their parent's path
  // after stripping — keep one entry per request path.
  const routes = new Map<string, DiscoveredRoute>();
  for (const key of Object.keys(appPaths)) {
    const parsed = toRequestPath(key);
    if (parsed === null || INTERNAL_PATHS.has(parsed.path) || routes.has(parsed.path)) {
      continue;
    }
    const reason = unaddressableReason(parsed.path);
    routes.set(parsed.path, {
      path: parsed.path,
      kind: parsed.kind,
      dynamic: parsed.path.includes("["),
      ...(reason !== undefined && { unaddressableReason: reason }),
    });
  }
  return [...routes.values()].sort((a, b) => a.path.localeCompare(b.path));
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;

/** `rewrites` is a flat list up to Next 9 and three named phases since. */
function rewriteEntries(rewrites: unknown): unknown[] {
  if (Array.isArray(rewrites)) {
    return rewrites;
  }
  if (!isRecord(rewrites)) {
    return [];
  }
  return [rewrites.beforeFiles, rewrites.afterFiles, rewrites.fallback].flatMap((phase) =>
    Array.isArray(phase) ? phase : []
  );
}

/** What Next puts before the source of every rewrite of an app with `i18n`. */
const LOCALE_PREFIX = /^\/:nextInternalLocale\([^)]*\)/;

/**
 * A rewrite's source as next.config has it. The manifest has it processed: under
 * the base path unless the entry opts out, with a locale matcher in front on an
 * app with `i18n`. Measured on Next 16.5.3, `/ext` with `basePath: "/docs"` and
 * two locales: `/docs/:nextInternalLocale(en|fr)/ext`. A request without a
 * locale gets the default one.
 */
function configuredSource(source: string, basePath: string): string {
  const underBase = basePath !== "" && (source === basePath || source.startsWith(`${basePath}/`));
  const local = (underBase ? source.slice(basePath.length) : source).replace(LOCALE_PREFIX, "");
  return local === "" ? "/" : local;
}

/** A source with no params, wildcards or groups: the path itself is requestable. */
const PLAIN_SOURCE = /^\/[\w\-./]*$/;

/**
 * Rewrites to another origin, which Next serves through its own proxy
 * (`next/dist/compiled/httpxy`) rather than through a page or a handler, so no
 * other manifest lists them. vercel/next.js#97757 is on that path.
 *
 * Measuring one sends the whole run's load to that origin, which may be
 * somebody else's API. It is listed, and measured only when `--routes` names
 * its source exactly. Entries with `has`/`missing` conditions or a pattern in
 * the source are left out: the path alone does not reach them.
 */
export function discoverRewriteRoutes(
  manifest: RoutesManifest | undefined,
  named: readonly string[] = []
): DiscoveredRoute[] {
  const routes = new Map<string, DiscoveredRoute>();
  for (const entry of rewriteEntries(manifest?.rewrites)) {
    if (!isRecord(entry) || entry.has !== undefined || entry.missing !== undefined) {
      continue;
    }
    const { destination } = entry;
    if (typeof entry.source !== "string" || typeof destination !== "string") {
      continue;
    }
    const outsideBasePath = entry.basePath === false && (manifest?.basePath ?? "") !== "";
    const source = configuredSource(entry.source, outsideBasePath ? "" : (manifest?.basePath ?? ""));
    if (!PLAIN_SOURCE.test(source)) {
      continue;
    }
    if (!/^https?:\/\//.test(destination) || !URL.canParse(destination) || routes.has(source)) {
      continue;
    }
    const { host } = new URL(destination);
    routes.set(source, {
      path: source,
      kind: "rewrite",
      dynamic: false,
      ...(outsideBasePath && { outsideBasePath }),
      ...(!named.includes(source) && {
        unaddressableReason:
          `rewrite to ${host} — measuring it sends the run's load to that origin; ` +
          `pass --routes ${source} to measure it`,
      }),
    });
  }
  return [...routes.values()].sort((a, b) => a.path.localeCompare(b.path));
}
