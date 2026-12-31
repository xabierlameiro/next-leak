import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";

type Installed = { dir: string; version: string };

/** The package `name` as a file in `from` would load it: the nearest `node_modules` above. Only package.json is read. */
function installed(name: string, from: string): Installed | null {
  for (let dir = from; ; dir = path.dirname(dir)) {
    const candidate = path.join(dir, "node_modules", name);
    try {
      const { version } = JSON.parse(readFileSync(path.join(candidate, "package.json"), "utf8")) as { version?: unknown };
      // pnpm links the package; its own dependencies sit next to the real directory.
      if (typeof version === "string") return { dir: realpathSync(candidate), version };
    } catch {
      /* not here: look one directory up */
    }
    if (dir === path.dirname(dir)) return null;
  }
}

/** The version of `name` that `file` gets, or the one the package `through` gets; null when it is not installed. */
export function installedVersion(name: string, file: string, through?: string): string | null {
  const from = through === undefined ? path.dirname(file) : installed(through, path.dirname(file))?.dir;
  return from === undefined ? null : (installed(name, from)?.version ?? null);
}
