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

const quote = (value: string): string => (/^[\w./@+-]+$/.test(value) ? value : `'${value.replace(/'/g, "'\\''")}'`);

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

/** Reads `export const config = { matcher }` when the matcher is a string or an array of strings. */
export function readMatcher(program: Node): Matcher {
  const body = ((program.program as Node | undefined)?.body as Node[] | undefined) ?? [];
  for (const statement of body) {
    if (statement.type !== "ExportNamedDeclaration") continue;
    const declaration = statement.declaration as Node | null | undefined;
    if (!isNode(declaration) || declaration.type !== "VariableDeclaration") continue;
    for (const item of (declaration.declarations as Node[]) ?? []) {
      if (identifierName(item.id) !== "config") continue;
      const init = item.init as Node | null | undefined;
      if (!isNode(init) || init.type !== "ObjectExpression") return { kind: "unreadable" };
      const property = ((init.properties as Node[]) ?? []).find(
        (entry) => entry.type === "ObjectProperty" && (identifierName(entry.key) ?? stringValue(entry.key)) === "matcher"
      );
      if (property === undefined) return { kind: "all" };
      const value = property.value as Node;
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
  }
  return { kind: "all" };
}

/** Simple prefix match: `/dashboard/:path*` covers /dashboard and everything below it. */
export function patternCovers(pattern: string, route: string): boolean | null {
  if (/[()]/.test(pattern)) return null;
  const prefix = pattern
    .replace(/\/?:[A-Za-z_]\w*[*+?]?$/, "")
    .replace(/\/?\*+$/, "");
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

