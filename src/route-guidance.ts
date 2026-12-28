import { dynamicSegmentsOf } from "./route-config.js";
import type { PrerenderManifest } from "./manifests.js";

/** What to write when nothing better is known: obviously a placeholder. */
const PLACEHOLDER = "REPLACE-ME";

/**
 * Turns a prerendered value into one that varies per request.
 *
 * A value the build already prerendered is the one value guaranteed *not* to
 * measure anything: every request hits the same warm cache entry and the route
 * reads as flat no matter what it retains. That is a silent false negative, and
 * it lands on exactly the leaks being reported now — `use cache`,
 * `cacheComponents` and ISR all key on the params
 * (vercel/next.js#97938, #97776, #97424, #92287).
 *
 * The prerendered value is still the best hint available: it shows the shape
 * the app accepts. So the shape is kept and only the tail is made to move —
 * `post-0` becomes `post-{n}`, `seed` becomes `seed-{n}`.
 *
 * If the app answers 404 for params it never prerendered, the run says so
 * loudly through its non-2xx count. A noisy 404 is a far better outcome than a
 * quiet `stable`.
 */
export function varyingValueFrom(prerendered: string): string {
  // A trailing number is the common generated shape (`post-0`, `item-42`);
  // replacing it keeps the prefix the app routes on.
  const numbered = /^(.*?)(\d+)$/.exec(prerendered);
  if (numbered !== null && numbered[1] !== "") {
    return `${numbered[1]}{n}`;
  }
  return `${prerendered}-{n}`;
}

/**
 * Sample values lifted from paths the build actually prerendered.
 *
 * A skeleton full of placeholders still leaves the user guessing what a valid
 * value looks like. The build already knows: `prerender-manifest.json` lists
 * concrete paths, each pointing back at its template through `srcRoute`, so a
 * template like `/posts/[slug]` can be filled with a real `post-0` that will
 * resolve on the first try.
 */
export function sampleValuesFromManifest(
  manifest: PrerenderManifest | undefined,
  routeTemplate: string
): Record<string, string> | null {
  const routes = manifest?.routes;
  if (routes === undefined) {
    return null;
  }
  const concrete = Object.entries(routes).find(([, entry]) => entry.srcRoute === routeTemplate)?.[0];
  if (concrete === undefined) {
    return null;
  }

  const templateSegments = routeTemplate.split("/");
  const concreteSegments = concrete.split("/");
  const values: Record<string, string> = {};
  for (const [index, segment] of templateSegments.entries()) {
    const dynamic = dynamicSegmentsOf(segment);
    const parameter = dynamic[0];
    if (parameter === undefined) {
      continue;
    }
    // A catch-all swallows every remaining segment, so its value is the rest
    // of the concrete path rather than one segment of it.
    const value = parameter.catchAll
      ? concreteSegments.slice(index).join("/")
      : concreteSegments[index];
    if (value === undefined || value === "") {
      return null;
    }
    values[parameter.name] = value;
  }
  return Object.keys(values).length === 0 ? null : values;
}

/** How many prerendered paths one route's load cycles through. */
export const PRERENDERED_SAMPLE_LIMIT = 50;

/**
 * A path of the prerender manifest as a URL. Measured on Next 16.5.3: it lists
 * `/blog/ñu`, `/blog/100%` and `/blog/a%20b` raw but `/blog/c#` as
 * `/blog/c%23`. Next escapes only the delimiters `/ # ? \` and what already
 * reads as one of their escapes; encoded again those ask for another page.
 */
function encodeListedPath(concrete: string): string {
  return encodeURI(concrete).replace(/%25(?=(?:25)?(?:2F|23|3F|5C))/gi, "%");
}

/**
 * The paths the build prerendered for a dynamic route, ready to request.
 *
 * A route with no sample params used to be skipped, and on a real site those
 * are the routes that matter: every page of tailwindcss.com's docs and blog
 * sits behind `/docs/[slug]` and `/blog/[slug]`, 230 prerendered paths the
 * first run left unmeasured. Cycling through what the build generated is the
 * traffic such a site gets. It is a closed set, so it will not show a leak
 * keyed by params the build never saw; sample params with `{n}` do that.
 */
export function prerenderedPathsFor(
  manifest: PrerenderManifest | undefined,
  routeTemplate: string,
  limit: number = PRERENDERED_SAMPLE_LIMIT
): string[] {
  if (dynamicSegmentsOf(routeTemplate).length === 0) {
    return [];
  }
  return Object.entries(manifest?.routes ?? {})
    .filter(([, entry]) => entry.srcRoute === routeTemplate && !renderedAnError(entry))
    .map(([concrete]) => encodeListedPath(concrete))
    .sort((a, b) => a.localeCompare(b))
    .slice(0, limit);
}

/**
 * The `next-leak.config.json` that would measure the routes a run had to skip.
 *
 * Printed rather than merely referenced: telling someone a config file exists
 * and leaving them to work out its shape is the difference between a run they
 * can fix in ten seconds and one they abandon.
 */
export function renderConfigSkeleton(
  routeTemplates: readonly string[],
  manifest: PrerenderManifest | undefined = undefined
): string | null {
  const routes: Record<string, Record<string, string>> = {};
  for (const template of routeTemplates) {
    const segments = dynamicSegmentsOf(template);
    if (segments.length === 0) {
      continue;
    }
    const sampled = sampleValuesFromManifest(manifest, template);
    const values: Record<string, string> = {};
    for (const segment of segments) {
      const prerendered = sampled?.[segment.name];
      // The placeholder moves too. A bare `REPLACE-ME` invites one fixed value,
      // and one fixed value measures one cache entry: the false negative
      // `varyingValueFrom` exists to prevent. Measured on the
      // vercel/next.js#99335 reproduction, where the build prerendered nothing
      // and the skeleton was the only guidance. The messages that print it say
      // to keep the `{n}`.
      values[segment.name] = varyingValueFrom(prerendered ?? PLACEHOLDER);
    }
    routes[template] = values;
  }
  return Object.keys(routes).length === 0 ? null : JSON.stringify({ routes }, null, 2);
}

/** Whether a rendered skeleton still needs the user to fill anything in. */
export function hasPlaceholders(skeleton: string): boolean {
  return skeleton.includes(PLACEHOLDER);
}

/** What `--write-config` prints after writing a skeleton: how to edit it. */
export function writtenConfigNote(skeleton: string): string {
  if (hasPlaceholders(skeleton)) {
    return (
      `replace each ${PLACEHOLDER} with the shape of a value that exists in your app, ` +
      "and keep the `-{n}` after it: a fixed value measures one cache entry and " +
      "reads as flat whatever the route retains"
    );
  }
  return (
    "`{n}` gives every request a different value: a prerendered one serves the " +
    "warm cache and reads as flat whatever the route retains. Use `{n%200}` to " +
    "revisit a fixed set of keys, and drop the marker only if the app 404s on " +
    "params it never prerendered."
  );
}

function renderedAnError(entry: { buildStatus?: number | undefined }): boolean {
  return entry.buildStatus !== undefined && entry.buildStatus >= 400;
}

/**
 * The status every prerendered path of a dynamic route was built with, when
 * all of them are error pages; null when any rendered or none exists.
 */
export function prerenderedErrorStatus(
  manifest: PrerenderManifest | undefined,
  routeTemplate: string
): number | null {
  const entries = Object.values(manifest?.routes ?? {}).filter(
    (entry) => entry.srcRoute === routeTemplate
  );
  const first = entries[0];
  return first !== undefined && entries.every(renderedAnError) ? (first.buildStatus ?? null) : null;
}

/**
 * A request path as an app with `trailingSlash: true` serves it.
 *
 * Next answers the slashless form of every page with a 308 to the slashed one,
 * and a run that requested routes as they are named measured none of them: on
 * timlrx/tailwind-nextjs-starter-blog, 8 of 12 routes came back as redirects.
 * Paths whose last segment has a dot (`/robots.txt`, `/feed.xml`) go the other
 * way in Next's own rule and are left alone.
 */
export function withTrailingSlash(requestPath: string, trailingSlash: boolean | undefined): string {
  if (trailingSlash !== true) {
    return requestPath;
  }
  const queryAt = requestPath.indexOf("?");
  const pathname = queryAt === -1 ? requestPath : requestPath.slice(0, queryAt);
  const lastSegment = pathname.slice(pathname.lastIndexOf("/") + 1);
  if (pathname.endsWith("/") || lastSegment.includes(".")) {
    return requestPath;
  }
  return `${pathname}/${queryAt === -1 ? "" : requestPath.slice(queryAt)}`;
}

/**
 * A request path under the app's `basePath`.
 *
 * The build's manifests name routes without it, and the server answers 404 for
 * every one of them at that name: an app deployed under `/docs` only serves
 * `/docs/...`. The root route is the prefix itself.
 */
export function withBasePath(requestPath: string, basePath: string | undefined): string {
  if (basePath === undefined || basePath === "" || basePath === "/") {
    return requestPath;
  }
  return requestPath === "/" || requestPath.startsWith("/?")
    ? `${basePath}${requestPath.slice(1)}`
    : `${basePath}${requestPath}`;
}

/** A route's request path as this build serves it: under its base path, slashed if configured. */
export function servedPath(
  requestPath: string,
  target: { routes?: { basePath: string } | undefined; trailingSlash?: boolean | undefined }
): string {
  return withTrailingSlash(withBasePath(requestPath, target.routes?.basePath), target.trailingSlash);
}
