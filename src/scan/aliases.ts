import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseJsonc } from "./jsonc.js";

export type AliasMap = {
  /** `compilerOptions.paths` patterns with their absolute target patterns. */
  paths: Array<{ pattern: string; targets: string[] }>;
  /** Absolute `baseUrl`, when one is set. */
  baseUrl: string | null;
};

type CompilerOptions = { baseUrl?: unknown; paths?: unknown };
type Config = { extends?: unknown; compilerOptions?: CompilerOptions };

function readConfig(file: string): Config | null {
  try {
    const value = parseJsonc(readFileSync(file, "utf8"));
    return typeof value === "object" && value !== null ? (value as Config) : null;
  } catch {
    return null;
  }
}

function resolveExtends(from: string, specifier: string): string | null {
  if (!specifier.startsWith(".")) return null; // a package: it lives in node_modules, which is never read
  const base = path.resolve(path.dirname(from), specifier);
  for (const candidate of [base, `${base}.json`]) {
    if (existsSync(candidate) && !candidate.endsWith(path.sep)) return candidate;
  }
  return null;
}

function firstConfigFile(appDir: string): string | undefined {
  return ["tsconfig.json", "jsconfig.json"].map((name) => path.join(appDir, name)).find((file) => existsSync(file));
}

function collectPaths(paths: Record<string, unknown>): AliasMap["paths"] {
  const out: AliasMap["paths"] = [];
  for (const [pattern, targets] of Object.entries(paths)) {
    if (Array.isArray(targets)) {
      out.push({ pattern, targets: targets.filter((target): target is string => typeof target === "string") });
    }
  }
  return out;
}

type Inherited = { baseUrl: string | null; paths: AliasMap["paths"] | null; pathsOwner: string | null };

const MAX_EXTENDS_DEPTH = 8;

/**
 * What one config and the ones it extends say, read as TypeScript does: its own
 * options win, then the last entry of an `extends` array over the ones before it.
 */
function inheritedOptions(file: string, above: readonly string[]): Inherited {
  const result: Inherited = { baseUrl: null, paths: null, pathsOwner: null };
  if (above.includes(file) || above.length >= MAX_EXTENDS_DEPTH) return result;
  const config = readConfig(file);
  if (config === null) return result;
  const options = config.compilerOptions ?? {};
  if (typeof options.baseUrl === "string") result.baseUrl = path.resolve(path.dirname(file), options.baseUrl);
  if (typeof options.paths === "object" && options.paths !== null) {
    result.paths = collectPaths(options.paths as Record<string, unknown>);
    result.pathsOwner = path.dirname(file);
  }
  for (const specifier of [config.extends].flat().reverse()) {
    if (result.baseUrl !== null && result.paths !== null) break;
    const parentFile = typeof specifier === "string" ? resolveExtends(file, specifier) : null;
    if (parentFile === null) continue;
    const parent = inheritedOptions(parentFile, [...above, file]);
    result.baseUrl ??= parent.baseUrl;
    if (result.paths === null) {
      result.paths = parent.paths;
      result.pathsOwner = parent.pathsOwner;
    }
  }
  return result;
}

/** Reads tsconfig.json or jsconfig.json (and relative `extends`) as text. Nothing is executed. */
export function readAliases(appDir: string): AliasMap {
  const start = firstConfigFile(appDir);
  if (start === undefined) return { paths: [], baseUrl: null };
  const { baseUrl, paths, pathsOwner } = inheritedOptions(start, []);
  // Targets are relative to baseUrl when there is one, else to the config that declared them.
  const root = baseUrl ?? pathsOwner ?? appDir;
  return {
    baseUrl,
    paths: (paths ?? []).map(({ pattern, targets }) => ({
      pattern,
      targets: targets.map((target) => path.resolve(root, target)),
    })),
  };
}

function wildcardTargets(specifier: string, pattern: string, targets: string[], star: number): string[] {
  const prefix = pattern.slice(0, star);
  const suffix = pattern.slice(star + 1);
  if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix)) return [];
  if (specifier.length < prefix.length + suffix.length) return [];
  const middle = specifier.slice(prefix.length, specifier.length - suffix.length);
  return targets.map((target) => path.resolve(target.split("*").join(middle)));
}

/** Candidate absolute paths (without extension resolution) a bare specifier could mean. */
export function aliasCandidates(specifier: string, aliases: AliasMap): string[] {
  const out: string[] = [];
  for (const { pattern, targets } of aliases.paths) {
    const star = pattern.indexOf("*");
    if (star === -1) {
      if (specifier === pattern) out.push(...targets);
    } else {
      out.push(...wildcardTargets(specifier, pattern, targets, star));
    }
  }
  if (aliases.baseUrl !== null) out.push(path.resolve(aliases.baseUrl, specifier));
  return out;
}
