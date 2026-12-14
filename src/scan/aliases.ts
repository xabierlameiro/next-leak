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

/** Reads tsconfig.json or jsconfig.json (and relative `extends`) as text. Nothing is executed. */
export function readAliases(appDir: string): AliasMap {
  const result: AliasMap = { paths: [], baseUrl: null };
  const start = ["tsconfig.json", "jsconfig.json"].map((name) => path.join(appDir, name)).find((file) => existsSync(file));
  if (start === undefined) return result;
  const seen = new Set<string>();
  let current: string | null = start;
  let pathsOwner: string | null = null;
  while (current !== null && !seen.has(current) && seen.size < 8) {
    seen.add(current);
    const config = readConfig(current);
    if (config === null) break;
    const options = config.compilerOptions ?? {};
    if (result.baseUrl === null && typeof options.baseUrl === "string") {
      result.baseUrl = path.resolve(path.dirname(current), options.baseUrl);
    }
    if (result.paths.length === 0 && typeof options.paths === "object" && options.paths !== null) {
      pathsOwner = path.dirname(current);
      for (const [pattern, targets] of Object.entries(options.paths as Record<string, unknown>)) {
        if (Array.isArray(targets)) {
          result.paths.push({ pattern, targets: targets.filter((target): target is string => typeof target === "string") });
        }
      }
    }
    current = typeof config.extends === "string" ? resolveExtends(current, config.extends) : null;
  }
  // Targets are relative to baseUrl when there is one, else to the config that declared them.
  const root = result.baseUrl ?? pathsOwner ?? appDir;
  result.paths = result.paths.map(({ pattern, targets }) => ({
    pattern,
    targets: targets.map((target) => path.resolve(root, target)),
  }));
  return result;
}

/** Candidate absolute paths (without extension resolution) a bare specifier could mean. */
export function aliasCandidates(specifier: string, aliases: AliasMap): string[] {
  const out: string[] = [];
  for (const { pattern, targets } of aliases.paths) {
    const star = pattern.indexOf("*");
    if (star === -1) {
      if (specifier === pattern) out.push(...targets);
      continue;
    }
    const prefix = pattern.slice(0, star);
    const suffix = pattern.slice(star + 1);
    if (specifier.startsWith(prefix) && specifier.endsWith(suffix) && specifier.length >= prefix.length + suffix.length) {
      const middle = specifier.slice(prefix.length, specifier.length - suffix.length);
      out.push(...targets.map((target) => path.resolve(target.replace("*", middle))));
    }
  }
  if (aliases.baseUrl !== null) out.push(path.resolve(aliases.baseUrl, specifier));
  return out;
}
