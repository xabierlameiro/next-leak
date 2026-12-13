import { cp, mkdir, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { runMeasurement } from "./runner.js";

// Full pipeline, nothing faked: real child process with --expose-gc, real
// autocannon load, real heap snapshots, real memlab diff. The fixture app has
// the standalone layout with a healthy route and the phase-0 leaky pattern
// (module-level array retaining ~8 KB per request).
const rootDir = fileURLToPath(new URL("..", import.meta.url));
const appDir = fileURLToPath(new URL("./__fixtures__/e2e-app", import.meta.url));

describe("next-leak end to end", () => {
  it("tells the leaky route apart from the healthy one and keeps the evidence", async () => {
    const outputDir = await mkdtemp(path.join(tmpdir(), "next-leak-e2e-"));
    const report = await runMeasurement({
      appDir,
      bootstrapPath: path.join(rootDir, "dist", "bootstrap.js"),
      outputDir,
      warmupRequests: 50,
      loadRequests: 300,
      connections: 10,
      cycles: 3,
      idleMs: 300,
      routeFilter: ["/", "/leaky"],
    });

    const byRoute = new Map(report.routes.map((route) => [route.route, route]));
    const healthy = byRoute.get("/");
    const leaky = byRoute.get("/leaky");
    if (healthy?.status !== "measured" || leaky?.status !== "measured") {
      throw new Error(`both routes should be measured: ${JSON.stringify(report.routes)}`);
    }

    // The verdicts must differ in the right direction.
    expect(leaky.trend.verdict).toBe("leak");
    expect(healthy.trend.verdict).not.toBe("leak");
    // ~8 KB × 300 req ≈ 2.4 MB per cycle, well above noise.
    expect(leaky.trend.growthPerCycle).toBeGreaterThan(1024 * 1024);

    // The diff ran on real snapshots and found real growth.
    expect(leaky.diff).not.toBeNull();
    const findings = [...(leaky.diff?.grownNodes ?? []), ...(leaky.diff?.newNodes ?? [])];
    expect(findings.length).toBeGreaterThan(0);

    // The fixture is not a bundler build: no registry, so attribution must
    // degrade to null/none without breaking the run (spec: nothing resolvable).
    expect(leaky.attribution).toBeNull();
    expect(leaky.signatures).toEqual([]);

    // The evidence survives: snapshots on disk, run.json persisted.
    for (const file of [
      leaky.baselineSnapshot,
      leaky.afterSnapshot,
      path.join(report.workDir, "run.json"),
    ]) {
      expect((await stat(file)).size).toBeGreaterThan(0);
    }

    // The evidence bundle: offline HTML with both curves, one issue draft.
    const html = await readFile(report.bundle.htmlReport, "utf8");
    expect((html.match(/<svg /g) ?? [])).toHaveLength(2);
    expect(html).not.toMatch(/<script[\s>]/i);
    expect(report.bundle.issues.map((issue) => issue.route)).toEqual(["/leaky"]);
    const issueFile = report.bundle.issues[0]?.file ?? "";
    const markdown = await readFile(issueFile, "utf8");
    expect(markdown).toContain("# Memory leak on route `/leaky`");
    expect(markdown).toContain("### To Reproduce");
    expect(markdown).toContain("warm-up 50 requests");
    expect(markdown).toContain("3 × [300 requests at 10 connections");
  }, 180_000);
});

// The fixture's /cached route is a bounded store on an exponential approach to
// its capacity: it grows every cycle, by 40% of the previous cycle each time.
// That clears `allGrow`, so before saturation detection the whole pipeline
// called it a leak — the same mistake a `use cache` route drew out of a real
// run on Next 16.3.3.
describe("a filling cache is not a leak", () => {
  it("reports decelerating growth as saturating, and still calls the leaky route a leak", async () => {
    const outputDir = await mkdtemp(path.join(tmpdir(), "next-leak-e2e-cache-"));
    const report = await runMeasurement({
      appDir,
      bootstrapPath: path.join(rootDir, "dist", "bootstrap.js"),
      outputDir,
      warmupRequests: 50,
      loadRequests: 300,
      connections: 10,
      // Four cycles leave three post-warm-up deltas, the minimum a bend needs.
      cycles: 4,
      idleMs: 300,
      routeFilter: ["/cached", "/leaky"],
      // The second pass would double an already slow e2e; the shape is the
      // point here, and it is settled on the first.
      resolveInconclusive: false,
    });

    const byRoute = new Map(report.routes.map((route) => [route.route, route]));
    const cached = byRoute.get("/cached");
    const leaky = byRoute.get("/leaky");
    if (cached?.status !== "measured" || leaky?.status !== "measured") {
      throw new Error(`both routes should be measured: ${JSON.stringify(report.routes)}`);
    }

    expect(cached.trend.verdict).toBe("saturating");
    // Not a quiet verdict: it grew, and by enough to have been called a leak.
    expect(cached.trend.growthPerCycle).toBeGreaterThan(256 * 1024);
    // The control: real retention is still reported as what it is.
    expect(leaky.trend.verdict).toBe("leak");
  }, 240_000);
});

type LoggedRequest = {
  method: string;
  url: string;
  contentType?: string;
  contentLength?: string;
  body: string;
};

/**
 * A standalone-layout app whose only route is a POST-only handler, with the
 * given `next-leak.config.json`. Built in a temporary directory rather than
 * added to `e2e-app`: CI and the pack smoke measure every route of that
 * fixture and assert on the whole report.
 */
async function postOnlyApp(config: unknown): Promise<{ appDir: string; received: () => Promise<LoggedRequest[]> }> {
  const appDir = await mkdtemp(path.join(tmpdir(), "next-leak-e2e-post-"));
  await mkdir(path.join(appDir, ".next", "standalone"), { recursive: true });
  await mkdir(path.join(appDir, ".next", "server"), { recursive: true });
  await cp(
    fileURLToPath(new URL("./__fixtures__/post-only-server.js", import.meta.url)),
    path.join(appDir, ".next", "standalone", "server.js")
  );
  await writeFile(
    path.join(appDir, ".next", "server", "app-paths-manifest.json"),
    JSON.stringify({ "/api/items/route": "app/api/items/route.js" })
  );
  await writeFile(
    path.join(appDir, ".next", "routes-manifest.json"),
    JSON.stringify({
      version: 3,
      basePath: "",
      staticRoutes: [{ page: "/api/items", regex: "^/api/items(?:/)?$" }],
      dynamicRoutes: [],
    })
  );
  await writeFile(path.join(appDir, "next-leak.config.json"), JSON.stringify(config));
  const log = path.join(appDir, "requests.jsonl");
  // The measured server inherits the environment of the process that runs it.
  process.env["REQUEST_LOG"] = log;
  return {
    appDir,
    received: async () =>
      (await readFile(log, "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as LoggedRequest),
  };
}

// The whole point of `requests`: a handler that only exports POST could not be
// measured, because every request a run sent was a GET. Read from the server's
// own log, since a single request left as a GET — the readiness probe, the
// render check, warm-up — is invisible in the client's counters.
describe("a route measured with POST and a body", () => {
  afterEach(() => {
    delete process.env["REQUEST_LOG"];
  });

  const WARMUP = 50;
  const PER_CYCLE = 300;
  const CYCLES = 3;
  // The readiness probe and the render check, each once, before any load.
  const PROBES = 2;

  it("sends every request of a run as that POST, each with its own body", async () => {
    const app = await postOnlyApp({ requests: { "/api/items": { method: "POST", body: '{"name":"x-{n}"}' } } });
    const report = await runMeasurement({
      appDir: app.appDir,
      bootstrapPath: path.join(rootDir, "dist", "bootstrap.js"),
      outputDir: await mkdtemp(path.join(tmpdir(), "next-leak-e2e-post-out-")),
      warmupRequests: WARMUP,
      loadRequests: PER_CYCLE,
      connections: 10,
      cycles: CYCLES,
      idleMs: 300,
      resolveInconclusive: false,
    });

    const route = report.routes[0];
    if (route?.status !== "measured") {
      throw new Error(`the route should be measured: ${JSON.stringify(report.routes)}`);
    }
    expect(route.method).toBe("POST");
    // Answered, not just sent: a 405 or a 400 would have failed the phase.
    expect(route.loadOutcomes.map((outcome) => [outcome.sent, outcome.ok2xx])).toEqual(
      Array(CYCLES).fill([PER_CYCLE, PER_CYCLE])
    );

    const received = await app.received();
    expect(received).toHaveLength(PROBES + WARMUP + CYCLES * PER_CYCLE);
    for (const request of received) {
      expect(request.method).toBe("POST");
      expect(request.url).toBe("/api/items");
      expect(request.contentType).toBe("application/json");
      expect(request.contentLength).toBe(String(Buffer.byteLength(request.body)));
    }
    const names = received.map((request) => (JSON.parse(request.body) as { name: string }).name);
    // The probes resolve the marker to 0; every request of the load gets its own value.
    expect(names.slice(0, PROBES)).toEqual(["x-0", "x-0"]);
    expect(new Set(names.slice(PROBES)).size).toBe(WARMUP + CYCLES * PER_CYCLE);

    const saved = JSON.parse(await readFile(path.join(report.workDir, "run.json"), "utf8")) as {
      routes: Array<{ method?: string }>;
    };
    expect(saved.routes[0]?.method).toBe("POST");
  }, 180_000);

  // The abandon phase writes its requests on a raw socket. Without the body
  // and its length there, the handler would be measured parsing nothing.
  it("sends the same POST when the clients hang up mid-response", async () => {
    const app = await postOnlyApp({
      requests: { "/api/items": { method: "POST", body: '{"name":"k-{n%7}"}' } },
      abandonAfterMs: 4,
    });
    const report = await runMeasurement({
      appDir: app.appDir,
      bootstrapPath: path.join(rootDir, "dist", "bootstrap.js"),
      outputDir: await mkdtemp(path.join(tmpdir(), "next-leak-e2e-post-out-")),
      warmupRequests: WARMUP,
      loadRequests: PER_CYCLE,
      connections: 10,
      cycles: CYCLES,
      idleMs: 300,
      resolveInconclusive: false,
    });

    const route = report.routes[0];
    if (route?.status !== "measured") {
      throw new Error(`the route should be measured: ${JSON.stringify(report.routes)}`);
    }
    expect(route.method).toBe("POST");
    for (const outcome of route.loadOutcomes) {
      expect(outcome.sent).toBe(PER_CYCLE);
      // The handler answers in two parts 15 ms apart and the cut comes 4 ms
      // after the first: the requests were parsed, answered, and then left.
      expect(outcome.abandonedMidStream).toBeGreaterThan(PER_CYCLE / 2);
      expect(outcome.errors).toBe(0);
    }

    const received = await app.received();
    expect(received).toHaveLength(PROBES + WARMUP + CYCLES * PER_CYCLE);
    for (const request of received) {
      expect(request.method).toBe("POST");
      expect(request.url).toBe("/api/items");
      expect(request.contentType).toBe("application/json");
      expect(request.contentLength).toBe("14");
    }
    // The last cycle came off the raw socket, and cycled through all seven.
    const lastCycle = received.slice(-PER_CYCLE).map((request) => request.body);
    expect([...new Set(lastCycle)].sort()).toEqual(
      Array.from({ length: 7 }, (_, index) => `{"name":"k-${index}"}`)
    );
  }, 180_000);
});
