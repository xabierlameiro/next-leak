import { stat } from "node:fs/promises";
import path from "node:path";
import { attributeDiff, type AttributedDiff } from "./attribution.js";
import { diffSnapshotFiles, SnapshotError, type HeapDiff } from "./heap-diff.js";
import { resolveCodeLocations } from "./code-locations.js";
import { extractModuleRegistry } from "./module-registry.js";
import { findingLines } from "./report.js";
import { matchSignatures, readNextVersion, type MatchedSignature } from "./signatures.js";
import { terminalSafe } from "./terminal-text.js";

/**
 * `next-leak analyze`: the diff, owners and known causes of a run, from two
 * snapshots someone already took — in production, in a container that was
 * OOM-killed, anywhere a reproduction is not possible. No process is started
 * and nothing is requested: the files are read and compared.
 */

export type AnalyzeOptions = {
  baseline: string;
  after: string;
  /**
   * The build the snapshots came from: its `.next/server` sourcemaps name the
   * owners, its `next` package dates the known causes. A standalone output
   * copied into an image works as well as the project directory.
   */
  appDir: string | null;
  onProgress?: (message: string) => void;
};

export type AnalyzeResult = {
  baseline: string;
  after: string;
  baselineBytes: number;
  afterBytes: number;
  appDir: string | null;
  nextVersion: string | null;
  registrySize: number;
  /** Functions in retainer chains that a sourcemap turned into a source file. */
  locatedSources: number;
  diff: HeapDiff;
  attribution: AttributedDiff | null;
  signatures: MatchedSignature[];
};

export type AnalyzeDeps = {
  diff: typeof diffSnapshotFiles;
  registry: typeof extractModuleRegistry;
  locations?: typeof resolveCodeLocations;
  nextVersion: typeof readNextVersion;
  size: (file: string) => Promise<number>;
};

const defaultDeps: AnalyzeDeps = {
  diff: diffSnapshotFiles,
  registry: extractModuleRegistry,
  nextVersion: readNextVersion,
  size: async (file) => (await stat(file)).size,
};

export async function runAnalyze(options: AnalyzeOptions, deps: AnalyzeDeps = defaultDeps): Promise<AnalyzeResult> {
  const progress = options.onProgress ?? (() => {});
  const baseline = path.resolve(options.baseline);
  const after = path.resolve(options.after);
  const appDir = options.appDir === null ? null : path.resolve(options.appDir);
  const sizeOf = async (file: string): Promise<number> => {
    try {
      return await deps.size(file);
    } catch {
      throw new SnapshotError(`cannot read the snapshot ${file}`);
    }
  };
  const [baselineBytes, afterBytes] = await Promise.all([sizeOf(baseline), sizeOf(after)]);
  progress(`diffing ${path.basename(baseline)} against ${path.basename(after)}`);
  const diff = await deps.diff(baseline, after);
  const registry = appDir === null ? new Map<number, string>() : await deps.registry(path.join(appDir, ".next", "server"));
  const nextVersion = appDir === null ? null : await deps.nextVersion(appDir);
  if (appDir !== null) {
    progress(`module registry: ${registry.size} modules · Next.js ${nextVersion ?? "version not found"}`);
  }
  const sources = await (deps.locations ?? resolveCodeLocations)(diff, appDir);
  return {
    baseline,
    after,
    baselineBytes,
    afterBytes,
    appDir,
    nextVersion,
    registrySize: registry.size,
    locatedSources: sources.size,
    diff,
    // Without the build, a script path is all there is to go on, and that named every finding
    // `next (framework)`, the app's own route handler included. No owner is better than a wrong one.
    attribution:
      appDir === null || (registry.size === 0 && sources.size === 0) ? null : attributeDiff(diff, registry, sources),
    signatures: matchSignatures(diff, nextVersion),
  };
}

const mb = (bytes: number): string => `${(bytes / (1024 * 1024)).toFixed(1)} MB`;

/** Why owners or known causes are missing, so silence is not read as "none". */
function contextLines(result: AnalyzeResult): string[] {
  if (result.appDir === null) {
    return [
      "  no --app: owners and known causes need the build the snapshots came from",
      "  (its .next/server sourcemaps and its next version)",
    ];
  }
  const lines = [`  app: ${result.appDir} · Next.js ${result.nextVersion ?? "version not found"}`];
  if (result.registrySize === 0 && result.locatedSources === 0) {
    lines.push(
      "  no sourcemaps this can read in .next/server, so findings show where the bytes hang, not",
      "  whose code holds them (a webpack build writes them with experimental.serverSourceMaps)"
    );
  } else if (result.registrySize === 0) {
    lines.push(`  owners from sourcemaps: ${result.locatedSources} of the functions in retainer chains resolved`);
  } else {
    lines.push(`  module registry: ${result.registrySize} modules`);
  }
  if (result.nextVersion === null) {
    lines.push("  next's package.json not found: known causes are matched by version, so none are checked");
  }
  return lines;
}

function typeDeltaLines(diff: HeapDiff): string[] {
  const top = diff.typeDeltas.filter((delta) => delta.deltaBytes > 0).slice(0, 5);
  if (top.length === 0) return [];
  return ["  grew by type: " + top.map((delta) => `${delta.type} +${mb(delta.deltaBytes)}`).join(", ")];
}

export function formatAnalyze(result: AnalyzeResult): string {
  const lines = [
    "next-leak analyze",
    "",
    `  baseline: ${result.baseline} (${mb(result.baselineBytes)})`,
    `  after:    ${result.after} (${mb(result.afterBytes)})`,
    ...contextLines(result),
    "",
  ];
  const findings = result.diff.grownNodes.length + result.diff.newNodes.length;
  if (findings === 0) {
    lines.push("  nothing grew between the two snapshots past the diff's thresholds");
  } else {
    lines.push(...typeDeltaLines(result.diff), ...findingLines(result));
  }
  lines.push(
    "",
    "  Two snapshots show what grew between them, not that it keeps growing: take the",
    "  second after enough traffic that a leak would dominate, and compare a third if unsure."
  );
  // Names in the diff come from the measured process and its build.
  return terminalSafe(lines.join("\n"));
}
