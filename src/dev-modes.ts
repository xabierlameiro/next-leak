import { formatDevCompile, runDevCompile } from "./dev-compile.js";
import { formatDevEdits, runDevEdits } from "./dev-edits.js";

/**
 * The two `next-leak dev` measurements that keep one dev server up instead of
 * running the per-route ritual: `--compile` and `--edits`.
 */
export type DevModeOptions = {
  appDir: string;
  compile: boolean;
  edits: number | null;
  devFlags: string[] | null;
  routes: string[] | null;
  maxOldSpaceMb: number | null;
  readyTimeoutSeconds: number | null;
  output: string | null;
  json: boolean;
};

export type DevModeContext = {
  bootstrapPath: string;
  signal: AbortSignal;
  nodePath?: string;
  onProgress: (message: string) => void;
};

export type DevModeDeps = { compile: typeof runDevCompile; edits: typeof runDevEdits };

export type DevModeOutcome = {
  /** What goes to stdout: the report, or the record when `--json`. */
  output: string;
  /** Set when nothing was measured: the run is a failure, not a result. */
  error: string | null;
};

export function isDevMode(options: Pick<DevModeOptions, "compile" | "edits">): boolean {
  return options.compile || options.edits !== null;
}

export async function runDevMode(
  options: DevModeOptions,
  context: DevModeContext,
  deps: DevModeDeps = { compile: runDevCompile, edits: runDevEdits }
): Promise<DevModeOutcome> {
  const shared = {
    appDir: options.appDir,
    bootstrapPath: context.bootstrapPath,
    signal: context.signal,
    onProgress: context.onProgress,
    ...(options.routes !== null && { routeFilter: options.routes }),
    ...(options.maxOldSpaceMb !== null && { maxOldSpaceMb: options.maxOldSpaceMb }),
    ...(options.readyTimeoutSeconds !== null && { readyTimeoutMs: options.readyTimeoutSeconds * 1000 }),
    ...(options.output !== null && { outputDir: options.output }),
    ...(context.nodePath !== undefined && { nodePath: context.nodePath }),
    ...(options.devFlags !== null && { devArgs: options.devFlags.map((flag) => `--${flag}`) }),
  };
  if (options.edits !== null) {
    const result = await deps.edits({ ...shared, edits: options.edits });
    return {
      output: options.json ? JSON.stringify(result, null, 2) : formatDevEdits(result),
      error: result.steps.length === 0 ? "no edit was measured — nothing above is a measurement" : null,
    };
  }
  const result = await deps.compile(shared);
  return {
    output: options.json ? JSON.stringify(result, null, 2) : formatDevCompile(result),
    error: result.steps.length === 0 ? "no route was compiled — nothing above is a measurement" : null,
  };
}
