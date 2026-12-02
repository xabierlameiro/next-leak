import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { CodeLocation, HeapDiff } from "./heap-diff.js";
import { normalizeSourceMap, type NormalizedSourceMap } from "./module-registry.js";
import { sourceIndexAt } from "./vlq.js";

/** `script:line:column` → the source file a sourcemap gives for it. */
export type LocationSources = ReadonlyMap<string, string>;

export const locationKey = (location: CodeLocation): string =>
  `${location.script}:${location.line}:${location.column}`;

/** webpack's dev server names each evaluated module after its source. */
const MODULE_NAMED_SCRIPT = /^webpack-internal:\/\//;

type ReadText = (file: string) => Promise<string>;

/**
 * Where the map of a script can be: next to it, and next to the same chunk in
 * the app's own `.next`. A standalone server runs a copy of `.next/server`
 * that carries only some of the maps.
 */
function mapCandidates(script: string, appDir: string | null): string[] {
  const candidates = [`${script}.map`];
  const marker = `${path.sep}.next${path.sep}`;
  const at = script.lastIndexOf(marker);
  if (appDir !== null && at >= 0) {
    candidates.push(`${path.join(appDir, ".next", script.slice(at + marker.length))}.map`);
  }
  return candidates;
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
  for (const finding of [...diff.grownNodes, ...diff.newNodes]) {
    for (const location of finding.codeLocations ?? []) {
      const key = locationKey(location);
      if (resolved.has(key)) {
        continue;
      }
      // A script inside node_modules belongs to its package whatever its own
      // map calls its sources: next's compiled runtime maps to `dist/…` paths
      // that read like files of the app.
      if (MODULE_NAMED_SCRIPT.test(location.script) || location.script.includes("/node_modules/")) {
        resolved.set(key, location.script);
        continue;
      }
      const loading = maps.get(location.script) ?? loadMap(location.script, appDir, read);
      maps.set(location.script, loading);
      const map = await loading;
      const source = map === null ? null : sourceAt(map, location.line, location.column);
      if (source !== null) {
        resolved.set(key, projectRelative(source, appDir));
      }
    }
  }
  return resolved;
}
