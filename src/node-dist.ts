import { createHash } from "node:crypto";
import { mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import semver from "semver";
import { spawnExec, type Exec } from "./bisect-workspace.js";
import type { VersionRange } from "./next-versions.js";

/**
 * Node.js releases from nodejs.org, for a bisect that holds the app's build
 * fixed and changes the Node it runs on.
 *
 * vercel/next.js#97938 measured differently on Node 22 and Node 24 with the
 * same build: the question "which Node release changed it" is the same search
 * as "which Next release", over a different list.
 */

const DIST = "https://nodejs.org/dist";

/** One entry of nodejs.org/dist/index.json: what a bisect reads of it. */
export type NodeRelease = { version: string; files: string[] };

/** The archive nodejs.org publishes for a platform, or null where none fits. */
export function nodeArchiveFor(
  platform: NodeJS.Platform,
  arch: string
): { indexFile: string; archive: (version: string) => string } | null {
  const cpu = arch === "x64" || arch === "arm64" ? arch : null;
  if (cpu === null) {
    return null;
  }
  if (platform === "linux") {
    return { indexFile: `linux-${cpu}`, archive: (version) => `node-v${version}-linux-${cpu}.tar.xz` };
  }
  if (platform === "darwin") {
    return { indexFile: `osx-${cpu}-tar`, archive: (version) => `node-v${version}-darwin-${cpu}.tar.xz` };
  }
  return null;
}

/**
 * The releases strictly after the good end and up to the bad end that ship an
 * archive for this platform, in semver order. Prereleases (alphas, release
 * candidates, nightlies) are left out: the question is which release a user
 * could have upgraded to.
 */
export function nodeVersionsBetween(
  releases: readonly NodeRelease[],
  range: VersionRange,
  indexFile: string
): string[] {
  return releases
    .filter((release) => release.files.includes(indexFile))
    .map((release) => release.version.replace(/^v/, ""))
    .filter((version) => semver.valid(version) !== null && semver.prerelease(version) === null)
    .filter((version) => semver.gt(version, range.good) && semver.lte(version, range.bad))
    .sort(semver.compare);
}

/** Whether nodejs.org lists `version` with an archive for this platform. */
export function hasNodeRelease(releases: readonly NodeRelease[], version: string, indexFile: string): boolean {
  return releases.some((release) => release.version === `v${version}` && release.files.includes(indexFile));
}

export type DistFetch = (url: string) => Promise<Response>;

/** nodejs.org's release list. */
export async function fetchNodeReleases(fetchImpl: DistFetch = fetch): Promise<NodeRelease[]> {
  const response = await fetchImpl(`${DIST}/index.json`);
  if (!response.ok) {
    throw new Error(`nodejs.org answered ${response.status} for its release list`);
  }
  const body = (await response.json()) as unknown;
  if (!Array.isArray(body)) {
    throw new TypeError("nodejs.org's release list is not a list");
  }
  return body as NodeRelease[];
}

/** Where downloaded Node releases are kept between bisects. */
export function nodeCacheDir(env: NodeJS.ProcessEnv = process.env): string {
  const base = env["XDG_CACHE_HOME"] ?? path.join(os.homedir(), ".cache");
  return path.join(base, "next-leak", "node");
}

/** The SHA-256 SHASUMS256.txt gives for `file`, or null. */
export function checksumOf(shasums: string, file: string): string | null {
  for (const line of shasums.split("\n")) {
    const [sum, name] = line.trim().split(/\s+/);
    if (name === file && sum !== undefined && /^[0-9a-f]{64}$/.test(sum)) {
      return sum;
    }
  }
  return null;
}

export type InstallNodeOptions = {
  version: string;
  archive: string;
  cacheDir: string;
  fetchImpl?: DistFetch;
  exec?: Exec;
};

/**
 * Downloads, verifies and unpacks one release; reuses one unpacked before.
 * Returns the path of its `node` binary.
 *
 * The archive is checked against the release's SHASUMS256.txt before it is
 * unpacked: the binary it holds runs the app.
 */
export async function installNode(options: InstallNodeOptions): Promise<string> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const exec = options.exec ?? spawnExec;
  const dir = path.join(options.cacheDir, `v${options.version}`);
  const binary = path.join(dir, "bin", "node");
  if (await exists(binary)) {
    return binary;
  }

  const base = `${DIST}/v${options.version}`;
  const [archiveResponse, sumsResponse] = await Promise.all([
    fetchImpl(`${base}/${options.archive}`),
    fetchImpl(`${base}/SHASUMS256.txt`),
  ]);
  if (!archiveResponse.ok || !sumsResponse.ok) {
    throw new Error(
      `nodejs.org answered ${archiveResponse.ok ? sumsResponse.status : archiveResponse.status} for Node ${options.version}`
    );
  }
  const bytes = Buffer.from(await archiveResponse.arrayBuffer());
  const expected = checksumOf(await sumsResponse.text(), options.archive);
  const actual = createHash("sha256").update(bytes).digest("hex");
  if (expected === null || expected !== actual) {
    throw new Error(`Node ${options.version}: ${options.archive} does not match its SHASUMS256.txt entry`);
  }

  // Unpacked beside the final directory and renamed into place, so an
  // interrupted install never leaves a directory that looks complete.
  const staging = `${dir}.partial`;
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true });
  const archivePath = path.join(staging, options.archive);
  await writeFile(archivePath, bytes);
  const unpacked = await exec("tar", ["-xJf", archivePath, "-C", staging, "--strip-components=1"], staging);
  if (unpacked.code !== 0) {
    throw new Error(`Node ${options.version}: could not unpack ${options.archive}: ${unpacked.output.trim()}`);
  }
  await rm(archivePath, { force: true });
  await rm(dir, { recursive: true, force: true });
  await rename(staging, dir);
  return binary;
}

async function exists(file: string): Promise<boolean> {
  try {
    await stat(file);
    return true;
  } catch {
    return false;
  }
}
