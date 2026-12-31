import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runScan, type ScanCommandOptions } from "./command.js";
import { parseScanReport } from "./scan-schema.js";
import { scanApp, type ScanReport } from "./scan.js";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "__fixtures__", "scan");
const fixture = (name: string): string => path.join(FIXTURES, name);

const scan = (name: string, candidates = false): Promise<ScanReport> =>
  scanApp({ appDir: fixture(name), appPath: name, candidates });

const options = (over: Partial<ScanCommandOptions> = {}): ScanCommandOptions => ({
  dir: ".",
  app: null,
  json: false,
  failOn: null,
  rules: false,
  candidates: false,
  ...over,
});

/** The 1-based line of the first line of a file that contains `needle`. */
function lineOf(file: string, needle: string): number {
  return readFileSync(file, "utf8").split("\n").findIndex((line) => line.includes(needle)) + 1;
}

describe("perf-entries-uncleared", () => {
  // Reproduces a measured case: cal.com ae027bb, /api/version.
  it("flags the wrapper once and maps it to the route that reaches it", async () => {
    const report = await scan("perf-positive");
    expect(report.findings).toHaveLength(1);
    const [finding] = report.findings;
    expect(finding).toMatchObject({
      rule: "perf-entries-uncleared",
      file: "lib/perf.ts",
      line: lineOf(path.join(fixture("perf-positive"), "lib/perf.ts"), "performance.mark"),
      routes: ["/api/version"],
      command: "npx next-leak perf-positive --routes /api/version",
    });
    expect(finding?.note).toBeUndefined();
  });

  it("does not flag the same wrapper when it clears the entries", async () => {
    expect((await scan("perf-cleared")).findings).toEqual([]);
  });

  it("does not flag a mark at module top level", async () => {
    expect((await scan("perf-toplevel")).findings).toEqual([]);
  });

  it("follows performance imported from node:perf_hooks under another name", async () => {
    const report = await scan("perf-hooks-import");
    expect(report.findings.map((finding) => finding.file)).toEqual(["app/api/time/route.ts"]);
  });

  it("says so when no route imports the file, and gives the command without --routes", async () => {
    const [finding] = (await scan("orphan")).findings;
    expect(finding?.routes).toEqual([]);
    expect(finding?.note).toBe("no route was found that imports this file");
    expect(finding?.command).toBe("npx next-leak orphan");
  });

  it("adds the sample params note for a dynamic route", async () => {
    const [finding] = (await scan("dynamic-route")).findings;
    expect(finding?.routes).toEqual(["/blog/[slug]"]);
    expect(finding?.command).toBe("npx next-leak dynamic-route --routes '/blog/[slug]'");
    expect(finding?.note).toContain("sample params");
    expect(finding?.note).toContain("github.com/xabierlameiro/next-leak#options");
  });

  it("reaches a file through a tsconfig path alias and _app on the pages router", async () => {
    const [finding] = (await scan("pages-router")).findings;
    expect(finding?.file).toBe("src/lib/perf.ts");
    expect(finding?.routes).toEqual(["/"]);
  });
});

describe("axios-signal-in-proxy", () => {
  // Reproduces a measured case: vercel/next.js#84884.
  it("flags the call in proxy.ts and names a static route its matcher covers", async () => {
    const report = await scan("axios-positive");
    expect(report.findings).toHaveLength(1);
    expect(report.findings[0]).toMatchObject({
      rule: "axios-signal-in-proxy",
      file: "proxy.ts",
      routes: [],
      command: "npx next-leak axios-positive --routes /dashboard",
    });
    expect(report.findings[0]?.note).toContain("every route");
    expect(report.findings[0]?.note).toContain("/dashboard");
  });

  it("is skipped, and says why, when next.config turns scope hoisting off", async () => {
    const report = await scan("axios-skipped");
    expect(report.findings).toEqual([]);
    expect(report.rules).toEqual(["perf-entries-uncleared", "dompurify-shared-jsdom", "sentry-local-variables"]);
    expect(report.skipped).toEqual([
      { rule: "axios-signal-in-proxy", reason: expect.stringContaining("turbopackScopeHoisting") },
    ]);
  });

  it("does not flag the same call in a route handler", async () => {
    expect((await scan("axios-route-handler")).findings).toEqual([]);
  });

  it("finds an axios instance in src/middleware.ts and says when the matcher cannot be read", async () => {
    const [finding] = (await scan("axios-unreadable-matcher")).findings;
    expect(finding?.file).toBe("src/middleware.ts");
    expect(finding?.note).toContain("matcher could not be read");
    expect(finding?.command).toBe("npx next-leak axios-unreadable-matcher");
  });
});

describe("candidates", () => {
  it("are not computed unless asked for", async () => {
    const report = await scan("candidate-array");
    expect(report.candidates).toBeUndefined();
    expect(report.findings).toEqual([]);
  });

  it("lists a module-level array that is only added to", async () => {
    const report = await scan("candidate-array", true);
    expect(report.findings).toEqual([]);
    expect(report.candidates?.map((entry) => [entry.rule, entry.file])).toEqual([
      ["module-collection-only-added", "app/leaky/route.ts"],
    ]);
  });

  it("does not list a bounded cache", async () => {
    expect((await scan("candidate-bounded", true)).candidates).toEqual([]);
  });

  it("lists intervals, per-request listeners and proxy abort signals", async () => {
    const rules = (await scan("candidate-others", true)).candidates?.map((entry) => entry.rule).sort();
    expect(rules).toEqual(["abort-signal-per-request-proxy", "interval-never-cleared", "listener-per-request"]);
  });

  it("lists a listener added per request, not one in client code or removed in the same module", async () => {
    const report = await scan("candidate-listeners", true);
    expect(report.candidates?.map((entry) => [entry.rule, entry.file])).toEqual([
      ["listener-per-request", "app/api/subscribe/route.ts"],
      ["listener-per-request", "lib/memo.ts"],
    ]);
  });
});

describe("coverage", () => {
  it("reports an unparseable file with the parser's line and message, and carries on", async () => {
    const report = await scan("broken-tsx");
    expect(report.notParsed).toHaveLength(1);
    expect(report.notParsed[0]?.file).toBe("app/broken/page.tsx");
    expect(report.notParsed[0]?.line).toBeGreaterThan(0);
    expect(report.notParsed[0]?.message.length).toBeGreaterThan(0);
    expect(report.findings).toHaveLength(1);
    const outcome = await runScan(options({ dir: fixture("broken-tsx"), failOn: null }));
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toContain("not parsed");
  });

  it("ignores node_modules, .next, dist and generated files", async () => {
    const report = await scan("ignored");
    expect(report.findings).toEqual([]);
    expect(report.notParsed).toEqual([]);
  });

  it("reads dist, build and out where they are not next to a package.json", async () => {
    const report = await scan("output-names");
    expect(report.findings.map((finding) => [finding.file, finding.routes])).toEqual([
      ["lib/out/perf.ts", ["/api/build"]],
    ]);
  });

  it("reaches a workspace package through an alias and reads tsconfig with comments", async () => {
    const report = await scanApp({ appDir: fixture("monorepo/apps/web"), appPath: "apps/web", candidates: false });
    expect(report.findings.map((finding) => [finding.file, finding.routes])).toEqual([
      ["../../packages/shared/src/perf.ts", ["/api/version"]],
    ]);
  });
});

describe("runScan", () => {
  it("exits 0 with findings, and names the measuring command when there are none", async () => {
    const withFinding = await runScan(options({ dir: fixture("perf-positive") }));
    expect(withFinding.exitCode).toBe(0);
    expect(withFinding.stdout).toContain("possible retention in lib/perf.ts:");
    expect(withFinding.stdout).toContain("(rule perf-entries-uncleared)");
    const clean = await runScan(options({ dir: fixture("perf-cleared") }));
    expect(clean.stdout).toContain("none of the 4 active rules applies; this does not rule out leaks");
    expect(clean.stdout).toContain("npx next-leak");
  });

  it("never calls a finding a leak", async () => {
    const text = (await runScan(options({ dir: fixture("perf-positive") }))).stdout.replaceAll("next-leak", "");
    expect(text).not.toMatch(/\bleak/i);
  });

  it("exits 2 only when --fail-on names a rule with a finding, or any", async () => {
    const dir = fixture("perf-positive");
    expect((await runScan(options({ dir, failOn: ["perf-entries-uncleared"] }))).exitCode).toBe(2);
    expect((await runScan(options({ dir, failOn: ["any"] }))).exitCode).toBe(2);
    expect((await runScan(options({ dir, failOn: ["axios-signal-in-proxy"] }))).exitCode).toBe(0);
    expect((await runScan(options({ dir: fixture("perf-cleared"), failOn: ["any"] }))).exitCode).toBe(0);
  });

  it("rejects an unknown or candidate rule id in --fail-on with exit 1", async () => {
    const dir = fixture("perf-positive");
    for (const id of ["nope", "interval-never-cleared"]) {
      const outcome = await runScan(options({ dir, failOn: [id] }));
      expect(outcome.exitCode).toBe(1);
      expect(outcome.stderr).toContain(id);
    }
  });

  it("never counts candidates toward the exit code or the clean message", async () => {
    const outcome = await runScan(options({ dir: fixture("candidate-array"), candidates: true, failOn: ["any"] }));
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toContain("none of the 4 active rules applies");
    expect(outcome.stdout).toContain("candidates (not measured)");
    expect(outcome.stdout.indexOf("candidates (not measured)")).toBeGreaterThan(outcome.stdout.indexOf("none of the"));
  });

  it("--rules prints every rule with its fields and marks candidates", async () => {
    const outcome = await runScan(options({ rules: true }));
    expect(outcome.exitCode).toBe(0);
    for (const id of ["perf-entries-uncleared", "axios-signal-in-proxy", "module-collection-only-added"]) {
      expect(outcome.stdout).toContain(id);
    }
    expect(outcome.stdout).toContain("pending measurement");
    expect(outcome.stdout).toContain("vercel/next.js#84884");
    expect(outcome.stdout).toContain("module-collection-only-added  [candidate: never applied by default]");
    expect(outcome.stdout).toContain("interval-never-cleared  [candidate: pending measurement, never applied by default]");
  });

  it("--json prints one document and nothing else", async () => {
    const outcome = await runScan(options({ dir: fixture("perf-positive"), json: true }));
    const report = parseScanReport(JSON.parse(outcome.stdout));
    expect(report.schemaVersion).toBe(1);
    expect(report.findings).toHaveLength(1);
    expect(report.candidates).toBeUndefined();
  });

  it("says what is missing when the directory is not a Next.js app", async () => {
    const plain = await runScan(options({ dir: fixture("not-next") }));
    expect(plain.exitCode).toBe(1);
    expect(plain.stderr).toContain('does not declare "next"');
    const empty = await runScan(options({ dir: fixture("next-without-routes") }));
    expect(empty.exitCode).toBe(1);
    expect(empty.stderr).toContain("none of app/, pages/, src/app/ or src/pages/");
  });

  it("lists the apps of a monorepo and takes --app", async () => {
    const root = fixture("monorepo");
    const many = await runScan(options({ dir: root }));
    expect(many.exitCode).toBe(1);
    expect(many.stderr).toContain("--app <path>");
    expect(many.stderr).toContain("apps/web");
    expect(many.stderr).toContain("apps/docs");
    const web = await runScan(options({ dir: root, app: "apps/web" }));
    expect(web.exitCode).toBe(0);
    expect(web.stdout).toContain("possible retention in");
    const docs = await runScan(options({ dir: root, app: "apps/docs" }));
    expect(docs.stdout).toContain("none of the 4 active rules applies");
    expect((await runScan(options({ dir: root, app: "apps/nope" }))).exitCode).toBe(1);
  });

  it("scans the only app below a directory and names it", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "nl-scan-"));
    mkdirSync(path.join(root, "apps"), { recursive: true });
    cpSync(fixture("monorepo/apps/docs"), path.join(root, "apps", "docs"), { recursive: true });
    const outcome = await runScan(options({ dir: root }), undefined, root);
    expect(outcome.exitCode).toBe(0);
    expect(outcome.stdout).toContain(`scanning the Next.js app at apps/docs`);
  });

  it("returns 130 when interrupted", async () => {
    const aborter = new AbortController();
    aborter.abort();
    const outcome = await runScan(options({ dir: fixture("perf-positive") }), aborter.signal);
    expect(outcome.exitCode).toBe(130);
  });
});

describe("every fixture", () => {
  const apps = readdirSync(FIXTURES).filter((name) => !["monorepo", "not-next", "next-without-routes"].includes(name));

  it("produces JSON that matches the schema, with and without candidates", async () => {
    for (const name of apps) {
      for (const candidates of [false, true]) {
        const outcome = await runScan(options({ dir: fixture(name), json: true, candidates }));
        expect(outcome.exitCode, name).toBe(0);
        const report = parseScanReport(JSON.parse(outcome.stdout));
        expect(report.candidates !== undefined, name).toBe(candidates);
      }
    }
  });

  describe("privacy", () => {
    afterEach(() => {
      vi.doUnmock("node:child_process");
      vi.doUnmock("node:net");
      vi.resetModules();
    });

    it("scans every fixture with process spawning and sockets forbidden", async () => {
      const forbid = (module: string) => (): never => {
        throw new Error(`${module} must not be used by a scan`);
      };
      vi.resetModules();
      vi.doMock("node:child_process", () => ({
        spawn: forbid("spawn"),
        spawnSync: forbid("spawnSync"),
        exec: forbid("exec"),
        execSync: forbid("execSync"),
        execFile: forbid("execFile"),
        execFileSync: forbid("execFileSync"),
        fork: forbid("fork"),
      }));
      vi.doMock("node:net", () => ({
        connect: forbid("connect"),
        createConnection: forbid("createConnection"),
        createServer: forbid("createServer"),
        Socket: forbid("Socket"),
        Server: forbid("Server"),
        isIP: () => 0,
      }));
      const { runScan: isolated } = await import("./command.js");
      for (const name of apps) {
        const outcome = await isolated(options({ dir: fixture(name), candidates: true }));
        expect(outcome.exitCode, name).toBe(0);
      }
    });
  });
});
