import {
  discoverPagesRoutes,
  discoverRoutes,
  withoutLocale,
  type DiscoveredRoute,
  type PrerenderManifest,
} from "./manifests.js";
import type { ValidatedTarget } from "./target.js";

/**
 * How a route's response is produced, as far as the build says.
 *
 * - `static`: prerendered, never revalidated, and nothing else renders on demand.
 * - `revalidated`: prerendered, and re-rendered on a period.
 * - `per-request`: everything else, including what the manifests cannot classify.
 */
export type RenderMode = "per-request" | "revalidated" | "static";

/** The parts of a loaded build the classification reads. */
export type RenderModeBuild = Pick<ValidatedTarget, "appPaths" | "pages" | "prerender"> &
  Partial<Pick<ValidatedTarget, "routes">>;

type PrerenderEntry = NonNullable<PrerenderManifest["routes"]>[string];

type KnownPaths = { app: ReadonlySet<string>; pages: ReadonlySet<string> };

// A build is read once per run and a run asks about every route, so the path
// sets are built once per build object rather than once per route.
const knownPathsByBuild = new WeakMap<RenderModeBuild, KnownPaths>();

function knownPaths(build: RenderModeBuild): KnownPaths {
  let known = knownPathsByBuild.get(build);
  if (known === undefined) {
    known = {
      app: new Set(discoverRoutes(build.appPaths).map((route) => route.path)),
      pages: new Set(
        discoverPagesRoutes(build.pages, build.routes?.i18n?.locales).map((route) => route.path)
      ),
    };
    knownPathsByBuild.set(build, known);
  }
  return known;
}

/**
 * The prerender entries that belong to a route: the entry under its own path
 * (a static page, a route handler, a Pages Router page with no params) and the
 * concrete paths of a dynamic template, linked back by `srcRoute`.
 *
 * Measured on Next 16.5.0: an App Router page carries `srcRoute` equal to its
 * own path, a Pages Router `getStaticProps` page carries `srcRoute: null`, and
 * a concrete path of either router carries the template.
 */
function entriesOf(
  route: string,
  prerender: PrerenderManifest,
  locales: readonly string[]
): PrerenderEntry[] {
  return Object.entries(prerender.routes ?? {})
    .filter(([key, entry]) => withoutLocale(key, locales) === route || entry.srcRoute === route)
    .map(([, entry]) => entry);
}

/**
 * Whether the build leaves the route to be rendered on demand for some request.
 *
 * With `cacheComponents` a page with a dynamic hole is still prerendered with
 * `initialRevalidateSeconds: false`, and the build marks it `compute:
 * "resuming"`, `response: "initial"`: the static shell is served and the rest
 * runs on every request. Read only for `compute`, which stays untyped like
 * `fallback`.
 */
function rendersOnDemand(entry: PrerenderEntry): boolean {
  return entry.compute === "resuming";
}

/**
 * Whether the template renders a param the build did not list when asked.
 * `fallback: false` 404s it. `null` is a blocking fallback, a string a fallback
 * shell, and a template the manifest does not list cannot be told apart from
 * either, so only `false` counts as closed.
 */
function dynamicTemplateIsClosed(prerender: PrerenderManifest, route: string): boolean {
  return prerender.dynamicRoutes?.[route]?.fallback === false;
}

function modeFromEntries(
  route: DiscoveredRoute,
  prerender: PrerenderManifest,
  locales: readonly string[]
): RenderMode {
  const entries = entriesOf(route.path, prerender, locales);
  if (entries.some((entry) => typeof entry.initialRevalidateSeconds === "number")) {
    return "revalidated";
  }
  // No entry at all: nothing was prerendered for it, e.g. a page under
  // `force-dynamic` or a route handler that reads the request. A dynamic
  // template with a closed fallback and no listed param serves nothing, so it
  // is left unclassified rather than called static.
  if (entries.length === 0 || !entries.every((entry) => entry.initialRevalidateSeconds === false)) {
    return "per-request";
  }
  if (entries.some(rendersOnDemand)) {
    return "per-request";
  }
  if (route.dynamic && !dynamicTemplateIsClosed(prerender, route.path)) {
    return "per-request";
  }
  return "static";
}

/**
 * How a route renders, from the manifests `validateTarget` already loads.
 *
 * Measured on Next 16.5.0 (output standalone), one app of each kind:
 *
 * - App Router page, no config: entry `initialRevalidateSeconds: false`,
 *   `srcRoute` its own path.
 * - `revalidate = 60`: same entry with `initialRevalidateSeconds: 60`.
 * - `dynamic = "force-dynamic"`: no entry at all.
 * - `generateStaticParams` with `dynamicParams = false`: concrete entries with
 *   `false`, and `dynamicRoutes` `fallback: false`.
 * - `generateStaticParams` with the default `dynamicParams`: the same concrete
 *   entries, and `fallback: null`, so any other param renders on demand.
 * - GET handler that returns a constant: no entry. Since Next 15 a GET handler
 *   is not cached by default, so it takes `dynamic = "force-static"` to get an
 *   entry (`routeType: "route"`, `false`).
 * - Pages Router page with no data function: pages-manifest value ends `.html`
 *   and there is no entry. `getStaticProps`: entry with `srcRoute: null`.
 *   `getStaticPaths` with `fallback: false`: concrete entries with `false`.
 *   `getServerSideProps`: a `.js` value and no entry.
 *
 * Anything else is `per-request`: a rewrite, a dev build (no prerender
 * manifest), and a route the manifests do not list.
 */
export function renderModeOf(route: DiscoveredRoute, build: RenderModeBuild): RenderMode {
  const { prerender } = build;
  if (route.kind === "rewrite" || prerender === undefined) {
    return "per-request";
  }
  const locales = build.routes?.i18n?.locales ?? [];
  const known = knownPaths(build);
  // An App Router route wins a path collision, as it does when routes are planned.
  if (known.app.has(route.path)) {
    return modeFromEntries(route, prerender, locales);
  }
  if (!known.pages.has(route.path)) {
    return "per-request";
  }
  const entries = entriesOf(route.path, prerender, locales);
  if (entries.length === 0 && !route.dynamic) {
    // With i18n a prerendered page is listed once per locale, all `.html`.
    const isHtml = Object.entries(build.pages).some(
      ([key, bundle]) => withoutLocale(key, locales) === route.path && bundle.endsWith(".html")
    );
    return isHtml ? "static" : "per-request";
  }
  return modeFromEntries(route, prerender, locales);
}
