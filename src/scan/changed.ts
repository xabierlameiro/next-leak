import { readFileSync } from "node:fs";
import path from "node:path";

/**
 * The files of a list (one path per line, as `git diff --name-only` prints
 * them) as absolute paths. A path is read twice, relative to the directory the
 * command runs in (the repository root) and relative to the app, so a
 * monorepo app is matched whichever way the list was made.
 */
export function readChanged(listPath: string, cwd: string, appDir: string): Set<string> {
  const lines = readFileSync(path.resolve(cwd, listPath), "utf8").split(/\r?\n/);
  const changed = new Set<string>();
  for (const line of lines) {
    const entry = line.trim().replaceAll("\\", "/");
    if (entry === "") continue;
    changed.add(path.resolve(cwd, entry));
    changed.add(path.resolve(appDir, entry));
  }
  return changed;
}
