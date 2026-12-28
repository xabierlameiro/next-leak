import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

const NEVER_SOURCE = new Set(["node_modules", ".git", ".next"]);
const OUTPUT_DIRS = new Set(["dist", "build", "out"]);
const APP_DIRS = ["app", "pages", "src/app", "src/pages"];
const MAX_SEARCH_DEPTH = 4;

/** Byte-wise (UTF-16 code unit) order, the same as `sort()` without a compare function. */
export const compareOrdinal = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function isIgnoredDir(name: string): boolean {
  return NEVER_SOURCE.has(name) || OUTPUT_DIRS.has(name);
}

/**
 * Whether `parent/name` holds something an install or a build wrote.
 *
 * `dist`, `build` and `out` are outputs next to a package.json. Anywhere else
 * the name is the app's own: `app/api/build/route.ts` serves `/api/build`.
 */
export function isIgnoredIn(parent: string, name: string): boolean {
  if (NEVER_SOURCE.has(name)) return true;
  return OUTPUT_DIRS.has(name) && existsSync(path.join(parent, "package.json"));
}

function isDirectory(target: string): boolean {
  try {
    return statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function declaresNext(dir: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8")) as {
      dependencies?: Record<string, unknown>;
      devDependencies?: Record<string, unknown>;
    };
    return (
      (manifest.dependencies !== undefined && "next" in manifest.dependencies) ||
      (manifest.devDependencies !== undefined && "next" in manifest.devDependencies)
    );
  } catch {
    return false;
  }
}

/** Why a directory is not a Next.js app, or null when it is one. */
export function notAnAppReason(dir: string): string | null {
  if (!isDirectory(dir)) return `${dir} is not a directory`;
  if (!existsSync(path.join(dir, "package.json"))) return `no package.json in ${dir}`;
  if (!declaresNext(dir)) return `package.json in ${dir} does not declare "next" in dependencies or devDependencies`;
  if (!APP_DIRS.some((entry) => isDirectory(path.join(dir, entry)))) {
    return `none of app/, pages/, src/app/ or src/pages/ exists in ${dir}`;
  }
  return null;
}

export function isNextApp(dir: string): boolean {
  return notAnAppReason(dir) === null;
}

/** Apps below `dir`, to depth 4, in path order. Does not enter an app it finds. */
export function findApps(dir: string): string[] {
  const found: string[] = [];
  const visit = (current: string, depth: number): void => {
    if (depth > MAX_SEARCH_DEPTH) return;
    let entries: string[];
    try {
      entries = readdirSync(current, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !isIgnoredDir(entry.name))
        .map((entry) => entry.name)
        .sort(compareOrdinal);
    } catch {
      return;
    }
    for (const name of entries) {
      const child = path.join(current, name);
      if (isNextApp(child)) found.push(child);
      else visit(child, depth + 1);
    }
  };
  visit(dir, 1);
  return found;
}

export type Resolution =
  | { kind: "app"; appDir: string; discovered: boolean }
  | { kind: "error"; message: string };

/** The app a scan runs on: `dir` itself, the one below it, or the one `--app` names. */
export function resolveApp(dir: string, appFlag: string | null, cwd: string = process.cwd()): Resolution {
  const root = path.resolve(cwd, dir);
  if (appFlag !== null) {
    const candidates = [path.resolve(cwd, appFlag), path.resolve(root, appFlag)];
    const hit = candidates.find((candidate) => isNextApp(candidate));
    if (hit !== undefined) return { kind: "app", appDir: hit, discovered: false };
    const reason = notAnAppReason(candidates[0] as string) ?? "";
    return { kind: "error", message: `--app ${appFlag} is not a Next.js app: ${reason}` };
  }
  const reason = notAnAppReason(root);
  if (reason === null) return { kind: "app", appDir: root, discovered: false };
  const apps = findApps(root);
  if (apps.length === 1) return { kind: "app", appDir: apps[0] as string, discovered: true };
  if (apps.length > 1) {
    const listed = apps.map((app) => `  ${path.relative(root, app).split(path.sep).join("/") || "."}`).join("\n");
    return {
      kind: "error",
      message: `${apps.length} Next.js apps found below ${dir}; pick one with --app <path>:\n${listed}`,
    };
  }
  return {
    kind: "error",
    message: `${dir} is not a Next.js app and no app was found below it (searched to depth ${MAX_SEARCH_DEPTH}): ${reason}`,
  };
}
