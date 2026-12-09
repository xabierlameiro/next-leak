import type { PrerenderManifest, RoutesManifest } from "./manifests.js";

/**
 * Candidate concrete paths for a dynamic route template that has no params
 * configured and no prerendered entry of its own.
 *
 * Everything here is a pure function over texts the caller already holds. No
 * module in this file makes a request. A candidate is a GUESS: the caller must
 * check each one with a request and keep only the ones that answer as a page.
 * Measured 2026-12-09 on vercel/turborepo apps/docs (Next 16.4.5):
 * `/en/agents.md` answers 307 (the default locale hides its prefix) while
 * `/cn/agents.md` answers 200, `/[lang]/og/[...slug]` answers 401 and the
 * `[[...slug]]` .mdx routes answer 404 for an invented slug.
 */

/** Most candidates any function returns. */
export const MAX_CANDIDATES = 50;

export type CandidateSource = "prerendered-by-segment" | "redirect" | "link" | "sitemap";

export type CandidatePath = { path: string; source: CandidateSource };

type TemplateSegment =
  | { kind: "static"; text: string }
  | { kind: "param"; name: string }
  | { kind: "rest"; name: string };

const PARAM_SEGMENT = /^\[(\[)?(\.\.\.)?([^[\]/]+)\]\]?$/;

function templateSegments(template: string): TemplateSegment[] {
  return template
    .split("/")
    .filter((segment) => segment !== "")
    .map((segment): TemplateSegment => {
      const match = PARAM_SEGMENT.exec(segment);
      if (match === null) {
        return { kind: "static", text: segment };
      }
      const name = match[3] ?? "";
      return match[2] === undefined && match[1] === undefined ? { kind: "param", name } : { kind: "rest", name };
    });
}

/**
 * The value each single-segment param of `template` takes in `concrete`, or
 * null when the path does not belong to the template. A catch-all ends the
 * walk: its value spans several segments and is no donor for a plain segment.
 */
function paramValues(template: TemplateSegment[], concrete: string): Map<string, string> | null {
  const parts = concrete.split("/").filter((part) => part !== "");
  const values = new Map<string, string>();
  for (const [index, segment] of template.entries()) {
    if (segment.kind === "rest") {
      return values;
    }
    const part = parts[index];
    if (part === undefined || (segment.kind === "static" && segment.text !== part)) {
      return null;
    }
    if (segment.kind === "param") {
      values.set(segment.name, part);
    }
  }
  return parts.length === template.length ? values : null;
}

/**
 * Paths for `template` built from values other templates were prerendered with.
 *
 * Measured on vercel/turborepo apps/docs: the build prerendered `/cn` and
 * `/en` for `/[lang]`, while `/[lang]/agents.md` (a handler with no
 * generateStaticParams of its own) has no entry. Borrowing the value of the
 * same-named segment gives `/cn/agents.md`, which answers 200, and
 * `/en/agents.md`, which answers 307.
 *
 * Only when EVERY dynamic segment gets a donated value: a catch-all, or a name
 * no other template shares, makes the whole source return nothing, because an
 * invented value for it only produces 404s (`/[lang]/og/[...slug]` -> 401).
 * Values come most-prerendered first, then by localeCompare.
 *
 * `routesManifest` is accepted so the call matches the other sources; the
 * prerender manifest alone says which paths exist.
 */
export function donorPaths(
  template: string,
  routesManifest: RoutesManifest | undefined,
  prerenderManifest: PrerenderManifest | undefined
): string[] {
  void routesManifest;
  const routes = prerenderManifest?.routes;
  const segments = templateSegments(template);
  const wanted = segments.filter((segment) => segment.kind !== "static");
  if (routes === undefined || wanted.length === 0 || wanted.some((segment) => segment.kind === "rest")) {
    return [];
  }
  const entries = Object.entries(routes);
  if (entries.some(([, entry]) => entry.srcRoute === template)) {
    return [];
  }

  // name -> value -> number of prerendered paths carrying it
  const counts = new Map<string, Map<string, number>>();
  for (const [concrete, entry] of entries) {
    const source = entry.srcRoute;
    if (typeof source !== "string" || source === template) {
      continue;
    }
    const values = paramValues(templateSegments(source), concrete);
    for (const [name, value] of values ?? []) {
      const byValue = counts.get(name) ?? new Map<string, number>();
      byValue.set(value, (byValue.get(value) ?? 0) + 1);
      counts.set(name, byValue);
    }
  }

  const ranked: string[][] = [];
  for (const segment of wanted) {
    const byValue = counts.get(segment.name);
    if (byValue === undefined) {
      return [];
    }
    ranked.push(
      [...byValue.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([value]) => value)
    );
  }

  const paths: string[] = [];
  const fill = (position: number, chosen: string[]): void => {
    if (paths.length >= MAX_CANDIDATES) {
      return;
    }
    if (position === ranked.length) {
      let next = 0;
      paths.push(
        `/${segments.map((segment) => (segment.kind === "static" ? segment.text : (chosen[next++] ?? ""))).join("/")}`
      );
      return;
    }
    for (const value of ranked[position] ?? []) {
      fill(position + 1, [...chosen, value]);
    }
  };
  fill(0, []);
  return paths;
}

/**
 * The path of a URL or root-relative reference, or null for anything that is
 * not a path on some http(s) origin: other schemes (`mailto:`, `javascript:`),
 * `//host/x` (protocol-relative, possibly another host), fragments and
 * relative references. Query and hash are dropped; the host is ignored,
 * because nodejs.org's sitemap lists `https://nodejs.org/en/...` while the
 * server under test is local.
 */
function pathOf(reference: string): string | null {
  const text = reference.trim();
  if (/^https?:\/\//i.test(text)) {
    try {
      return new URL(text).pathname;
    } catch {
      return null;
    }
  }
  if (!text.startsWith("/") || text.startsWith("//")) {
    return null;
  }
  const end = text.search(/[?#]/);
  return end === -1 ? text : text.slice(0, end);
}

/**
 * The path a `Location` header points at, or null when it is not a path
 * (another scheme, a protocol-relative URL, a relative reference). Measured on
 * nodejs.org: `GET /` answers 307 with Location `/en`.
 */
export function redirectTarget(location: string): string | null {
  return pathOf(location);
}

function compile(pattern: string): RegExp | null {
  try {
    return new RegExp(pattern);
  } catch {
    return null;
  }
}

/**
 * Distinct paths among `candidates` that `template` serves and no more
 * specific route does.
 *
 * Measured on nodejs.org apps/site: `/en/feed/blog.xml` matches the regex of
 * `/[locale]/[...path]` but belongs to `/[locale]/feed/[feed]`. Next sorts
 * `dynamicRoutes` by specificity, so only the entries listed BEFORE the
 * template can take a path from it, and a static route always can.
 */
export function pathsMatching(
  template: string,
  routesManifest: RoutesManifest | undefined,
  candidates: readonly string[]
): string[] {
  const dynamicRoutes = routesManifest?.dynamicRoutes ?? [];
  const index = dynamicRoutes.findIndex((entry) => entry.page === template);
  if (routesManifest === undefined || index === -1) {
    return [];
  }
  const own = compile(dynamicRoutes[index]?.regex ?? "");
  if (own === null) {
    return [];
  }
  const shadows = [...routesManifest.staticRoutes, ...dynamicRoutes.slice(0, index)]
    .map((entry) => compile(entry.regex))
    .filter((regex): regex is RegExp => regex !== null);

  const found = new Set<string>();
  for (const candidate of candidates) {
    const path = pathOf(candidate);
    if (path !== null && own.test(path) && !shadows.some((regex) => regex.test(path))) {
      found.add(path);
      if (found.size >= MAX_CANDIDATES) {
        break;
      }
    }
  }
  return [...found];
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

function decodeEntities(text: string): string {
  return text.replace(/&(?:#(\d+)|#x([\da-f]+)|(amp|lt|gt|quot|apos));/gi, (whole, dec, hex, named) => {
    if (named !== undefined) {
      return ENTITIES[(named as string).toLowerCase()] ?? whole;
    }
    const code = dec === undefined ? Number.parseInt(hex as string, 16) : Number.parseInt(dec as string, 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** `href` values of the `<a>` tags in `html`, in document order. */
export function linksIn(html: string): string[] {
  const hrefs: string[] = [];
  const anchor = /<a\b[^>]*?(?<![\w:-])href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/gi;
  for (const match of html.matchAll(anchor)) {
    hrefs.push(decodeEntities(match[1] ?? match[2] ?? match[3] ?? ""));
  }
  return hrefs;
}

/**
 * Text of every `<loc>` in a sitemap. A sitemap index lists other sitemaps in
 * `<loc>` too; they are returned with the rest and the caller decides.
 */
export function locsIn(xml: string): string[] {
  const locs: string[] = [];
  for (const match of xml.matchAll(/<loc\b[^>]*>([\s\S]*?)<\/loc>/gi)) {
    const text = (match[1] ?? "").trim().replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, "$1");
    locs.push(decodeEntities(text.trim()));
  }
  return locs;
}

export type CandidateInput = {
  routesManifest: RoutesManifest | undefined;
  prerenderManifest: PrerenderManifest | undefined;
  /** HTML texts (pages the caller fetched) to read links from. */
  linkSources?: string[];
  sitemapXml?: string;
  /** `Location` header values the caller saw. */
  redirectLocations?: string[];
};

/**
 * Candidate paths for `template`, from the cheapest source to the most
 * expensive one: prerendered-by-segment, redirect, link, sitemap. Distinct,
 * at most 50.
 *
 * Makes NO network request: the caller fetches and passes the texts in. The
 * result is a list of guesses and each one must be checked with a request
 * before it is measured. Measured 2026-12-09 on vercel/turborepo apps/docs:
 * `/en/agents.md` is a candidate by segment and answers 307, not 200.
 */
export function candidatePaths(template: string, input: CandidateInput): CandidatePath[] {
  const { routesManifest, prerenderManifest } = input;
  const redirects = (input.redirectLocations ?? []).flatMap((location) => redirectTarget(location) ?? []);
  const links = (input.linkSources ?? []).flatMap(linksIn);
  const sources: [CandidateSource, string[]][] = [
    ["prerendered-by-segment", donorPaths(template, routesManifest, prerenderManifest)],
    ["redirect", pathsMatching(template, routesManifest, redirects)],
    ["link", pathsMatching(template, routesManifest, links)],
    ["sitemap", pathsMatching(template, routesManifest, input.sitemapXml === undefined ? [] : locsIn(input.sitemapXml))],
  ];
  const seen = new Set<string>();
  const result: CandidatePath[] = [];
  for (const [source, paths] of sources) {
    for (const path of paths) {
      if (!seen.has(path) && result.length < MAX_CANDIDATES) {
        seen.add(path);
        result.push({ path, source });
      }
    }
  }
  return result;
}

/** Paths the preflight validated for one dynamic route, and where they came from. */
export type FoundPath = {
  /** Served paths that answered 2xx, in the order they were asked; the first is the request path. */
  paths: string[];
  /** Short plain note for the progress line and the report, e.g. `param "lang" from /[lang]`. */
  note: string;
};

/**
 * Which other template gave each single-segment param of `template` its value
 * in `concrete`. Measured on turborepo docs: `/cn/agents.md` takes `lang`
 * from the prerendered `/cn` of `/[lang]`. Empty when nothing donated it.
 */
export function donorSources(
  template: string,
  concrete: string,
  prerenderManifest: PrerenderManifest | undefined
): { name: string; from: string }[] {
  const templateParts = templateSegments(template);
  const wanted = templateParts.filter((segment) => segment.kind === "param");
  const parts = concrete.split("/").filter((part) => part !== "");
  const sources: { name: string; from: string }[] = [];
  for (const segment of wanted) {
    const value = parts[templateParts.indexOf(segment)];
    for (const [path, entry] of Object.entries(prerenderManifest?.routes ?? {})) {
      const from = entry.srcRoute;
      if (typeof from !== "string" || from === template) {
        continue;
      }
      if (segment.kind === "param" && paramValues(templateSegments(from), path)?.get(segment.name) === value) {
        sources.push({ name: segment.name, from });
        break;
      }
    }
  }
  return sources;
}
