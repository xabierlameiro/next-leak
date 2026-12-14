import path from "node:path";
import { RULES } from "./rules.js";
import { formatRules, formatScan } from "./format.js";
import { resolveApp } from "./project.js";
import { readChanged } from "./changed.js";
import { formatScanMarkdown } from "./markdown.js";
import { portable, scanApp } from "./scan.js";

export type ScanCommandOptions = {
  dir: string;
  app: string | null;
  json: boolean;
  failOn: string[] | null;
  rules: boolean;
  candidates: boolean;
  changed?: string | null;
  markdown?: string | null;
};

export const SCAN_FAIL_ON_EXIT_CODE = 2;

export type ScanOutcome = { stdout: string; stderr: string; exitCode: number; markdown?: string };

/** Runs `next-leak scan`. Pure of process state: the caller prints and sets the exit code. */
export async function runScan(options: ScanCommandOptions, signal?: AbortSignal, cwd: string = process.cwd()): Promise<ScanOutcome> {
  if (options.rules) return { stdout: formatRules(), stderr: "", exitCode: 0 };
  const active = RULES.filter((rule) => rule.status === "active").map((rule) => rule.id);
  const failOn = options.failOn;
  if (failOn !== null) {
    const unknown = failOn.filter((id) => id !== "any" && !active.includes(id));
    if (unknown.length > 0) {
      return {
        stdout: "",
        stderr: `error: --fail-on takes "any" or active rule ids (${active.join(", ")}); got "${unknown.join(", ")}"\n`,
        exitCode: 1,
      };
    }
  }
  const resolved = resolveApp(options.dir, options.app, cwd);
  if (resolved.kind === "error") return { stdout: "", stderr: `error: ${resolved.message}\n`, exitCode: 1 };
  let changed: Set<string> | undefined;
  if (options.changed !== undefined && options.changed !== null) {
    try {
      changed = readChanged(options.changed, cwd, resolved.appDir);
    } catch {
      return { stdout: "", stderr: `error: --changed could not read "${options.changed}"\n`, exitCode: 1 };
    }
  }
  const appPath = portable(path.relative(cwd, resolved.appDir)) || ".";
  const report = await scanApp({
    appDir: resolved.appDir,
    appPath,
    candidates: options.candidates,
    ...(changed !== undefined && { changed }),
    ...(signal !== undefined && { signal }),
  });
  if (signal?.aborted) return { stdout: "", stderr: "", exitCode: 130 };
  const stdout = options.json
    ? JSON.stringify(report, null, 2)
    : formatScan(report, { discoveredAs: resolved.discovered ? appPath : null, appPath });
  const failed =
    failOn !== null && report.findings.some((finding) => failOn.includes("any") || failOn.includes(finding.rule));
  const outcome: ScanOutcome = { stdout: `${stdout}\n`, stderr: "", exitCode: failed ? SCAN_FAIL_ON_EXIT_CODE : 0 };
  if (options.markdown !== undefined && options.markdown !== null) outcome.markdown = formatScanMarkdown(report);
  return outcome;
}
