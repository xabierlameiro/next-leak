import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { HeapSample } from "./control-server.js";
import {
  defaultDeps as compileDeps,
  launchDev,
  plan,
  requestRoute,
  versionSuffix,
  type DevCompileDeps,
} from "./dev-compile.js";
import { DEFAULT_MAX_OLD_SPACE_MB } from "./launcher.js";
import { discoverRoutes } from "./manifests.js";
import { terminalSafe } from "./terminal-text.js";

/**
 * `next-leak dev --edits <n>`: what `next dev` keeps after each source edit.
 *
 * The per-route ritual never edits a file, so it cannot see memory a dev
 * server keeps per recompilation — vercel/next.js#100367, where every server
 * reload that goes through `deleteCache` leaves the previous compilation
 * alive. Here one server stays up, a comment is appended to one route's source
 * file per round, every route is requested, and a reading is taken after a
 * forced collection. The files are restored when the run ends.
 */

const MB = 1024 * 1024;

/** Time for the file watcher to see an edit before the routes are requested. */
const EDIT_SETTLE_MS = 1500;

/** Only files a line comment is valid in: an `.mdx` page is left alone. */
const EDITABLE = new Set([".js", ".jsx", ".ts", ".tsx"]);

export const DEFAULT_EDITS = 30;

export type EditStep = {
  /** The file edited in this round, relative to the app. */
  file: string;
  /** Routes that did not answer below 400 after the edit. */
  failed: string[];
  /** After a forced collection, with every route requested again. */
  sample: HeapSample;
};

export type DevEditsResult = {
  appDir: string;
  nextVersion: string | null;
  workDir: string;
  devArgs: string[];
  routes: string[];
  files: string[];
  /** Every route compiled and requested, no edit made yet. */
  baseline: HeapSample;
  steps: EditStep[];
  skipped: Array<{ route: string; reason: string }>;
  stopped: string | null;
};

export type DevEditsOptions = {
  appDir: string;
  bootstrapPath: string;
  edits: number;
  routeFilter?: string[];
  maxOldSpaceMb?: number;
  readyTimeoutMs?: number;
  outputDir?: string;
  nodePath?: string;
  devArgs?: string[];
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
};

export type DevEditsDeps = DevCompileDeps & { wait: (ms: number) => Promise<void> };

const defaultDeps: DevEditsDeps = {
  ...compileDeps,
  wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * The source file of each App Router route, absolute. The scan keys files
 * relative to the folder that holds `app/`, which is the app or its `src/`.
 */
export async function sourceFiles(
  appDir: string,
  appPaths: Record<string, string>,
  routes: readonly string[]
): Promise<string[]> {
  const files: string[] = [];
  for (const [key, relative] of Object.entries(appPaths)) {
    const route = discoverRoutes({ [key]: relative })[0];
    if (route === undefined || !routes.includes(route.path) || !EDITABLE.has(path.extname(relative))) {
      continue;
    }
    for (const base of [appDir, path.join(appDir, "src")]) {
      const file = path.join(base, relative);
      if (await exists(file)) {
        files.push(file);
        break;
      }
    }
  }
  return files.sort((a, b) => a.localeCompare(b));
}

export async function runDevEdits(options: DevEditsOptions, deps: DevEditsDeps = defaultDeps): Promise<DevEditsResult> {
  const progress = options.onProgress ?? (() => {});
  const { target, routes, skipped, headers } = await plan(options, deps, progress);
  const files = await sourceFiles(
    target.appDir,
    target.appPaths,
    routes.map(({ route }) => route.path)
  );
  if (files.length === 0) {
    throw new Error(
      `no App Router source file to edit among the measured routes — --edits appends a comment to a page.tsx or route.ts`
    );
  }
  const workDir = path.join(
    options.outputDir ?? path.join(target.appDir, ".next-leak"),
    `edits-${new Date().toISOString().replace(/[:.]/g, "-")}`
  );
  await mkdir(workDir, { recursive: true });
  const nextVersion = await deps.nextVersion(target.appDir);
  progress(
    `${options.edits} edits over ${files.length} files, ${routes.length} routes requested after each` +
      versionSuffix(nextVersion)
  );

  const originals = new Map<string, string>();
  for (const file of files) {
    originals.set(file, await readFile(file, "utf8"));
  }
  const app = await launchDev(target, options, deps, workDir);
  const control = { port: app.controlPort, token: app.controlToken };
  const requestAll = async (): Promise<string[]> => {
    const failed: string[] = [];
    for (const { route, requestPath, request } of routes) {
      const status = await requestRoute(deps, `http://127.0.0.1:${app.appPort}${requestPath}`, headers, request);
      if (status >= 400) failed.push(route.path);
    }
    return failed;
  };
  const result: DevEditsResult = {
    appDir: target.appDir,
    nextVersion,
    workDir,
    devArgs: options.devArgs ?? [],
    routes: routes.map(({ route }) => route.path),
    files: files.map((file) => path.relative(target.appDir, file)),
    baseline: { gcExposed: false, heapUsed: 0, rss: 0, external: 0, arrayBuffers: 0 },
    steps: [],
    skipped,
    stopped: null,
  };
  try {
    await requestAll();
    await requestAll();
    result.baseline = await deps.gc(control);
    for (let edit = 1; edit <= options.edits; edit += 1) {
      if (options.signal?.aborted === true) {
        result.stopped = "interrupted";
        break;
      }
      const file = files[edit % files.length] ?? files[0];
      if (file === undefined) break;
      const edited = `${originals.get(file) ?? ""}\n// next-leak edit ${edit}\n`;
      await writeFile(file, edited);
      await deps.wait(EDIT_SETTLE_MS);
      const failed = await requestAll();
      const sample = await deps.gc(control);
      const previous = result.steps.at(-1)?.sample ?? result.baseline;
      result.steps.push({ file: path.relative(target.appDir, file), failed, sample });
      progress(
        `[${edit}/${options.edits}] ${path.relative(target.appDir, file)}: heap ${mb(sample.heapUsed)} ` +
          `(${signed(sample.heapUsed - previous.heapUsed)}), rss ${mb(sample.rss)}`
      );
    }
  } catch (cause) {
    const death = await app.explainExit();
    const message = cause instanceof Error ? cause.message : String(cause);
    result.stopped = death?.reason ?? nearHeapLimit(result, options.maxOldSpaceMb ?? DEFAULT_MAX_OLD_SPACE_MB) ?? message;
  } finally {
    for (const [file, content] of originals) {
      await writeFile(file, content);
    }
    await app.close();
  }
  await writeFile(path.join(workDir, "edits.json"), `${JSON.stringify(result, null, 2)}\n`);
  return result;
}

/**
 * `next dev` outlives the fork that renders, so a fork that ran out of heap
 * leaves no exit to explain: the control channel just stops answering. The
 * last reading says how close to the limit it was.
 */
function nearHeapLimit(result: Pick<DevEditsResult, "baseline" | "steps">, limitMb: number): string | null {
  const last = result.steps.at(-1)?.sample ?? result.baseline;
  if (last.heapUsed < 0.75 * limitMb * MB) {
    return null;
  }
  return (
    `the process that renders stopped answering with its heap at ${mb(last.heapUsed)} of the ${limitMb} MB limit — ` +
    `it ran out of heap. --max-old-space raises the limit`
  );
}

const mb = (bytes: number): string => `${(bytes / MB).toFixed(1)} MB`;
const signed = (bytes: number): string => `${bytes >= 0 ? "+" : "−"}${mb(Math.abs(bytes))}`;

/** Edits needed to compare the first half with the second. */
export const MIN_EDITS_FOR_SHAPE = 10;

/**
 * What the second half of the edits must keep per edit, in heap plus external
 * memory, to call it growth.
 */
const GROWS_FLOOR_BYTES = 1 * MB;

export type EditsShape = "grows" | "flat" | "too-few-edits";

export type EditsSummary = {
  /** JS memory (heap + external) each half kept per edit. */
  earlyPerEdit: number;
  latePerEdit: number;
  perEdit: number;
  rssPerEdit: number;
  totalHeap: number;
  totalExternal: number;
  totalRss: number;
  /**
   * `grows`: the second half of the edits still keeps memory at the rate of
   * the first — nothing levels off. `flat`: it does not.
   */
  shape: EditsShape;
};

const js = (sample: HeapSample): number => sample.heapUsed + sample.external;

export function summarizeEdits(result: Pick<DevEditsResult, "baseline" | "steps">): EditsSummary {
  const samples = [result.baseline, ...result.steps.map((step) => step.sample)];
  const last = samples.at(-1) ?? result.baseline;
  const edits = result.steps.length;
  const half = Math.floor(edits / 2);
  const middle = samples[half] ?? result.baseline;
  const earlyPerEdit = half === 0 ? 0 : (js(middle) - js(result.baseline)) / half;
  const latePerEdit = edits === half ? 0 : (js(last) - js(middle)) / (edits - half);
  let shape: EditsShape = "flat";
  if (edits < MIN_EDITS_FOR_SHAPE) {
    shape = "too-few-edits";
  } else if (latePerEdit >= GROWS_FLOOR_BYTES && latePerEdit >= earlyPerEdit / 2) {
    shape = "grows";
  }
  return {
    earlyPerEdit,
    latePerEdit,
    perEdit: edits === 0 ? 0 : (js(last) - js(result.baseline)) / edits,
    rssPerEdit: edits === 0 ? 0 : (last.rss - result.baseline.rss) / edits,
    totalHeap: last.heapUsed - result.baseline.heapUsed,
    totalExternal: last.external - result.baseline.external,
    totalRss: last.rss - result.baseline.rss,
    shape,
  };
}

function shapeLine(summary: EditsSummary, edits: number): string {
  const halves = `first half ${signed(summary.earlyPerEdit)} per edit, second half ${signed(summary.latePerEdit)}`;
  if (summary.shape === "too-few-edits") {
    return `  ? ${signed(summary.perEdit)} per edit — ${edits} edits, fewer than the ${MIN_EDITS_FOR_SHAPE} needed to tell growth from warm-up`;
  }
  return summary.shape === "grows"
    ? `  ✖ grows: every edit keeps memory and it does not level off — ${halves}`
    : `  ✔ flat: edits do not accumulate — ${halves}`;
}

export function formatDevEdits(result: DevEditsResult): string {
  const summary = summarizeEdits(result);
  const flags = result.devArgs.length === 0 ? "" : ` ${result.devArgs.join(" ")}`;
  const lines = [
    `next-leak dev --edits — ${result.appDir}${versionSuffix(result.nextVersion)}`,
    `  next dev${flags} · ${result.routes.length} routes requested after each edit · files: ${result.files.join(", ")}`,
    "",
    `  before any edit: heap ${mb(result.baseline.heapUsed)}, external ${mb(result.baseline.external)}, rss ${mb(result.baseline.rss)}`,
  ];
  let previous = result.baseline;
  for (const [index, step] of result.steps.entries()) {
    const failed = step.failed.length === 0 ? "" : `  [failed: ${step.failed.join(", ")}]`;
    lines.push(
      `  ${String(index + 1).padStart(3)}. ${step.file}  heap ${signed(step.sample.heapUsed - previous.heapUsed)}  ` +
        `external ${signed(step.sample.external - previous.external)}  rss ${signed(step.sample.rss - previous.rss)}${failed}`
    );
    previous = step.sample;
  }
  if (result.steps.length > 0) {
    lines.push(
      "",
      `  ${result.steps.length} edits: heap ${signed(summary.totalHeap)}, external ${signed(summary.totalExternal)}, ` +
        `rss ${signed(summary.totalRss)} (${signed(summary.rssPerEdit)} per edit)`,
      shapeLine(summary, result.steps.length)
    );
  }
  for (const skip of result.skipped) {
    lines.push(`  skipped ${skip.route}: ${skip.reason}`);
  }
  if (result.stopped !== null) {
    lines.push("", `  stopped early: ${result.stopped}`);
  }
  lines.push(
    "",
    "  Each edit appends a comment to one route's source file; the files were restored.",
    "  Readings are of the process that compiles and renders, after a forced collection.",
    `  record: ${path.join(result.workDir, "edits.json")}`
  );
  return terminalSafe(lines.join("\n"));
}
