import path from "node:path";
import { identifierName, isNode, stringValue, type Node } from "./ast.js";

export const SAMPLE_PARAMS_URL = "https://github.com/xabierlameiro/next-leak#options";

const APP_ENTRY = /^(page|route)\.(tsx|jsx|ts|js)$/;
/** The metadata files that run code. Next serves each as a route handler of its own. */
const METADATA_IMAGE = /^((?:icon|apple-icon|opengraph-image|twitter-image)\d?)\.(?:tsx|jsx|ts|js)$/;
const METADATA_SITEMAP = /^sitemap\.(?:tsx|jsx|ts|js)$/;
/** These two are only read at the root of `app/`. */
const METADATA_ROOT = /^(robots|manifest)\.(?:tsx|jsx|ts|js)$/;
const PAGES_IGNORED = new Set(["_app", "_document", "_error"]);

export type Entry = { file: string; route: string; kind: "app" | "pages"; root: string };

const isGroup = (segment: string): boolean => /^\(.*\)$/.test(segment);

/** `_lib` is a private folder and `(.)photo` an intercepting route: no URL serves what is under them. */
const hasNoUrl = (segment: string): boolean => segment.startsWith("_") || /^\(\.{1,3}\)/.test(segment);

/** The hash Next puts on an image's name when a group or slot is above it (`djb2Hash` in shared/lib/hash). */
function groupSuffix(segments: string[]): string {
  if (!segments.some((segment) => isGroup(segment) || segment.startsWith("@"))) return "";
  let hash = 5381;
  for (const char of `/${segments.join("/")}`) hash = ((hash << 5) + hash + char.charCodeAt(0)) | 0;
  return `-${(hash >>> 0).toString(36).slice(0, 6)}`;
}

/** Whether the module makes one image or sitemap per id, which adds a segment for the id. */
const exportsName = (text: string, name: string): boolean =>
  new RegExp(String.raw`\bexport\s+(?:async\s+)?(?:function|const|let|var)\s+${name}\b|\bexport\s*\{[^}]*\b${name}\b`).test(text);

/**
 * The route Next generates for a metadata file (`opengraph-image.tsx`,
 * `sitemap.ts`, `robots.ts`), or null for any other file. `text` is its source.
 * Read off a 16.5.3 build: `/blog/opengraph-image`, `/sitemap.xml`,
 * `/cart/opengraph-image-1lspd2` under `(shop)`, and
 * `/img/opengraph-image/[__metadata_id__]` with `generateImageMetadata`.
 */
export function metadataRoute(appRoot: string, file: string, text: () => string): string | null {
  const relative = path.relative(appRoot, file).split(path.sep);
  const base = relative.pop() ?? "";
  if (relative.some(hasNoUrl)) return null;
  const parent = relative.filter((segment) => !isGroup(segment) && !segment.startsWith("@"));
  const at = (...last: string[]): string => `/${[...parent, ...last].join("/")}`;
  const image = METADATA_IMAGE.exec(base)?.[1];
  if (image !== undefined) {
    const name = image + groupSuffix(relative);
    return exportsName(text(), "generateImageMetadata") ? at(name, "[__metadata_id__]") : at(name);
  }
  if (METADATA_SITEMAP.test(base)) {
    return exportsName(text(), "generateSitemaps") ? at("sitemap", "[__metadata_id__]") : at("sitemap.xml");
  }
  const single = relative.length === 0 ? METADATA_ROOT.exec(base)?.[1] : undefined;
  if (single === undefined) return null;
  return single === "robots" ? "/robots.txt" : "/manifest.webmanifest";
}

/** The route an `app/` file serves, or null when the file is not a page or route handler. */
export function appRoute(appRoot: string, file: string): string | null {
  const relative = path.relative(appRoot, file).split(path.sep);
  const base = relative.pop() ?? "";
  if (!APP_ENTRY.test(base) || relative.some(hasNoUrl)) return null;
  const segments = relative.filter((segment) => !isGroup(segment) && !segment.startsWith("@"));
  return `/${segments.join("/")}`;
}

/** The route a `pages/` file serves, or null for _app, _document and _error. */
export function pagesRoute(pagesRoot: string, file: string): string | null {
  const relative = path.relative(pagesRoot, file).split(path.sep);
  const last = relative.pop() ?? "";
  const name = last.replace(/\.[cm]?[jt]sx?$/, "");
  if (relative.length === 0 && PAGES_IGNORED.has(name)) return null;
  if (name !== "index") relative.push(name);
  return `/${relative.join("/")}`;
}

export const isDynamic = (route: string): boolean => route.includes("[");

/** Static routes first, then shorter, then alphabetical: the cheapest to measure leads. */
export function rankRoutes(routes: Iterable<string>): string[] {
  return [...new Set(routes)].sort(
    (a, b) => Number(isDynamic(a)) - Number(isDynamic(b)) || a.length - b.length || a.localeCompare(b)
  );
}

const quote = (value: string): string => (/^[\w./@+-]+$/.test(value) ? value : `'${value.replaceAll("'", String.raw`'\''`)}'`);

export type Confirmation = { command: string; note?: string };

/** The next-leak command that would confirm a finding reached by these routes. */
export function confirmation(appPath: string, routes: string[]): Confirmation {
  const base = `npx next-leak ${quote(appPath)}`;
  if (routes.length === 0) {
    return { command: base, note: "no route was found that imports this file" };
  }
  const chosen = rankRoutes(routes).slice(0, 3);
  const command = `${base} --routes ${chosen.map(quote).join(",")}`;
  const dynamic = chosen.filter(isDynamic);
  if (dynamic.length === 0) return { command };
  return {
    command,
    note: `${dynamic.join(", ")} ${dynamic.length === 1 ? "has" : "have"} a dynamic segment, so measuring it needs sample params in next-leak.config.json (see ${SAMPLE_PARAMS_URL})`,
  };
}

export type Matcher = { kind: "all" } | { kind: "patterns"; patterns: string[] } | { kind: "unreadable" };

/** The `config` declarator of the first `export const` that declares one. */
function configDeclarator(program: Node): Node | undefined {
  const body = ((program.program as Node | undefined)?.body as Node[] | undefined) ?? [];
  for (const statement of body) {
    if (statement.type !== "ExportNamedDeclaration") continue;
    const declaration = statement.declaration as Node | null | undefined;
    if (!isNode(declaration) || declaration.type !== "VariableDeclaration") continue;
    const found = ((declaration.declarations as Node[]) ?? []).find((item) => identifierName(item.id) === "config");
    if (found !== undefined) return found;
  }
  return undefined;
}

function matcherFromValue(value: Node): Matcher {
  const single = stringValue(value);
  if (single !== null) return { kind: "patterns", patterns: [single] };
  if (value.type === "ArrayExpression") {
    const items = ((value.elements as unknown[]) ?? []).map(stringValue);
    if (items.length > 0 && items.every((entry): entry is string => entry !== null)) {
      return { kind: "patterns", patterns: items };
    }
  }
  return { kind: "unreadable" };
}

function matcherFromConfig(init: Node | null | undefined): Matcher {
  if (!isNode(init) || init.type !== "ObjectExpression") return { kind: "unreadable" };
  const property = ((init.properties as Node[]) ?? []).find(
    (entry) => entry.type === "ObjectProperty" && (identifierName(entry.key) ?? stringValue(entry.key)) === "matcher"
  );
  return property === undefined ? { kind: "all" } : matcherFromValue(property.value as Node);
}

/** Reads `export const config = { matcher }` when the matcher is a string or an array of strings. */
export function readMatcher(program: Node): Matcher {
  const declarator = configDeclarator(program);
  return declarator === undefined ? { kind: "all" } : matcherFromConfig(declarator.init as Node | null | undefined);
}

const isWordChar = (char: string | undefined): boolean => char !== undefined && /\w/.test(char);

/** How many segments a trailing `/:name` stands for, by its modifier. */
const PARAM_SEGMENTS: Record<string, { min: number; max: number }> = {
  "": { min: 1, max: 1 },
  "?": { min: 0, max: 1 },
  "+": { min: 1, max: Infinity },
  "*": { min: 0, max: Infinity },
};

type Split = { prefix: string; min: number; max: number };

/** Splits a trailing `/:name`, with an optional `*`, `+` or `?`, off a route pattern. */
function splitParamSuffix(pattern: string): Split | null {
  let end = pattern.length;
  const last = pattern[end - 1] ?? "";
  const modifier = "*+?".includes(last) ? last : "";
  end -= modifier.length;
  let start = end;
  while (start > 0 && isWordChar(pattern[start - 1])) start -= 1;
  if (start === end || !/[A-Za-z_]/.test(pattern[start] as string)) return null;
  if (pattern[start - 1] !== ":" || pattern[start - 2] !== "/") return null;
  return { prefix: pattern.slice(0, start - 2), ...(PARAM_SEGMENTS[modifier] as { min: number; max: number }) };
}

/** Splits trailing `*` characters, and the slash before them, off a route pattern. */
function splitTrailingStars(pattern: string): Split {
  let end = pattern.length;
  while (end > 0 && pattern[end - 1] === "*") end -= 1;
  if (end === pattern.length) return { prefix: pattern, min: 0, max: 0 };
  return { prefix: pattern.slice(0, end > 0 && pattern[end - 1] === "/" ? end - 1 : end), min: 0, max: Infinity };
}

/**
 * Whether a matcher pattern covers a static route, or null when the pattern is
 * more than a path with one parameter at its end and was not evaluated.
 * `/dashboard/:path*` covers /dashboard and everything below it, `/a/:id` only
 * the paths one segment below /a.
 */
export function patternCovers(pattern: string, route: string): boolean | null {
  if (/[()]/.test(pattern)) return null;
  const { prefix, min, max } = splitParamSuffix(pattern) ?? splitTrailingStars(pattern);
  if (/[:*{}]/.test(prefix)) return null;
  if (pattern === "/") return route === "/";
  if (route !== prefix && !route.startsWith(`${prefix}/`)) return false;
  const below = route.slice(prefix.length).split("/").filter(Boolean).length;
  return below >= min && below <= max;
}

/** Whether some pattern of the matcher is one `patternCovers` cannot evaluate. */
export function hasUnevaluatedPattern(matcher: Matcher): boolean {
  return matcher.kind === "patterns" && matcher.patterns.some((pattern) => patternCovers(pattern, "/") === null);
}

/** A static route of the app a matcher covers, `"all"` when no route is excluded, or null when none is. */
export function coveredStaticRoute(matcher: Matcher, routes: string[]): string | null {
  if (matcher.kind === "unreadable") return null;
  const statics = rankRoutes(routes.filter((route) => !isDynamic(route)));
  if (matcher.kind === "all") return statics[0] ?? null;
  return (
    statics.find((route) =>
      matcher.patterns.some((pattern) => patternCovers(pattern, route) === true)
    ) ?? null
  );
}

