import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.dirname(fileURLToPath(import.meta.url));

/**
 * Integration tests spawn the built CLI/bootstrap from dist/. Build ONCE for
 * the whole run — per-file builds in beforeAll raced each other, clobbering
 * dist/ while another suite was executing it.
 *
 * The suites create their fixtures with mkdtemp under os.tmpdir() and most
 * never removed them: a run left a few hundred directories behind, heap
 * snapshots included, and a machine that ran the suite for weeks filled its
 * disk with them. TMPDIR points at one directory per run instead, which the
 * workers and every process they spawn inherit, and teardown removes it.
 */
export default function globalSetup(): () => void {
  execFileSync(path.join(rootDir, "node_modules", ".bin", "tsup"), { cwd: rootDir });
  const runTmp = mkdtempSync(path.join(tmpdir(), "nl-test-"));
  process.env.TMPDIR = runTmp;
  return () => rmSync(runTmp, { recursive: true, force: true });
}
