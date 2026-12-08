import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runMeasurement } from "./runner.js";

// A handler that only answers POST, measured through the real pipeline: real
// child process, real autocannon or raw-socket load. What the server saw is
// read from its own log, because a 2xx count alone cannot tell a POST from a GET
// that the fixture happened to accept.
const rootDir = fileURLToPath(new URL("..", import.meta.url));
const fixture = fileURLToPath(new URL("./__fixtures__/post-app", import.meta.url));

type Seen = { method: string; path: string; contentType: string | null; contentLength: string | null; body: string };

let appDir = "";
let log = "";

beforeEach(async () => {
  appDir = await mkdtemp(path.join(tmpdir(), "next-leak-post-app-"));
  await cp(fixture, appDir, { recursive: true });
  log = path.join(appDir, "requests.log");
  await writeFile(log, "");
  process.env["POST_APP_LOG"] = log;
});

afterEach(async () => {
  delete process.env["POST_APP_LOG"];
  await rm(appDir, { recursive: true, force: true });
});

async function seenByServer(): Promise<Seen[]> {
  return (await readFile(log, "utf8"))
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Seen);
}

async function measure(config: unknown, route: string) {
  await writeFile(path.join(appDir, "next-leak.config.json"), JSON.stringify(config));
  return runMeasurement({
    appDir,
    bootstrapPath: path.join(rootDir, "dist", "bootstrap.js"),
    outputDir: path.join(appDir, "out"),
    warmupRequests: 20,
    loadRequests: 60,
    connections: 4,
    cycles: 3,
    idleMs: 200,
    routeFilter: [route],
    resolveInconclusive: false,
  });
}

describe("a route that only answers POST", () => {
  it("is refused with advice that names the key, until the config says POST", async () => {
    const report = await measure({}, "/api/items");
    const route = report.routes.find((entry) => entry.route === "/api/items");
    expect(route).toMatchObject({
      status: "skipped",
      reason: expect.stringContaining('405 to GET'),
    });
    expect(route).toMatchObject({ reason: expect.stringContaining('"requests" in next-leak.config.json') });
    expect((await seenByServer()).every((entry) => entry.method === "GET")).toBe(true);
  }, 120_000);

  it("is measured with the method and a distinct body per request in the load path", async () => {
    const report = await measure(
      { requests: { "/api/items": { method: "POST", body: '{"name":"item-{n}"}' } } },
      "/api/items"
    );
    const route = report.routes.find((entry) => entry.route === "/api/items");
    if (route?.status !== "measured") {
      throw new Error(`should be measured: ${JSON.stringify(route)}`);
    }
    expect(route.method).toBe("POST");
    const cycles = route.loadOutcomes.filter((outcome) => outcome.phase.startsWith("cycle"));
    expect(cycles.map((outcome) => outcome.ok2xx)).toEqual([60, 60, 60]);
    expect(route.loadOutcomes.every((outcome) => outcome.non2xx === 0)).toBe(true);

    const seen = await seenByServer();
    // readiness (1) + warm-up (20) + three cycles (180), the probe's {n} being 0
    expect(seen.length).toBeGreaterThanOrEqual(200);
    for (const entry of seen) {
      expect(entry).toMatchObject({ method: "POST", path: "/api/items", contentType: "application/json" });
      expect(entry.contentLength).toBe(String(Buffer.byteLength(entry.body)));
      expect(JSON.parse(entry.body)).toEqual({ name: expect.stringMatching(/^item-\d+$/) });
    }
    // Under load every body is its own; only the readiness probe's 0 may repeat.
    expect(new Set(seen.map((entry) => entry.body)).size).toBeGreaterThanOrEqual(seen.length - 1);

    const run = JSON.parse(await readFile(path.join(report.workDir, "run.json"), "utf8")) as {
      routes: Array<{ route: string; method?: string }>;
    };
    expect(run.routes.find((entry) => entry.route === "/api/items")?.method).toBe("POST");
  }, 120_000);

  it("sends the same method and body on the abandon path, cut mid-stream", async () => {
    const report = await measure(
      {
        requests: { "/api/stream": { method: "POST", body: "id={n%5}" } },
        abandonAfterMs: 20,
      },
      "/api/stream"
    );
    const route = report.routes.find((entry) => entry.route === "/api/stream");
    // A GET, or a body that never reached the socket, would show up in the log.
    const seen = await seenByServer();
    expect(seen.length).toBeGreaterThan(60);
    for (const entry of seen) {
      expect(entry).toMatchObject({ method: "POST", path: "/api/stream", contentType: "text/plain" });
      expect(entry.body).toMatch(/^id=[0-4]$/);
      expect(entry.contentLength).toBe(String(entry.body.length));
    }
    expect(new Set(seen.map((entry) => entry.body))).toEqual(new Set(["id=0", "id=1", "id=2", "id=3", "id=4"]));
    expect(route).toBeDefined();
  }, 120_000);
});
