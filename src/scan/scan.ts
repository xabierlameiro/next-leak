import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { aliasCandidates, readAliases, type AliasMap } from "./aliases.js";
import { moduleSpecifiers, parseSource, SOURCE_EXTENSIONS, type Node } from "./ast.js";
import { MATCHERS } from "./matchers.js";
import { isIgnoredDir } from "./project.js";
import {
  appRoute,
  confirmation,
  coveredStaticRoute,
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
};

export type ScanOptions = {
  appDir: string;
  /** How the confirming commands name the app: relative to where the user runs next-leak. */
  appPath: string;
  candidates: boolean;
  signal?: AbortSignal;
};

const GENERATED = /@generated|auto-generated|this file is generated/i;
const SOURCE = new RegExp(`(${SOURCE_EXTENSIONS.map((extension) => extension.replace(".", "\\.")).join("|")})$`);
const CONFIG_NAMES = ["next.config.js", "next.config.mjs", "next.config.ts", "next.config.cjs"];

/** The text of the first comment of a file, or "" when it does not start with one. */
export function firstComment(text: string): string {
  const source = text.replace(/^﻿/, "").replace(/^#!.*\n/, "");
  const block = /^\s*\/\*([\s\S]*?)\*\//.exec(source);
  if (block !== null) return block[1] ?? "";
  const lines = /^(?:\s*\/\/[^\n]*\n?)+/.exec(source);
  return lines?.[0] ?? "";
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
      if (!isIgnoredDir(entry.name)) listSources(full, into);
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

/** The file a module path means: the path itself, with an extension, or its index. */
function resolveFile(base: string): string | null {
  if (SOURCE.test(base) && isFile(base)) return base;
  for (const extension of SOURCE_EXTENSIONS) if (isFile(base + extension)) return base + extension;
  // `./x.js` written for a file that is x.ts
  const bare = base.replace(/\.[cm]?jsx?$/, "");
  if (bare !== base) for (const extension of SOURCE_EXTENSIONS) if (isFile(bare + extension)) return bare + extension;
  for (const extension of SOURCE_EXTENSIONS) {
    const index = path.join(base, `index${extension}`);
    if (isFile(index)) return index;
  }
  return null;
}

function resolveSpecifier(specifier: string, from: string, aliases: AliasMap): string | null {
  if (specifier.startsWith(".")) return resolveFile(path.resolve(path.dirname(from), specifier));
  for (const candidate of aliasCandidates(specifier, aliases)) {
    const hit = resolveFile(candidate);
    if (hit !== null) return hit;
  }
  return null;
}

function ignoredPath(appDir: string, file: string): boolean {
  return path
    .relative(appDir, file)
    .split(path.sep)
    .some((segment) => segment !== ".." && isIgnoredDir(segment));
}

type Module = { program: Node; imports: string[] };

type Entries = {
  /** route -> files that serve it directly: the page or handler, its layouts, _app and _document. */
  roots: Map<string, string[]>;
  proxyFile: string | null;
  files: Set<string>;
};

function collectEntries(appDir: string): Entries {
  const files = new Set<string>();
  const roots = new Map<string, string[]>();
  const add = (route: string, file: string): void => {
    roots.set(route, [...(roots.get(route) ?? []), file]);
  };
  for (const base of [appDir, path.join(appDir, "src")]) {
    const appRoot = path.join(base, "app");
    const pagesRoot = path.join(base, "pages");
    if (existsSync(appRoot)) {
      const found = new Set<string>();
      listSources(appRoot, found);
      for (const file of found) {
        files.add(file);
        const route = appRoute(appRoot, file);
        if (route === null) continue;
        add(route, file);
        // Layouts and templates of every directory from the root down wrap the page.
        const relative = path.relative(appRoot, path.dirname(file)).split(path.sep).filter(Boolean);
        for (let depth = 0; depth <= relative.length; depth += 1) {
          const dir = path.join(appRoot, ...relative.slice(0, depth));
          for (const name of ["layout", "template"]) {
            for (const extension of [".tsx", ".jsx", ".ts", ".js"]) {
              if (found.has(path.join(dir, name + extension))) add(route, path.join(dir, name + extension));
            }
          }
        }
      }
    }
    if (existsSync(pagesRoot)) {
      const found = new Set<string>();
      listSources(pagesRoot, found);
      const shared = [...found].filter((file) => /^_(app|document)\.[cm]?[jt]sx?$/.test(path.relative(pagesRoot, file)));
      for (const file of found) {
        files.add(file);
        const route = pagesRoute(pagesRoot, file);
        if (route === null) continue;
        add(route, file);
        if (!route.startsWith("/api")) for (const extra of shared) add(route, extra);
      }
    }
  }
  let proxyFile: string | null = null;
  for (const base of [appDir, path.join(appDir, "src")]) {
    for (const name of ["proxy", "middleware"]) {
      for (const extension of [".ts", ".js", ".mjs"]) {
        const file = path.join(base, name + extension);
        if (proxyFile === null && isFile(file)) proxyFile = file;
      }
    }
  }
  if (proxyFile !== null) files.add(proxyFile);
  return { roots, proxyFile, files };
}

async function parseAll(
  appDir: string,
  seeds: Set<string>,
  aliases: AliasMap,
  notParsed: ScanReport["notParsed"],
  signal: AbortSignal | undefined
): Promise<Map<string, Module>> {
  const modules = new Map<string, Module>();
  const seen = new Set<string>();
  const queue = [...seeds].sort();
  while (queue.length > 0) {
    if (signal?.aborted) break;
    const file = queue.shift() as string;
    if (seen.has(file) || ignoredPath(appDir, file)) continue;
    seen.add(file);
    let text: string;
    try {
      text = await readFile(file, "utf8");
    } catch {
      continue;
    }
    if (GENERATED.test(firstComment(text))) continue;
    const parsed = parseSource(text, file);
    if (!parsed.ok) {
      notParsed.push({ file: portable(path.relative(appDir, file)), ...parsed.failure });
      continue;
    }
    const imports: string[] = [];
    for (const specifier of moduleSpecifiers(parsed.program)) {
      const resolved = resolveSpecifier(specifier, file, aliases);
      if (resolved !== null && !ignoredPath(appDir, resolved)) {
        imports.push(resolved);
        if (!seen.has(resolved)) queue.push(resolved);
      }
    }
    modules.set(file, { program: parsed.program, imports });
    await yieldToLoop();
  }
  return modules;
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
      // Read as text, never imported: a next.config can run anything.
      if (/turbopackScopeHoisting\s*:\s*false\b/.test(readFileSync(path.join(appDir, name), "utf8"))) return true;
    } catch {
      /* no such config */
    }
  }
  return false;
}

export const SKIP_REASONS: Record<string, string> = {
  "axios-signal-in-proxy": "next.config sets experimental.turbopackScopeHoisting to false, the measured workaround for this pattern",
};

export async function scanApp(options: ScanOptions): Promise<ScanReport> {
  const started = performance.now();
  const { appDir } = options;
  const aliases = readAliases(appDir);
  const entries = collectEntries(appDir);
  const notParsed: ScanReport["notParsed"] = [];
  const modules = await parseAll(appDir, entries.files, aliases, notParsed, options.signal);
  const reached = routesReaching(entries.roots, modules);
  const allRoutes = [...entries.roots.keys()];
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

  const run = (rules: ScanRule[]): Finding[] => {
    const out: Finding[] = [];
    for (const [file, module] of [...modules].sort(([a], [b]) => a.localeCompare(b))) {
      const isProxy = file === entries.proxyFile;
      for (const rule of rules) {
        for (const hit of MATCHERS[rule.id]?.({ program: module.program, isProxy }) ?? []) {
          out.push({ rule: rule.id, file: portable(path.relative(appDir, file)), ...hit, ...describe(file, isProxy) });
        }
      }
    }
    return out;
  };

  const describe = (file: string, isProxy: boolean): Pick<Finding, "routes" | "command" | "note"> => {
    if (isProxy && proxyMatcher !== null) {
      const route = coveredStaticRoute(proxyMatcher, allRoutes);
      const common = "every route this file's matcher covers goes through it";
      if (proxyMatcher.kind === "unreadable") {
        return { routes: [], command: confirmation(options.appPath, []).command, note: `${common}; the matcher could not be read, so no route is named` };
      }
      if (route === null) {
        return { routes: [], command: confirmation(options.appPath, []).command, note: `${common}; no static route of the app is covered by its matcher` };
      }
      return { routes: [], command: confirmation(options.appPath, [route]).command, note: `${common}; ${route} is one of them` };
    }
    const routes = rankRoutes(reached.get(file) ?? []);
    const { command, note } = confirmation(options.appPath, routes);
    return { routes, command, ...(note !== undefined && { note }) };
  };

  const findings = run(applied);
  const report: ScanReport = {
    schemaVersion: 1,
    appDir,
    rules: applied.map((rule) => rule.id),
    findings,
    notParsed: notParsed.sort((a, b) => a.file.localeCompare(b.file)),
    skipped,
    elapsedMs: 0,
  };
  if (options.candidates) report.candidates = run(CANDIDATE_RULES);
  report.elapsedMs = Math.round(performance.now() - started);
  return report;
}
