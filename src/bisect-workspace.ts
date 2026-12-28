import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { stoppedForSecurityUpgrade } from "./security-stop.js";

/**
 * One version of the app, installed and built in a directory of its own.
 *
 * The user's app is never touched: it is copied, `next` is pinned in the copy,
 * and the copy is installed and built. Workspaces are kept under the bisect's
 * output directory, so a second bisect over an overlapping range reuses every
 * version already built.
 */

/** Directories never copied: what an install or a build makes again. */
const NOT_COPIED = new Set(["node_modules", ".next", ".next-leak", ".git"]);

/** Written last, so a workspace that has it was built to the end. */
const BUILT_MARKER = ".next-leak-bisect.json";

export type PackageManager = "pnpm" | "yarn" | "npm";

export type ExecResult = { code: number | null; output: string };
export type Exec = (command: string, args: readonly string[], cwd: string) => Promise<ExecResult>;

export type WorkspaceResult =
  | { ok: true; dir: string; reused: boolean }
  | { ok: false; dir: string; stage: "install" | "build"; reason: string };

/** The package manager the app's lockfile names; npm when there is none. */
export async function packageManagerOf(appDir: string): Promise<PackageManager> {
  if (await exists(path.join(appDir, "pnpm-lock.yaml"))) return "pnpm";
  if (await exists(path.join(appDir, "yarn.lock"))) return "yarn";
  return "npm";
}

/**
 * Pins `next` and the packages released with it (`@next/*`,
 * `eslint-config-next`) to one version. Anything else stays as the app has it.
 */
export function pinNext(packageJson: Record<string, unknown>, version: string): Record<string, unknown> {
  const released = (name: string): boolean =>
    name === "next" || name === "eslint-config-next" || name.startsWith("@next/");
  const pinIn = (deps: object): Record<string, unknown> =>
    Object.fromEntries(Object.entries(deps).map(([name, range]) => [name, released(name) ? version : range]));
  const pinned: Record<string, unknown> = { ...packageJson };
  // An override wins over the dependency, so one left as it is installs the
  // same Next.js for every version of the range.
  for (const field of ["dependencies", "devDependencies", "overrides", "resolutions"] as const) {
    const deps = packageJson[field];
    if (typeof deps !== "object" || deps === null) {
      continue;
    }
    pinned[field] = pinIn(deps);
  }
  const pnpm = packageJson["pnpm"] as { overrides?: unknown } | null | undefined;
  if (typeof pnpm?.overrides === "object" && pnpm.overrides !== null) {
    pinned["pnpm"] = { ...pnpm, overrides: pinIn(pnpm.overrides) };
  }
  return pinned;
}

/**
 * The install command for a workspace whose `next` was just changed.
 *
 * The lockfile cannot be frozen: it pins the old version. Install scripts are
 * skipped, as in every reproduction measured here; Next ships its compiler as
 * optional packages, not through a script.
 */
export function installCommand(manager: PackageManager): { command: string; args: string[] } {
  switch (manager) {
    case "pnpm":
      return { command: "pnpm", args: ["install", "--no-frozen-lockfile", "--ignore-scripts"] };
    case "yarn":
      return { command: "yarn", args: ["install", "--no-immutable", "--ignore-scripts"] };
    case "npm":
      return { command: "npm", args: ["install", "--ignore-scripts", "--no-audit", "--no-fund"] };
  }
}

export type WorkspaceOptions = {
  appDir: string;
  version: string;
  /** Parent of every version's workspace. */
  root: string;
  /**
   * Stop after the install: `next-leak build` runs the build itself, as the
   * thing it measures. Default true.
   */
  build?: boolean;
  exec?: Exec;
  onProgress?: (message: string) => void;
};

/** Copies, pins, installs and builds one version; reuses a workspace already built. */
export async function prepareWorkspace(options: WorkspaceOptions): Promise<WorkspaceResult> {
  const exec = options.exec ?? spawnExec;
  const progress = options.onProgress ?? (() => {});
  const dir = path.join(options.root, `next-${options.version}`);
  const build = options.build ?? true;
  if (await readyFor(dir, options.version, build)) {
    progress(`next ${options.version}: reusing the workspace prepared before`);
    return { ok: true, dir, reused: true };
  }

  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  await copyApp(await realpath(options.appDir), await realpath(dir), await realpath(options.root));
  const packagePath = path.join(dir, "package.json");
  const packageJson = JSON.parse(await readFile(packagePath, "utf8")) as Record<string, unknown>;
  await writeFile(packagePath, `${JSON.stringify(pinNext(packageJson, options.version), null, 2)}\n`);

  const manager = await packageManagerOf(dir);
  const install = installCommand(manager);
  progress(`next ${options.version}: installing with ${manager}`);
  const installed = await exec(install.command, install.args, dir);
  if (installed.code !== 0) {
    return { ok: false, dir, stage: "install", reason: lastLines(installed.output) };
  }
  const got = await installedNext(dir);
  if (got !== null && got !== options.version) {
    return {
      ok: false,
      dir,
      stage: "install",
      reason: `${manager} installed next ${got}: something in the app (an override, a pnpm-workspace.yaml) fixes its version`,
    };
  }

  if (!build) {
    await writeFile(
      path.join(dir, BUILT_MARKER),
      `${JSON.stringify({ version: options.version, built: false })}\n`
    );
    return { ok: true, dir, reused: false };
  }
  progress(`next ${options.version}: building`);
  const built = await exec(
    process.execPath,
    [path.join(dir, "node_modules", "next", "dist", "bin", "next"), "build"],
    dir
  );
  if (built.code !== 0) {
    return { ok: false, dir, stage: "build", reason: buildFailureReason(built.output) };
  }
  await writeFile(
    path.join(dir, BUILT_MARKER),
    `${JSON.stringify({ version: options.version, built: true })}\n`
  );
  return { ok: true, dir, reused: false };
}

/**
 * Copies the app into a workspace that may sit inside it, as the default
 * output directory does.
 *
 * `fs.cp` refuses to copy a directory into its own subdirectory before it asks
 * the filter anything, so a directory on the way to the workspace is walked
 * here and only its other entries are handed over. What a bisect wrote is left
 * out, this one's or another's: a version must not carry the ones built before
 * it, nor their heap snapshots.
 */
async function copyApp(source: string, target: string, root: string): Promise<void> {
  const written = new Set([root, path.join(path.dirname(root), "runs")]);
  const wanted = (file: string): boolean =>
    !NOT_COPIED.has(path.basename(file)) && !written.has(file) && !holdsBisect(file);
  for (const entry of await readdir(source)) {
    const from = path.join(source, entry);
    const to = path.join(target, entry);
    if (root.startsWith(from + path.sep) && !NOT_COPIED.has(entry)) {
      await mkdir(to, { recursive: true });
      await copyApp(from, to, root);
      continue;
    }
    if (wanted(from)) {
      await cp(from, to, { recursive: true, filter: wanted });
    }
  }
}

/** Whether a directory is a prepared workspace, or the output of a finished bisect. */
function holdsBisect(dir: string): boolean {
  return [BUILT_MARKER, "bisect.json"].some((file) => existsSync(path.join(dir, file)));
}

/** Whether `dir` holds `version`, installed, and built when a build is wanted. */
async function readyFor(dir: string, version: string, build: boolean): Promise<boolean> {
  try {
    const marker = JSON.parse(await readFile(path.join(dir, BUILT_MARKER), "utf8")) as {
      version?: unknown;
      built?: unknown;
    };
    return marker.version === version && (marker.built === true || !build);
  } catch {
    return false;
  }
}

/** The version of `next` in a workspace, or null when it cannot be read. */
async function installedNext(dir: string): Promise<string | null> {
  try {
    const manifest = JSON.parse(await readFile(path.join(dir, "node_modules", "next", "package.json"), "utf8")) as {
      version?: unknown;
    };
    return typeof manifest.version === "string" ? manifest.version : null;
  } catch {
    return null;
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}

/** The tail of a command's output: where installers and builds say what broke. */
/**
 * Next 16.4 stops a clean `next build` once to recommend a security upgrade
 * when it detects an AI agent, and lets the next run through while a receipt
 * in `.next/cache` survives. Every bisect workspace is a clean build, so it
 * meets that stop; the bisect reports it rather than retrying past it.
 */
export const SECURITY_STOP_REASON =
  "Next stopped the build to recommend a security upgrade (once per clean build when it " +
  "detects an AI agent); run the bisect again to let it through — the workspace keeps .next/cache";

/** Why a build failed, in one line where Next's own reason is known. */
export function buildFailureReason(output: string): string {
  return stoppedForSecurityUpgrade(output) ? SECURITY_STOP_REASON : lastLines(output);
}

export function lastLines(output: string, count = 12): string {
  return output.trimEnd().split("\n").slice(-count).join("\n");
}

/** Runs a command, output and errors interleaved, never throwing on a non-zero exit. */
export const spawnExec: Exec = (command, args, cwd) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const keep = (chunk: Buffer): void => {
      // The tail is what gets reported; a build log can run to megabytes.
      output = (output + chunk.toString()).slice(-64 * 1024);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    child.on("error", (cause) => resolve({ code: null, output: `${output}\n${cause.message}` }));
    child.on("close", (code) => resolve({ code, output }));
  });
