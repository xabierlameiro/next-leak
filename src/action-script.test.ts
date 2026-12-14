import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const rootDir = fileURLToPath(new URL("..", import.meta.url));
const script = path.join(rootDir, "scripts", "action.sh");
const fixture = path.join(rootDir, "src", "__fixtures__", "scan", "perf-positive");
const SCAN_TITLE = "### Static scan (not measured)";

const GIT_ENV = {
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.com",
};

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, ...GIT_ENV } });
  return result.stdout.trim();
}

/** The measured run is a stub; `scan` is the real, built CLI. */
const STUB = `#!/usr/bin/env bash
if [ "$1" = "scan" ]; then exec node "${path.join(rootDir, "dist", "cli.js")}" "$@"; fi
while [ $# -gt 0 ]; do
  if [ "$1" = "--markdown" ] && [ "\${STUB_MEASURED_SUMMARY:-yes}" = "yes" ]; then printf '### measured verdicts\\n' > "$2"; fi
  shift
done
echo '{}'
exit "\${STUB_MEASURED_CODE:-0}"
`;

const GH = `#!/usr/bin/env bash
case "$*" in
  *--paginate*) exit 0 ;;
esac
for argument in "$@"; do
  case "$argument" in body=*) printf '%s\\n=====\\n' "\${argument#body=}" >> "$GH_LOG" ;; esac
done
`;

type Setup = { dir: string; base: string; head: string };

/** A repository with the fixture app, and a pull request that edits `changed`. */
function repository(changed: string): Setup {
  const dir = mkdtempSync(path.join(tmpdir(), "next-leak-action-"));
  cpSync(fixture, dir, { recursive: true });
  writeFileSync(path.join(dir, "README.md"), "a\n");
  git(dir, "init", "-q", "-b", "main");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  const base = git(dir, "rev-parse", "HEAD");
  writeFileSync(path.join(dir, changed), `${readFileSync(path.join(dir, changed), "utf8")}\n// edit\n`);
  git(dir, "commit", "-q", "-am", "head");
  return { dir, base, head: git(dir, "rev-parse", "HEAD") };
}

type Outcome = { code: number; output: string; stepSummary: string; comment: string; exitCodeOutput: string };

function runAction(setup: Setup, env: Record<string, string>): Outcome {
  const bin = mkdtempSync(path.join(tmpdir(), "next-leak-bin-"));
  const stub = path.join(bin, "next-leak-stub");
  writeFileSync(stub, STUB);
  writeFileSync(path.join(bin, "gh"), GH);
  chmodSync(stub, 0o755);
  chmodSync(path.join(bin, "gh"), 0o755);
  const temp = mkdtempSync(path.join(tmpdir(), "next-leak-temp-"));
  mkdirSync(path.join(temp, "x"));
  const files = { stepSummary: path.join(temp, "step.md"), output: path.join(temp, "output.txt"), ghLog: path.join(temp, "gh.log") };
  const result = spawnSync("bash", [script], {
    cwd: setup.dir,
    encoding: "utf8",
    env: {
      PATH: `${bin}:${process.env.PATH ?? ""}`,
      HOME: temp,
      RUNNER_TEMP: temp,
      GITHUB_STEP_SUMMARY: files.stepSummary,
      GITHUB_OUTPUT: files.output,
      GH_LOG: files.ghLog,
      GITHUB_REPOSITORY: "o/r",
      NEXT_LEAK_COMMAND: stub,
      NEXT_LEAK_APP_DIR: ".",
      NEXT_LEAK_PR: "7",
      NEXT_LEAK_BASE_SHA: setup.base,
      NEXT_LEAK_HEAD_SHA: setup.head,
      NEXT_LEAK_SELF_CHECK: "false",
      ...env,
    },
  });
  const read = (file: string): string => (existsSync(file) ? readFileSync(file, "utf8") : "");
  const exitLine = /^exit-code=(.*)$/m.exec(read(files.output));
  return {
    code: result.status ?? -1,
    output: result.stdout + result.stderr,
    stepSummary: read(files.stepSummary),
    comment: read(files.ghLog),
    exitCodeOutput: exitLine?.[1] ?? "",
  };
}

const PR = { GITHUB_EVENT_NAME: "pull_request", NEXT_LEAK_SCAN: "true" };

describe("scripts/action.sh: scan", () => {
  it("adds the section after the measured verdicts, in the comment and the summary, without failing", () => {
    const out = runAction(repository("lib/perf.ts"), PR);
    expect(out.code).toBe(0);
    expect(out.exitCodeOutput).toBe("0");
    for (const text of [out.comment, out.stepSummary]) {
      expect(text.indexOf("### measured verdicts")).toBeGreaterThanOrEqual(0);
      expect(text.indexOf(SCAN_TITLE)).toBeGreaterThan(text.indexOf("### measured verdicts"));
      expect(text).toContain("possible retention in lib/perf.ts:");
      expect(text).toContain("(rule perf-entries-uncleared)");
    }
  });

  it("behaves as before without the input", () => {
    const out = runAction(repository("lib/perf.ts"), { GITHUB_EVENT_NAME: "pull_request" });
    expect(out.code).toBe(0);
    expect(out.comment).toContain("### measured verdicts");
    expect(out.comment + out.stepSummary).not.toContain("Static scan");
  });

  it("does not scan on a push", () => {
    const out = runAction(repository("lib/perf.ts"), { ...PR, GITHUB_EVENT_NAME: "push", NEXT_LEAK_SCAN_FAIL_ON: "any" });
    expect(out.code).toBe(0);
    expect(out.stepSummary).not.toContain("Static scan");
  });

  it("says nothing when no changed file is one the scan covers", () => {
    const out = runAction(repository("README.md"), { ...PR, NEXT_LEAK_SCAN_FAIL_ON: "any" });
    expect(out.code).toBe(0);
    expect(out.comment + out.stepSummary).not.toContain("Static scan");
  });

  it("fails with exit-code 2 when scan-fail-on is any and a changed file has a finding", () => {
    const out = runAction(repository("lib/perf.ts"), { ...PR, NEXT_LEAK_SCAN_FAIL_ON: "any" });
    expect(out.code).toBe(2);
    expect(out.exitCodeOutput).toBe("2");
    expect(out.comment).toContain(SCAN_TITLE);
  });

  it("does not fail when scan-fail-on names another rule", () => {
    const out = runAction(repository("lib/perf.ts"), { ...PR, NEXT_LEAK_SCAN_FAIL_ON: "axios-signal-in-proxy" });
    expect(out.code).toBe(0);
  });

  it("keeps a non-zero code of the measured run over the scan's", () => {
    const out = runAction(repository("lib/perf.ts"), { ...PR, NEXT_LEAK_SCAN_FAIL_ON: "any", STUB_MEASURED_CODE: "1" });
    expect(out.code).toBe(1);
    expect(out.exitCodeOutput).toBe("1");
  });

  it("still renders the section when the measured run produced no summary", () => {
    const out = runAction(repository("lib/perf.ts"), { ...PR, STUB_MEASURED_SUMMARY: "no", STUB_MEASURED_CODE: "1" });
    expect(out.code).toBe(1);
    expect(out.comment).toContain(SCAN_TITLE);
    expect(out.comment).not.toContain("measured verdicts");
  });

  it("puts the section in the job summary only for a pull request from a fork", () => {
    const out = runAction(repository("lib/perf.ts"), { ...PR, NEXT_LEAK_FORK: "true" });
    expect(out.code).toBe(0);
    expect(out.stepSummary).toContain(SCAN_TITLE);
    expect(out.comment).toContain("### measured verdicts");
    expect(out.comment).not.toContain("Static scan");
  });

  it("scans on pull_request_target too, and needs no network beyond git", () => {
    const out = runAction(repository("lib/perf.ts"), { ...PR, GITHUB_EVENT_NAME: "pull_request_target" });
    expect(out.stepSummary).toContain(SCAN_TITLE);
  });
});
