import { execFile } from "node:child_process";
import path from "node:path";

/** What a dev measurement needs from the app's next.config to request its routes. */
export type DevConfig = { basePath: string; trailingSlash: boolean };

const NO_CONFIG: DevConfig = { basePath: "", trailingSlash: false };

/** Marks the answer: a next.config can print anything of its own. */
const MARK = "next-leak-config:";
const TIMEOUT_MS = 30_000;

const SCRIPT = `
const [file, dir] = process.argv.slice(1);
const loaded = require(file);
(loaded.default ?? loaded)("phase-development-server", dir).then(({ basePath, trailingSlash }) => {
  process.stdout.write("\\n${MARK}" + JSON.stringify({ basePath, trailingSlash }) + "\\n", () => process.exit(0));
});
`;

function parseAnswer(stdout: string): DevConfig {
  const line = stdout.split("\n").findLast((text) => text.startsWith(MARK));
  if (line === undefined) return NO_CONFIG;
  const { basePath, trailingSlash } = JSON.parse(line.slice(MARK.length)) as { basePath?: unknown; trailingSlash?: unknown };
  return { basePath: typeof basePath === "string" ? basePath : "", trailingSlash: trailingSlash === true };
}

/**
 * The app's `basePath` and `trailingSlash`, resolved by its own copy of Next.
 *
 * There is no build to read them from, and a next.config can be a function, a
 * TypeScript file or a chain of plugins, so its text does not say. It runs in a
 * process of its own, as `next dev` is about to run it anyway. When it cannot
 * be loaded the routes are requested as they are named: `next dev` will fail on
 * the same config, with Next's own message.
 */
export function readDevConfig(appDir: string): Promise<DevConfig> {
  const loader = path.join(appDir, "node_modules", "next", "dist", "server", "config.js");
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["-e", SCRIPT, loader, appDir],
      { cwd: appDir, timeout: TIMEOUT_MS, env: { ...process.env, NODE_ENV: "development" } },
      (error, stdout) => resolve(error === null ? parseAnswer(stdout) : NO_CONFIG)
    );
  });
}
