import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CodeLocation, HeapDiff, ScopeVariable } from "./heap-diff.js";
import { normalizeSourceMap, type NormalizedSourceMap } from "./module-registry.js";
import { sourceIndexAt } from "./vlq.js";

/** `script:line:column` → the source file a sourcemap gives for it. */
export type LocationSources = ReadonlyMap<string, string>;

export const locationKey = (location: CodeLocation): string =>
  `${location.script}:${location.line}:${location.column}`;

/** The key under which the file that declares a scope variable is stored. */
export const variableKey = (variable: ScopeVariable): string => `var:${variable.script}:${variable.name}`;

/**
 * A name short enough to be reused by every scope of a minified script. `d` in
 * a webpack chunk is a different variable in each module factory.
 */
const MIN_VARIABLE_NAME = 2;

/** webpack's dev server names each evaluated module after its source. */
const MODULE_NAMED_SCRIPT = /^webpack-internal:\/\//;

type ReadText = (file: string) => Promise<string>;

/**
 * Where the map of a script can be: next to it, and next to the same chunk in
 * the app's own `.next`. A standalone server runs a copy of `.next/server`
 * that carries only some of the maps.
 */
function scriptCandidates(script: string, appDir: string | null): string[] {
  const candidates = [script];
  const marker = `${path.sep}.next${path.sep}`;
  const at = script.lastIndexOf(marker);
  if (appDir !== null && at >= 0) {
    candidates.push(path.join(appDir, ".next", script.slice(at + marker.length)));
  }
  return candidates;
}

const mapCandidates = (script: string, appDir: string | null): string[] =>
  scriptCandidates(script, appDir).map((candidate) => `${candidate}.map`);

async function readFirst(candidates: readonly string[], read: ReadText): Promise<string | null> {
  for (const candidate of candidates) {
    try {
      return await read(candidate);
    } catch {
      // Not there: try the next place.
    }
  }
  return null;
}

/**
 * The file a scope variable belongs to: the source most of its occurrences map
 * to, on the generated lines where its scope's functions are. A scope a
 * bundler hoisted several modules into holds variables of all of them, and the
 * name is what tells them apart.
 */
function variableSource(variable: ScopeVariable, code: string, map: NormalizedSourceMap): string | null {
  if (variable.name.length < MIN_VARIABLE_NAME) {
    return null;
  }
  const escaped = variable.name.replace(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
  const occurrence = new RegExp(String.raw`(?<![\w$.])${escaped}(?![\w$])`, "g");
  const lines = code.split("\n");
  const votes = new Map<string, number>();
  for (const line of variable.lines) {
    for (const match of (lines[line] ?? "").matchAll(occurrence)) {
      const index = sourceIndexAt(map.lines, line, match.index);
      const source = index === undefined ? undefined : map.sources[index];
      if (source !== undefined) {
        votes.set(source, (votes.get(source) ?? 0) + 1);
      }
    }
  }
  let best: string | null = null;
  for (const [source, count] of votes) {
    if (best === null || count > (votes.get(best) ?? 0)) {
      best = source;
    }
  }
  return best;
}

async function loadMap(script: string, appDir: string | null, read: ReadText): Promise<NormalizedSourceMap | null> {
  for (const candidate of mapCandidates(script, appDir)) {
    try {
      const map = normalizeSourceMap(JSON.parse(await read(candidate)));
      if (map !== null) {
        return map;
      }
    } catch {
      // No map there, or not one this reads: try the next place.
    }
  }
  return null;
}

/** The source mapped at a position, or the first one after it on that line. */
function sourceAt(map: NormalizedSourceMap, line: number, column: number): string | null {
  const index = sourceIndexAt(map.lines, line, column) ?? map.lines[line]?.entries[0]?.sourceIndex;
  return index === undefined ? null : (map.sources[index] ?? null);
}

/**
 * A dev server's maps name sources by absolute `file://` URL. Inside the app
 * that becomes the `[project]/…` form the build's maps use; outside it (a
 * hoisted `node_modules`) the path is kept, and its package still reads.
 */
export function projectRelative(source: string, appDir: string | null): string {
  if (!source.startsWith("file://")) {
    return source;
  }
  let file: string;
  try {
    file = fileURLToPath(source);
  } catch {
    return source;
  }
  const relative = appDir === null ? "" : path.relative(appDir, file);
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
    return file;
  }
  const portable = relative.split(path.sep).join("/");
  return portable.startsWith("node_modules/") ? `/${portable}` : `[project]/${portable}`;
}

/**
 * Turns the functions found in retainer chains into source files.
 *
 * A script evaluated per module names its source itself, and one inside
 * `node_modules` names its package. Any other script needs its sourcemap, and
 * stays unresolved without one.
 */
export async function resolveCodeLocations(
  diff: HeapDiff,
  appDir: string | null,
  read: ReadText = (file) => readFile(file, "utf8")
): Promise<Map<string, string>> {
  const resolved = new Map<string, string>();
  const maps = new Map<string, Promise<NormalizedSourceMap | null>>();
  const mapOf = (script: string): Promise<NormalizedSourceMap | null> => {
    const loading = maps.get(script) ?? loadMap(script, appDir, read);
    maps.set(script, loading);
    return loading;
  };
  const variableFile = async (variable: ScopeVariable): Promise<string | null> => {
    if (variable.script.includes("/node_modules/")) {
      return null;
    }
    const map = await mapOf(variable.script);
    const code = map === null ? null : await readFirst(scriptCandidates(variable.script, appDir), read);
    const source = map === null || code === null ? null : variableSource(variable, code, map);
    return source === null ? null : projectRelative(source, appDir);
  };
  const locationFile = async (location: CodeLocation): Promise<string | null> => {
    // A script inside node_modules belongs to its package whatever its own
    // map calls its sources: next's compiled runtime maps to `dist/…` paths
    // that read like files of the app.
    if (MODULE_NAMED_SCRIPT.test(location.script) || location.script.includes("/node_modules/")) {
      return location.script;
    }
    const map = await mapOf(location.script);
    const source = map === null ? null : sourceAt(map, location.line, location.column);
    return source === null ? null : projectRelative(source, appDir);
  };
  const resolve = async (key: string, find: () => Promise<string | null>): Promise<void> => {
    const file = resolved.has(key) ? null : await find();
    if (file !== null) {
      resolved.set(key, file);
    }
  };
  for (const finding of [...diff.grownNodes, ...diff.newNodes]) {
    const variable = finding.scopeVariable;
    if (variable !== undefined) {
      await resolve(variableKey(variable), () => variableFile(variable));
    }
    for (const location of finding.codeLocations ?? []) {
      await resolve(locationKey(location), () => locationFile(location));
    }
  }
  return resolved;
}
