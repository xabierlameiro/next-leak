import path from "node:path";
import { identifierName, isNode, stringValue, type Node } from "./ast.js";

export const SAMPLE_PARAMS_URL = "https://github.com/xabierlameiro/next-leak#options";

const APP_ENTRY = /^(page|route)\.(tsx|jsx|ts|js)$/;
const PAGES_IGNORED = new Set(["_app", "_document", "_error"]);

export type Entry = { file: string; route: string; kind: "app" | "pages"; root: string };

const isGroup = (segment: string): boolean => /^\(.*\)$/.test(segment);

/** The route an `app/` file serves, or null when the file is not a page or route handler. */
export function appRoute(appRoot: string, file: string): string | null {
  const relative = path.relative(appRoot, file).split(path.sep);
  const base = relative.pop() ?? "";
  if (!APP_ENTRY.test(base)) return null;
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

/** Removes a trailing `/:name`, with an optional `*`, `+` or `?`, from a route pattern. */
function stripParamSuffix(pattern: string): string {
  let end = pattern.length;
  if ("*+?".includes(pattern[end - 1] ?? "")) end -= 1;
  let start = end;
  while (start > 0 && isWordChar(pattern[start - 1])) start -= 1;
  if (start === end || pattern[start - 1] !== ":" || !/[A-Za-z_]/.test(pattern[start] as string)) return pattern;
  const colon = start - 1;
  return pattern.slice(0, colon > 0 && pattern[colon - 1] === "/" ? colon - 1 : colon);
}

/** Removes trailing `*` characters and the slash before them. */
function stripTrailingStars(pattern: string): string {
  let end = pattern.length;
  while (end > 0 && pattern[end - 1] === "*") end -= 1;
  if (end === pattern.length) return pattern;
  return pattern.slice(0, end > 0 && pattern[end - 1] === "/" ? end - 1 : end);
}

/** Simple prefix match: `/dashboard/:path*` covers /dashboard and everything below it. */
export function patternCovers(pattern: string, route: string): boolean | null {
  if (/[()]/.test(pattern)) return null;
  const prefix = stripTrailingStars(stripParamSuffix(pattern));
  if (prefix.includes(":") || prefix.includes("*")) return null;
  if (pattern === "/") return route === "/";
  if (prefix === pattern) return route === pattern;
  return prefix === "" || route === prefix || route.startsWith(`${prefix}/`);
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

