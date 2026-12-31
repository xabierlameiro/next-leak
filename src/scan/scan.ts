import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { aliasCandidates, readAliases, type AliasMap } from "./aliases.js";
import { moduleSpecifiers, parseSource, setsBoolean, SOURCE_EXTENSIONS, type Node } from "./ast.js";
import { importedAxiosNames, type AxiosModule } from "./axios-imports.js";
import { MATCHERS } from "./matchers.js";
import { installedVersion } from "./packages.js";
import { compareOrdinal, isIgnoredIn } from "./project.js";
import {
  appRoute,
  confirmation,
  coveredStaticRoute,
  hasUnevaluatedPattern,
  metadataRoute,
  pagesRoute,
  rankRoutes,
  readMatcher,
  type Matcher,
} from "./routes.js";

/** Paths in the report use `/` on every platform, so the JSON reads the same everywhere. */
export const portable = (relative: string): string => relative.split(path.sep).join("/");
import { ACTIVE_RULES, CANDIDATE_RULES, type ScanRule } from "./rules.js";

export type Finding = {
  rule: string;
  /** Relative to the app directory. */
  file: string;
  line: number;
  column: number;
  routes: string[];
  command: string;
  note?: string;
};

export type ScanReport = {
  schemaVersion: 1;
  appDir: string;
  rules: string[];
  findings: Finding[];
  candidates?: Finding[];
  notParsed: Array<{ file: string; line: number; message: string }>;
  skipped: Array<{ rule: string; reason: string }>;
  elapsedMs: number;
  /** Only with `changed`: true when a listed file is one the scan covered. */
  coveredChanged?: boolean;
};

export type ScanOptions = {
  appDir: string;
  /** How the confirming commands name the app: relative to where the user runs next-leak. */
  appPath: string;
  candidates: boolean;
  /** Absolute paths of the changed files; findings elsewhere are dropped. */
  changed?: ReadonlySet<string>;
  signal?: AbortSignal;
};

/**
 * How a generated file announces itself. A comment that only mentions the word
 * (`// Serves the auto-generated social images`) is on a handwritten file, and
 * dropping it would lose its findings without a word.
 */
const GENERATED = new RegExp(
  [
    String.raw`@generated\b`,
    String.raw`\bthis (?:file|code|module) (?:is|was|has been) (?:auto-|automatically )?generated\b`,
    String.raw`\bthis is (?:an )?auto-generated\b`,
    String.raw`(?:^|\n)[ \t*/]*auto-generated(?:\s*$|\s*[.,:;!-]|\s+(?:file|code|by|from|with|using)\b)`,
    String.raw`\bauto-generated\b[\s\S]*\bdo not (?:edit|modify|change)\b`,
    String.raw`\bdo not (?:edit|modify|change)\b[\s\S]*\bauto-generated\b`,
  ].join("|"),
  "i"
);
const SOURCE = new RegExp(`(${SOURCE_EXTENSIONS.map((extension) => extension.replace(".", String.raw`\.`)).join("|")})$`);
const CONFIG_NAMES = ["next.config.js", "next.config.mjs", "next.config.ts", "next.config.cjs"];

/** The text of the first comment of a file, or "" when it does not start with one. */
export function firstComment(text: string): string {
  const source = text.replace(/^﻿/, "").replace(/^#!.*\n/, "");
  const block = /^\s*\/\*([\s\S]*?)\*\//.exec(source);
  if (block !== null) return block[1] ?? "";
  return lineComments(source);
}

/** The leading run of `//` comment lines, with the blank space before each. */
function lineComments(source: string): string {
  let end = 0;
  for (;;) {
    let start = end;
    while (start < source.length && /\s/.test(source[start] as string)) start += 1;
    if (!source.startsWith("//", start)) return source.slice(0, end);
    const newline = source.indexOf("\n", start);
    end = newline === -1 ? source.length : newline + 1;
  }
}

function listSources(dir: string, into: Set<string>): void {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!isIgnoredIn(dir, entry.name)) listSources(full, into);
    } else if (SOURCE.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      into.add(full);
    }
  }
}

function isFile(target: string): boolean {
  try {
    return statSync(target).isFile();
  } catch {
    return false;
  }
}

function indexOf(dir: string): string | null {
  for (const extension of SOURCE_EXTENSIONS) {
    const index = path.join(dir, `index${extension}`);
    if (isFile(index)) return index;
  }
  return null;
}

/** The file a module path means: the path itself, with an extension, or its index. */
function resolveFile(base: string): string | null {
  if (SOURCE.test(base) && isFile(base)) return base;
  for (const extension of SOURCE_EXTENSIONS) if (isFile(base + extension)) return base + extension;
  // `./x.js` written for a file that is x.ts
  const bare = base.replace(/\.[cm]?jsx?$/, "");
  if (bare !== base) for (const extension of SOURCE_EXTENSIONS) if (isFile(bare + extension)) return bare + extension;
  return indexOf(base);
}

/** `.`, `..`, `./lib/`: a directory, never a file beside it with the same name. */
const NAMES_DIRECTORY = /(?:^|\/)\.{0,2}$/;

function resolveSpecifier(specifier: string, from: string, aliases: AliasMap): string | null {
  if (specifier.startsWith(".")) {
    const target = path.resolve(path.dirname(from), specifier);
    return NAMES_DIRECTORY.test(specifier) ? indexOf(target) : resolveFile(target);
  }
  for (const candidate of aliasCandidates(specifier, aliases)) {
    const hit = resolveFile(candidate);
    if (hit !== null) return hit;
  }
  return null;
}

function ignoredPath(appDir: string, file: string): boolean {
  let parent = appDir;
  for (const segment of path.relative(appDir, path.dirname(file)).split(path.sep)) {
    if (segment !== ".." && isIgnoredIn(parent, segment)) return true;
    parent = path.join(parent, segment);
  }
  return false;
}

type Module = AxiosModule & { imports: string[] };

type Entries = {
  /** route -> files that serve it directly: the page or handler, its layouts, _app and _document. */
  roots: Map<string, string[]>;
  /** The roots that are metadata files (`/icon`, `/sitemap.xml`), not pages or handlers. */
  metadata: Set<string>;
  proxyFile: string | null;
  files: Set<string>;
  /** Files Next or Sentry runs once when the server starts. */
  startup: Set<string>;
};

const LAYOUT_EXTENSIONS = [".tsx", ".jsx", ".ts", ".js"];

type AddRoot = (route: string, file: string) => void;

/** Layouts and templates of every directory from the root down wrap the page. */
function addLayouts(appRoot: string, file: string, route: string, found: Set<string>, add: AddRoot): void {
  const relative = path.relative(appRoot, path.dirname(file)).split(path.sep).filter(Boolean);
  for (let depth = 0; depth <= relative.length; depth += 1) {
    const dir = path.join(appRoot, ...relative.slice(0, depth));
    for (const name of ["layout", "template"]) {
      for (const extension of LAYOUT_EXTENSIONS) {
        if (found.has(path.join(dir, name + extension))) add(route, path.join(dir, name + extension));
      }
    }
  }
}

function textOf(file: string): string {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
}

function collectAppRoutes(appRoot: string, files: Set<string>, metadata: Set<string>, add: AddRoot): void {
  const found = new Set<string>();
  listSources(appRoot, found);
  for (const file of found) {
    files.add(file);
    const generated = metadataRoute(appRoot, file, () => textOf(file));
    if (generated !== null) {
      metadata.add(generated);
      add(generated, file);
      continue;
    }
    const route = appRoute(appRoot, file);
    if (route === null) continue;
    add(route, file);
    // A route handler answers on its own: no layout renders around it.
    if (path.basename(file).startsWith("page.")) addLayouts(appRoot, file, route, found, add);
  }
}

function collectPagesRoutes(pagesRoot: string, files: Set<string>, add: AddRoot): void {
  const found = new Set<string>();
  listSources(pagesRoot, found);
  const shared = [...found].filter((file) => /^_(app|document)\.[cm]?[jt]sx?$/.test(path.relative(pagesRoot, file)));
  for (const file of found) {
    files.add(file);
    const route = pagesRoute(pagesRoot, file);
    if (route === null) continue;
    add(route, file);
    if (route !== "/api" && !route.startsWith("/api/")) for (const extra of shared) add(route, extra);
  }
}

function findProxyFile(appDir: string): string | null {
  for (const base of [appDir, path.join(appDir, "src")]) {
    for (const name of ["proxy", "middleware"]) {
      for (const extension of [".ts", ".js", ".mjs"]) {
        const file = path.join(base, name + extension);
        if (isFile(file)) return file;
      }
    }
  }
  return null;
}

function findStartupFiles(appDir: string): Set<string> {
  const names = ["instrumentation", "sentry.server.config"];
  const bases = [appDir, path.join(appDir, "src")];
  const found = bases.flatMap((base) => names.flatMap((name) => SOURCE_EXTENSIONS.map((extension) => path.join(base, name + extension))));
  return new Set(found.filter(isFile));
}

function collectEntries(appDir: string): Entries {
  const files = new Set<string>();
  const roots = new Map<string, string[]>();
  const metadata = new Set<string>();
  const add: AddRoot = (route, file) => {
    roots.set(route, [...(roots.get(route) ?? []), file]);
  };
  for (const base of [appDir, path.join(appDir, "src")]) {
    const appRoot = path.join(base, "app");
    const pagesRoot = path.join(base, "pages");
    if (existsSync(appRoot)) collectAppRoutes(appRoot, files, metadata, add);
    if (existsSync(pagesRoot)) collectPagesRoutes(pagesRoot, files, add);
  }
  const proxyFile = findProxyFile(appDir);
  if (proxyFile !== null) files.add(proxyFile);
  return { roots, metadata, proxyFile, files, startup: findStartupFiles(appDir) };
}

type ParseState = {
  appDir: string;
  aliases: AliasMap;
  notParsed: ScanReport["notParsed"];
  signal: AbortSignal | undefined;
  modules: Map<string, Module>;
  seen: Set<string>;
};

async function readSource(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch {
    return null;
  }
}

/** Parses one file, records it, and returns the files it imports that are not seen yet. */
function parseOne(file: string, text: string | null, state: ParseState): string[] {
  if (text === null || GENERATED.test(firstComment(text))) return [];
  const parsed = parseSource(text, file);
  if (!parsed.ok) {
    state.notParsed.push({ file: portable(path.relative(state.appDir, file)), ...parsed.failure });
    return [];
  }
  const imports: string[] = [];
  const resolvedTo = new Map<string, string>();
  const next: string[] = [];
  for (const specifier of moduleSpecifiers(parsed.program)) {
    const resolved = resolveSpecifier(specifier, file, state.aliases);
    if (resolved === null || ignoredPath(state.appDir, resolved)) continue;
    imports.push(resolved);
    resolvedTo.set(specifier, resolved);
    if (!state.seen.has(resolved)) next.push(resolved);
  }
  state.modules.set(file, { program: parsed.program, imports, resolvedTo });
  return next;
}

/** One breadth-first level: files are read together, then handled in queue order. */
async function parseLevel(level: string[], state: ParseState): Promise<void> {
  if (state.signal?.aborted) return;
  const batch: string[] = [];
  for (const file of level) {
    if (state.seen.has(file) || ignoredPath(state.appDir, file)) continue;
    state.seen.add(file);
    batch.push(file);
  }
  const texts = await Promise.all(batch.map(readSource));
  const next: string[] = [];
  for (const [index, file] of batch.entries()) {
    if (state.signal?.aborted) return;
    next.push(...parseOne(file, texts[index] as string | null, state));
    // `seen` is only updated when a level starts, so repeats in `next` are dropped there.
  }
  if (next.length === 0) return;
  await yieldToLoop();
  await parseLevel(next, state);
}

async function parseAll(
  appDir: string,
  seeds: Set<string>,
  aliases: AliasMap,
  notParsed: ScanReport["notParsed"],
  signal: AbortSignal | undefined
): Promise<Map<string, Module>> {
  const state: ParseState = { appDir, aliases, notParsed, signal, modules: new Map(), seen: new Set() };
  await parseLevel([...seeds].sort(compareOrdinal), state);
  return state.modules;
}

function routesReaching(roots: Map<string, string[]>, modules: Map<string, Module>): Map<string, Set<string>> {
  const reached = new Map<string, Set<string>>();
  for (const [route, files] of roots) {
    const seen = new Set<string>();
    const stack = [...files];
    while (stack.length > 0) {
      const file = stack.pop() as string;
      if (seen.has(file)) continue;
      seen.add(file);
      for (const next of modules.get(file)?.imports ?? []) stack.push(next);
    }
    for (const file of seen) {
      const set = reached.get(file) ?? new Set<string>();
      set.add(route);
      reached.set(file, set);
    }
  }
  return reached;
}

function scopeHoistingOff(appDir: string): boolean {
  for (const name of CONFIG_NAMES) {
    try {
      // Parsed, never imported: a next.config can run anything.
      const parsed = parseSource(readFileSync(path.join(appDir, name), "utf8"), name);
      if (parsed.ok && setsBoolean(parsed.program, "turbopackScopeHoisting", false)) return true;
    } catch {
      /* no such config */
    }
  }
  return false;
}

export const SKIP_REASONS: Record<string, string> = {
  "axios-signal-in-proxy": "next.config sets experimental.turbopackScopeHoisting to false, the measured workaround for this pattern",
  "dompurify-shared-jsdom": "a file uses DOMPurify on jsdom, and the installed jsdom version could not be read; install the dependencies first",
};

/** The one rule about code that runs once: the others look for what each request adds. */
const STARTUP_RULE = "sentry-local-variables";
const SENTRY_NOTE =
  "a load test can miss this: past 50 exceptions per second Sentry stops capturing for a while. Compare the resident memory (RSS) of the running server over days, with the option on and off";
/** Sentry options for the browser and the edge runtime, where this option does nothing. */
const NOT_NODE_CONFIG = /^sentry\.(?:edge|client)\.config\./;

/** Files only the start of the server reaches: no route, proxy or file under app/ or pages/ imports them. */
function startupOnly(entries: Entries, modules: Map<string, Module>): Set<string> {
  const reachedFrom = (files: Set<string>) => new Set(routesReaching(new Map([["", [...files]]]), modules).keys());
  const perRequest = reachedFrom(entries.files);
  return new Set([...reachedFrom(entries.startup)].filter((file) => !perRequest.has(file)));
}

export async function scanApp(options: ScanOptions): Promise<ScanReport> {
  const started = performance.now();
  const { appDir } = options;
  const aliases = readAliases(appDir);
  const entries = collectEntries(appDir);
  const notParsed: ScanReport["notParsed"] = [];
  const modules = await parseAll(appDir, new Set([...entries.files, ...entries.startup]), aliases, notParsed, options.signal);
  const reached = routesReaching(entries.roots, modules);
  // A matcher is confirmed on a page or handler, not on an icon.
  const allRoutes = [...entries.roots.keys()].filter((route) => !entries.metadata.has(route));
  const proxyRoots = new Map(entries.proxyFile === null ? [] : [["proxy", [entries.proxyFile]]]);
  const behindProxy = new Set(routesReaching(proxyRoots, modules).keys());
  const skipped: ScanReport["skipped"] = [];
  const applied: ScanRule[] = [];
  for (const rule of ACTIVE_RULES) {
    if (rule.id === "axios-signal-in-proxy" && scopeHoistingOff(appDir)) {
      skipped.push({ rule: rule.id, reason: SKIP_REASONS[rule.id] as string });
    } else {
      applied.push(rule);
    }
  }
  const proxyMatcher: Matcher | null =
    entries.proxyFile === null ? null : readMatcher((modules.get(entries.proxyFile) as Module | undefined)?.program ?? ({ type: "File" } as Node));

  const proxyAxios = entries.proxyFile === null ? new Set<string>() : importedAxiosNames(entries.proxyFile, modules);

  const atStartup = startupOnly(entries, modules);
  const appliesTo = (rule: ScanRule, file: string): boolean =>
    rule.id === STARTUP_RULE ? !NOT_NODE_CONFIG.test(path.basename(file)) : !atStartup.has(file);
  const jsdomUnread = new Set<string>();
  const jsdomVersion = (file: string, through?: string): string | null => {
    const version = installedVersion("jsdom", file, through);
    if (version === null) jsdomUnread.add(file);
    return version;
  };

  const run = (rules: ScanRule[]): Finding[] => {
    const out: Finding[] = [];
    for (const [file, module] of [...modules].sort(([a], [b]) => a.localeCompare(b))) {
      const isProxy = file === entries.proxyFile;
      const context = {
        program: module.program,
        isProxy,
        jsdomVersion: (through?: string) => jsdomVersion(file, through),
        ...(isProxy && { importedAxios: proxyAxios }),
      };
      for (const rule of rules) {
        if (!appliesTo(rule, file)) continue;
        for (const hit of MATCHERS[rule.id]?.(context) ?? []) {
          const reach =
            rule.id === STARTUP_RULE
              ? { routes: [], command: confirmation(options.appPath, []).command, note: SENTRY_NOTE }
              : describe(file, isProxy);
          out.push({ rule: rule.id, file: portable(path.relative(appDir, file)), ...hit, ...reach });
        }
      }
    }
    return out;
  };

  const describe = (file: string, isProxy: boolean): Pick<Finding, "routes" | "command" | "note"> => {
    const routes = isProxy ? [] : rankRoutes(reached.get(file) ?? []);
    if (routes.length === 0 && proxyMatcher !== null && behindProxy.has(file)) {
      const route = coveredStaticRoute(proxyMatcher, allRoutes);
      const common = isProxy
        ? "every route this file's matcher covers goes through it"
        : `${path.basename(entries.proxyFile as string)} imports this file, and every route its matcher covers goes through it`;
      if (route === null) {
        const unread = proxyMatcher.kind === "unreadable" || hasUnevaluatedPattern(proxyMatcher);
        const why = unread
          ? "the matcher could not be read, so no route is named"
          : "no static route of the app is covered by its matcher";
        return { routes: [], command: confirmation(options.appPath, []).command, note: `${common}; ${why}` };
      }
      return { routes: [], command: confirmation(options.appPath, [route]).command, note: `${common}; ${route} is one of them` };
    }
    const { command, note } = confirmation(options.appPath, routes);
    return { routes, command, ...(note !== undefined && { note }) };
  };

  const changed = options.changed;
  const keep = (list: Finding[]): Finding[] =>
    changed === undefined ? list : list.filter((finding) => changed.has(path.resolve(appDir, finding.file)));
  const findings = keep(run(applied));
  if ([...jsdomUnread].some((file) => changed === undefined || changed.has(file))) {
    skipped.push({ rule: "dompurify-shared-jsdom", reason: SKIP_REASONS["dompurify-shared-jsdom"] as string });
  }
  // A rule skipped for one file still counts as applied when it found something in another.
  const ran = applied.filter(({ id }) => !skipped.some((skip) => skip.rule === id) || findings.some((finding) => finding.rule === id));
  const report: ScanReport = {
    schemaVersion: 1,
    appDir,
    rules: ran.map((rule) => rule.id),
    findings,
    notParsed: notParsed.toSorted((a, b) => a.file.localeCompare(b.file)),
    skipped,
    elapsedMs: 0,
  };
  if (options.candidates) report.candidates = keep(run(CANDIDATE_RULES));
  if (changed !== undefined) {
    const covered = [...modules.keys(), ...notParsed.map((entry) => path.resolve(appDir, entry.file))];
    report.coveredChanged = covered.some((file) => changed.has(file));
  }
  report.elapsedMs = Math.round(performance.now() - started);
  return report;
}
