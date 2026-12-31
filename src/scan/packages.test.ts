import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { scanApp, type ScanReport } from "./scan.js";

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function write(files: Record<string, string>): string {
  const dir = mkdtempSync(path.join(tmpdir(), "nl-packages-"));
  dirs.push(dir);
  for (const [name, text] of Object.entries({ "package.json": "{}", ...files })) {
    mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

const scanDir = (appDir: string): Promise<ScanReport> => scanApp({ appDir, appPath: ".", candidates: false });
const scan = (files: Record<string, string>): Promise<ScanReport> => scanDir(write(files));
const places = (report: ScanReport): string[] => report.findings.map((finding) => `${finding.rule} ${finding.file}:${finding.line}`);
const version = (value: string): string => JSON.stringify({ version: value });

const ISOMORPHIC = `import DOMPurify from "isomorphic-dompurify";\nexport default () => DOMPurify.sanitize("x");`;
const isomorphicApp = (jsdom: string): Record<string, string> => ({
  "app/page.tsx": ISOMORPHIC,
  "node_modules/isomorphic-dompurify/package.json": version("2.36.0"),
  "node_modules/jsdom/package.json": version(jsdom),
});

describe("dompurify-shared-jsdom", () => {
  it("reports jsdom 27 and 28, and no version around them", async () => {
    for (const affected of ["27.0.0", "27.4.0", "28.1.0"]) {
      const report = await scan(isomorphicApp(affected));
      expect(places(report), affected).toEqual(["dompurify-shared-jsdom app/page.tsx:1"]);
      expect(report.findings[0]?.command).toBe("npx next-leak . --routes /");
    }
    for (const fine of ["26.1.0", "29.0.0", "31.3.0"]) expect(places(await scan(isomorphicApp(fine))), fine).toEqual([]);
  });

  it("reads the jsdom that isomorphic-dompurify loads, not the app's own", async () => {
    const report = await scan({
      ...isomorphicApp("31.3.0"),
      "node_modules/isomorphic-dompurify/node_modules/jsdom/package.json": version("28.1.0"),
    });
    expect(places(report)).toHaveLength(1);
  });

  it("follows the links pnpm makes", async () => {
    const store = "node_modules/.pnpm/isomorphic-dompurify@2.36.0/node_modules";
    const dir = write({
      "app/page.tsx": ISOMORPHIC,
      [`${store}/isomorphic-dompurify/package.json`]: version("2.36.0"),
      [`${store}/jsdom/package.json`]: version("28.1.0"),
    });
    symlinkSync(path.join(dir, store, "isomorphic-dompurify"), path.join(dir, "node_modules", "isomorphic-dompurify"), "junction");
    expect(places(await scanDir(dir))).toHaveLength(1);
  });

  it("reports dompurify on a jsdom window made once, not on one made per call", async () => {
    const imports = `import createDOMPurify from "dompurify";\nimport { JSDOM } from "jsdom";\n`;
    const jsdom = { "node_modules/jsdom/package.json": version("28.1.0") };
    const once = `${imports}const purify = createDOMPurify(new JSDOM("").window);\nexport default () => purify.sanitize("x");`;
    const perCall = `${imports}export default () => createDOMPurify(new JSDOM("").window).sanitize("x");`;
    const alone = `import { JSDOM } from "jsdom";\nconst dom = new JSDOM("");\nexport default () => dom.window.document.title;`;
    expect(places(await scan({ ...jsdom, "app/page.tsx": once }))).toEqual(["dompurify-shared-jsdom app/page.tsx:2"]);
    expect(places(await scan({ ...jsdom, "app/page.tsx": perCall }))).toEqual([]);
    expect(places(await scan({ ...jsdom, "app/page.tsx": alone }))).toEqual([]);
  });

  it("says the rule was skipped when jsdom is not installed", async () => {
    const report = await scan({ "app/page.tsx": ISOMORPHIC });
    expect(report.findings).toEqual([]);
    expect(report.skipped).toEqual([{ rule: "dompurify-shared-jsdom", reason: expect.stringContaining("could not be read") }]);
    expect(report.rules).not.toContain("dompurify-shared-jsdom");
    expect((await scan({ "app/page.tsx": "export default () => null;" })).skipped).toEqual([]);
  });
});

describe("dompurify-shared-jsdom, narrowed", () => {
  it("says nothing of a skip in a file that did not change", async () => {
    const appDir = write({ "app/page.tsx": "export default () => null;", "app/other/page.tsx": ISOMORPHIC });
    const scanChanged = (file: string) =>
      scanApp({ appDir, appPath: ".", candidates: false, changed: new Set([path.join(appDir, file)]) });
    expect((await scanChanged("app/page.tsx")).skipped).toEqual([]);
    expect((await scanChanged("app/other/page.tsx")).skipped).toHaveLength(1);
  });

  it("does not take a window in a class field for a shared one, unless it is static", async () => {
    const page = (modifier: string) =>
      `import purify from "dompurify";\nimport { JSDOM } from "jsdom";\nclass S { ${modifier} dom = new JSDOM(""); }\nexport default () => purify(new S().dom.window).sanitize("x");`;
    const jsdom = { "node_modules/jsdom/package.json": version("28.1.0") };
    expect(places(await scan({ ...jsdom, "app/page.tsx": page("") }))).toEqual([]);
    expect(places(await scan({ ...jsdom, "app/page.tsx": page("static") }))).toHaveLength(1);
  });
});

describe("sentry-local-variables", () => {
  const init = (value: string, from = "@sentry/nextjs"): string =>
    `import * as Sentry from "${from}";\nSentry.init({\n  dsn: "x",\n  includeLocalVariables: ${value},\n});`;
  const page = { "app/page.tsx": "export default () => null;" };

  it("reads instrumentation and the config it imports, and says a load test can miss it", async () => {
    const instrumentation = `export async function register() {\n  await import("./sentry.server.config");\n  await import("./sentry.edge.config");\n}`;
    const report = await scan({
      ...page,
      "instrumentation.ts": instrumentation,
      "sentry.server.config.ts": init("true"),
      "sentry.edge.config.ts": init("true"),
    });
    expect(places(report)).toEqual(["sentry-local-variables sentry.server.config.ts:4"]);
    expect(report.findings[0]?.command).toBe("npx next-leak .");
    expect(report.findings[0]?.note).toContain("a load test can miss this");
  });

  it("finds it in src/instrumentation, inside register", async () => {
    const code = `import { init } from "@sentry/node";\nexport function register() {\n  init({ includeLocalVariables: true });\n}`;
    expect(places(await scan({ ...page, "src/instrumentation.ts": code }))).toEqual(["sentry-local-variables src/instrumentation.ts:3"]);
  });

  it("reads the option under a TypeScript assertion", async () => {
    const typed = `import * as Sentry from "@sentry/nextjs";\nSentry.init({ includeLocalVariables: true as const } satisfies Sentry.NodeOptions);`;
    expect(places(await scan({ ...page, "instrumentation.ts": typed }))).toHaveLength(1);
  });

  it("does not report another value, or an init that is not Sentry's", async () => {
    for (const code of [init("false"), init("process.env.DEBUG === '1'"), init("true", "./my-sentry")]) {
      expect(places(await scan({ ...page, "instrumentation.ts": code })), code).toEqual([]);
    }
  });

  it("applies no other rule to code that runs once at startup, and all of them to what a route shares with it", async () => {
    const mark = "export const f = () => performance.mark('m');";
    const files = { "lib/perf.ts": mark, "instrumentation.ts": `import { f } from "./lib/perf";\nexport const register = () => { f(); performance.mark("boot"); };` };
    expect(places(await scan({ ...page, ...files }))).toEqual([]);
    const shared = await scan({ ...files, "app/page.tsx": `import "../lib/perf";\nexport default () => null;` });
    expect(places(shared)).toEqual(["perf-entries-uncleared lib/perf.ts:1"]);
  });
});
