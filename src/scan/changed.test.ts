import { cpSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { runScan, type ScanCommandOptions } from "./command.js";
import { parseScanReport } from "./scan-schema.js";
import type { ScanReport } from "./scan.js";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "__fixtures__", "scan", "perf-positive");

const options = (over: Partial<ScanCommandOptions>): ScanCommandOptions => ({
  dir: ".",
  app: null,
  json: true,
  failOn: null,
  rules: false,
  candidates: false,
  ...over,
});

function listFile(lines: string[]): string {
  const dir = mkdtempSync(path.join(tmpdir(), "next-leak-changed-"));
  const file = path.join(dir, "changed.txt");
  writeFileSync(file, lines.join("\n"));
  return file;
}

const report = async (over: Partial<ScanCommandOptions>, cwd?: string): Promise<ScanReport> =>
  parseScanReport(JSON.parse((await runScan(options(over), undefined, cwd)).stdout));

describe("next-leak scan --changed", () => {
  it("keeps the findings in the listed files and says a covered file changed", async () => {
    const out = await report({ dir: FIXTURE, changed: listFile(["README.md", "lib/perf.ts"]) });
    expect(out.coveredChanged).toBe(true);
    expect(out.findings.map((finding) => finding.file)).toEqual(["lib/perf.ts"]);
  });

  it("drops findings when only another covered file changed, and still reports it covered", async () => {
    const out = await report({ dir: FIXTURE, changed: listFile(["app/page.tsx"]) });
    expect(out.coveredChanged).toBe(true);
    expect(out.findings).toEqual([]);
  });

  it("reports coveredChanged false when no listed file is covered", async () => {
    const out = await report({ dir: FIXTURE, changed: listFile(["README.md", "docs/a.md", ""]) });
    expect(out.coveredChanged).toBe(false);
    expect(out.findings).toEqual([]);
  });

  it("leaves the report as it was without the flag, so old output still validates", async () => {
    const out = await report({ dir: FIXTURE });
    expect(out.coveredChanged).toBeUndefined();
    expect(out.findings).toHaveLength(1);
    expect(() => parseScanReport({ ...out, coveredChanged: undefined })).not.toThrow();
  });

  it("matches paths relative to the repo root for an app in a monorepo directory", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "next-leak-mono-"));
    mkdirSync(path.join(root, "apps"));
    cpSync(FIXTURE, path.join(root, "apps", "web"), { recursive: true });
    const hit = await report({ dir: ".", changed: listFile(["apps/web/lib/perf.ts"]) }, root);
    expect(hit.coveredChanged).toBe(true);
    expect(hit.findings).toHaveLength(1);
    const miss = await report({ dir: ".", changed: listFile(["packages/other/lib/perf.ts"]) }, root);
    expect(miss.coveredChanged).toBe(false);
    const appRelative = await report({ dir: ".", changed: listFile(["lib/perf.ts"]) }, root);
    expect(appRelative.findings).toHaveLength(1);
  });

  it("exits 2 with --fail-on only for findings in the changed files", async () => {
    const hit = await runScan(options({ dir: FIXTURE, failOn: ["any"], changed: listFile(["lib/perf.ts"]) }));
    expect(hit.exitCode).toBe(2);
    const miss = await runScan(options({ dir: FIXTURE, failOn: ["any"], changed: listFile(["app/page.tsx"]) }));
    expect(miss.exitCode).toBe(0);
  });

  it("exits 1 when the list cannot be read", async () => {
    const outcome = await runScan(options({ dir: FIXTURE, changed: "/nonexistent/list.txt" }));
    expect(outcome.exitCode).toBe(1);
  });

  it("returns the pull request section only with --markdown", async () => {
    const withIt = await runScan(options({ dir: FIXTURE, markdown: "out.md", changed: listFile(["lib/perf.ts"]) }));
    expect(withIt.markdown).toContain("### Static scan (not measured)");
    const without = await runScan(options({ dir: FIXTURE, changed: listFile(["lib/perf.ts"]) }));
    expect(without.markdown).toBeUndefined();
    const quiet = await runScan(options({ dir: FIXTURE, markdown: "out.md", changed: listFile(["README.md"]) }));
    expect(quiet.markdown).toBe("");
  });
});
