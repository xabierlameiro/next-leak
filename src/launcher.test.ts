import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { launchInstrumented, type LaunchedApp } from "./launcher.js";

const rootDir = fileURLToPath(new URL("..", import.meta.url));
const bootstrapPath = path.join(rootDir, "dist", "bootstrap.js");
const fakeServer = fileURLToPath(new URL("./__fixtures__/fake-standalone-server.js", import.meta.url));
const hangingServer = fileURLToPath(
  new URL("./__fixtures__/hangs-without-listening.js", import.meta.url)
);
const hostileRootServer = fileURLToPath(
  new URL("./__fixtures__/hostile-root-server.js", import.meta.url)
);
const postOnlyServer = fileURLToPath(new URL("./__fixtures__/post-only-server.js", import.meta.url));
const fakeNextDev = fileURLToPath(new URL("./__fixtures__/fake-next-dev.js", import.meta.url));
const dropsConnectionsServer = fileURLToPath(
  new URL("./__fixtures__/accepts-then-drops-server.js", import.meta.url)
);

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("no port"));
        return;
      }
      server.close(() => resolve(address.port));
    });
  });
}

/**
 * Launches on a port that was free a moment ago, and tries another when a
 * different test file took it in between: the suite runs its files in
 * parallel, and "the port was taken by another process while starting" failed
 * a run that had nothing to do with the launcher.
 */
async function launchOnFreePort(
  options: Omit<Parameters<typeof launchInstrumented>[0], "appPort">,
  attempts = 3
): Promise<LaunchedApp> {
  try {
    return await launchInstrumented({ ...options, appPort: await freePort() });
  } catch (cause) {
    if (attempts > 1 && String(cause).includes("the port was taken")) {
      return launchOnFreePort(options, attempts - 1);
    }
    throw cause;
  }
}

let app: LaunchedApp | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe("launchInstrumented", () => {
  // #74: the probe asked for `/` and followed its redirects, so an app whose
  // root bounces between locales — while the measured route serves fine —
  // spent the whole budget being called dead.
  it("waits on the route being measured, not on the root", async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), "next-leak-ready-path-"));
    app = await launchOnFreePort({
      serverPath: hostileRootServer,
      workDir,
      bootstrapPath,
      readyPath: "/en/subscription",
      readyTimeoutMs: 5000,
    });

    const response = await fetch(`http://127.0.0.1:${app.appPort}/en/subscription`);
    expect(((await response.json()) as { ok: boolean }).ok).toBe(true);
  }, 20_000);

  // The probe reaches the app once, before the baseline. Sent as a GET to a
  // route measured with POST, that one request runs a handler the run is not
  // about — or, on a handler with no GET, starts the measurement on a 405.
  it("asks the readiness probe with the method and body the route is measured with", async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), "next-leak-ready-post-"));
    const log = path.join(workDir, "requests.jsonl");
    app = await launchOnFreePort({
      serverPath: postOnlyServer,
      workDir,
      bootstrapPath,
      readyPath: "/api/items",
      readyRequest: {
        method: "POST",
        body: '{"name":"x-0"}',
        headers: { "content-type": "application/json" },
      },
      readyTimeoutMs: 5000,
      env: { REQUEST_LOG: log },
    });

    expect((await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as unknown)).toEqual([
      {
        method: "POST",
        url: "/api/items",
        contentType: "application/json",
        contentLength: "14",
        body: '{"name":"x-0"}',
      },
    ]);
  }, 20_000);

  it("keeps the readiness probe a GET when the route is measured with one", async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), "next-leak-ready-get-"));
    const log = path.join(workDir, "requests.jsonl");
    app = await launchOnFreePort({
      serverPath: postOnlyServer,
      workDir,
      bootstrapPath,
      readyPath: "/api/items",
      readyTimeoutMs: 5000,
      env: { REQUEST_LOG: log },
    });

    expect((await readFile(log, "utf8")).trim().split("\n").map((line) => JSON.parse(line) as unknown)).toEqual([
      { method: "GET", url: "/api/items", body: "" },
    ]);
  }, 20_000);

  // The same run, judged the old way: a redirect loop on `/` is not a closed
  // port, and treating it as one is what withdrew a healthy route.
  it("does not mistake a failing root for a port nobody opened", async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), "next-leak-ready-root-"));
    app = await launchOnFreePort({
      serverPath: hostileRootServer,
      workDir,
      bootstrapPath,
      readyTimeoutMs: 5000,
    });

    expect(app.pid).toBeGreaterThan(0);
  }, 20_000);

  // A proxy whose upstream is down accepts the connection and drops it. The
  // port is open; whatever happens next is the load phase's to report.
  it("treats a dropped connection as an app that is up", async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), "next-leak-ready-drop-"));
    app = await launchOnFreePort({
      serverPath: dropsConnectionsServer,
      workDir,
      bootstrapPath,
      readyTimeoutMs: 5000,
    });

    expect(app.pid).toBeGreaterThan(0);
  }, 20_000);

  // A boot that hangs instead of dying keeps the process alive, so the exit
  // path that prints stderr never runs. The user was left with a port number
  // and no reason (#71); the reason was in the buffer the whole time.
  it("reports what a hung startup wrote to stderr instead of only the port", async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), "next-leak-hang-"));
    const port = await freePort();
    await expect(
      launchInstrumented({
        serverPath: hangingServer,
        workDir,
        appPort: port,
        bootstrapPath,
        readyTimeoutMs: 1500,
      })
    ).rejects.toThrow(/DATABASE_URL is not set/);
  }, 20_000);

  it("boots the server with a working control channel, then tears it down", async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), "next-leak-launch-"));
    app = await launchOnFreePort({
      serverPath: fakeServer,
      workDir,
      bootstrapPath,
    });

    const appResponse = await fetch(`http://127.0.0.1:${app.appPort}/`);
    expect(((await appResponse.json()) as { ok: boolean }).ok).toBe(true);

    // GC really is exposed in the child (--expose-gc).
    const gc = await fetch(`http://127.0.0.1:${app.controlPort}/gc`, {
      headers: { "x-next-leak-token": app.controlToken },
    });
    const gcBody = (await gc.json()) as { gcExposed: boolean; heapUsed: number };

    // And it answers only to the launcher that started it.
    const stranger = await fetch(`http://127.0.0.1:${app.controlPort}/gc`);
    expect(stranger.status).toBe(403);
    expect(app.controlToken).toMatch(/^[0-9a-f]{64}$/);
    expect(gcBody.gcExposed).toBe(true);
    expect(gcBody.heapUsed).toBeGreaterThan(0);

    // A real heap snapshot lands in the work dir.
    const snapshot = await fetch(`http://127.0.0.1:${app.controlPort}/snapshot?name=probe`, {
      headers: { "x-next-leak-token": app.controlToken },
    });
    const snapshotBody = (await snapshot.json()) as { file: string };
    expect(snapshotBody.file).toBe(path.join(workDir, "probe.heapsnapshot"));
    const stats = await stat(snapshotBody.file);
    expect(stats.size).toBeGreaterThan(100_000);

    const port = app.appPort;
    await app.close();
    app = undefined;
    await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow();
  }, 30_000);

  it("keeps both ends of a long fatal dump, so the FATAL line survives the frames", async () => {
    // The field case: a real V8 OOM dump is >8 KB with its one load-bearing
    // line at the top and ~75 native frames after it. A tail-only window
    // reported an anonymous C++ stack; the head must survive.
    const workDir = await mkdtemp(path.join(tmpdir(), "next-leak-dump-"));
    const dumpServer = path.join(workDir, "dumping-server.js");
    const frames = Array.from(
      { length: 80 },
      (_, index) => `${index + 1}: 0xdeadbeef${index} node::SomeNativeFrame::Invoke(v8::FunctionCallbackInfo<v8::Value> const&) [libnode.dylib]`
    ).join("\n");
    await writeFile(
      dumpServer,
      `process.stderr.write("FATAL ERROR: Ineffective mark-compacts near heap limit Allocation failed - JavaScript heap out of memory\\n");
` +
        `process.stderr.write(${JSON.stringify(frames)});
` +
        `process.exit(134);
`
    );

    const failure = await launchOnFreePort({
      serverPath: dumpServer,
      workDir,
      bootstrapPath,
      readyTimeoutMs: 10_000,
    }).catch((cause: Error) => cause);

    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    // Head: the line that names the failure. Tail: the last frames. Marker:
    // proof the window really joined two ends instead of keeping one.
    expect(message).toContain("FATAL ERROR: Ineffective mark-compacts");
    expect(message).toContain("[...]");
    expect(message).toContain("80: 0xdeadbeef79");
  }, 30_000);

  it("fails with the child's stderr when the server crashes on boot", async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), "next-leak-launch-"));
    await expect(
      launchInstrumented({
        serverPath: path.join(workDir, "does-not-exist.js"),
        workDir,
        appPort: await freePort(),
        bootstrapPath,
      })
    ).rejects.toMatchObject({ name: "LaunchError" });
  }, 30_000);
});

// `next dev` forks the process that renders and copies NODE_OPTIONS into it,
// so both load the bootstrap. Measured on 16.4.6: the CLI held 15 MB of heap,
// the fork rendering every request 65 MB.
describe("launching a dev server", () => {
  const alive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("measures the fork that renders, never the process it started", async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), "next-leak-dev-launch-"));
    app = await launchOnFreePort({
      serverPath: fakeNextDev,
      workDir,
      bootstrapPath,
      readyTimeoutMs: 10_000,
      dev: { appDir: workDir },
    });

    const response = await fetch(`http://127.0.0.1:${app.controlPort}/gc`, {
      headers: { "x-next-leak-token": app.controlToken },
    });
    const sample = (await response.json()) as { pid: number; ppid: number };
    expect(sample.pid).not.toBe(app.pid);
    expect(sample.ppid).toBe(app.pid);
  }, 30_000);

  it("takes the fork down with the process it started", async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), "next-leak-dev-close-"));
    const launched = await launchOnFreePort({
      serverPath: fakeNextDev,
      workDir,
      bootstrapPath,
      readyTimeoutMs: 10_000,
      dev: { appDir: workDir },
    });
    const response = await fetch(`http://127.0.0.1:${launched.controlPort}/gc`, {
      headers: { "x-next-leak-token": launched.controlToken },
    });
    const { pid: renderer } = (await response.json()) as { pid: number };

    await launched.close();
    // The group is signalled before close resolves; give the kernel a moment.
    for (let attempt = 0; attempt < 50 && alive(renderer); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    expect(alive(renderer)).toBe(false);
  }, 30_000);

  it("takes the fork down when the process it started dies on its own", async () => {
    const workDir = await mkdtemp(path.join(tmpdir(), "next-leak-dev-dies-"));
    const launched = await launchOnFreePort({
      serverPath: fakeNextDev,
      workDir,
      bootstrapPath,
      readyTimeoutMs: 10_000,
      dev: { appDir: workDir },
    });
    const response = await fetch(`http://127.0.0.1:${launched.controlPort}/gc`, {
      headers: { "x-next-leak-token": launched.controlToken },
    });
    const { pid: renderer } = (await response.json()) as { pid: number };

    process.kill(launched.pid, "SIGKILL");
    for (let attempt = 0; attempt < 50 && alive(renderer); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await launched.close();

    expect(alive(renderer)).toBe(false);
  }, 30_000);
});
