import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import * as z from "zod/mini";
import "./zod-messages.js";
import { CONTROL_TOKEN_HEADER } from "./control-server.js";
import { watchOomKills } from "./oom-kill.js";

const controlFileSchema = z.object({ port: z.number(), pid: z.number() });

/**
 * Old-space cap for measured processes, when the caller does not pick one.
 *
 * Small on purpose: a leak that would take a production container an hour to
 * kill reaches a 512 MB ceiling in minutes. It is a default, not a constant —
 * an app whose legitimate working set is larger cannot be measured under it,
 * so `--max-old-space` exists and the chosen value is recorded in `run.json`.
 */
export const DEFAULT_MAX_OLD_SPACE_MB = 512;

/**
 * How long each startup wait gets before the route is called failed.
 *
 * It was 15 s, shared between waiting for the control channel and waiting for
 * the app to listen — so a slow channel spent the app's budget too. Both
 * numbers were also invisible: a real app that needs longer to boot than the
 * tool was willing to wait had no way to say so, and got
 * `timed out waiting for app` on every route (#71). 60 s is what a cold
 * standalone bundle of a couple of thousand modules takes on a laptop with
 * a busy disk, with room to spare; `--ready-timeout` moves it.
 */
export const DEFAULT_READY_TIMEOUT_MS = 60_000;

export type LaunchOptions = {
  /** Absolute path to the standalone `server.js` (or any PORT/HOSTNAME-honoring server). */
  serverPath: string;
  /** Directory for `control.json` and heap snapshots (`NEXT_LEAK_DIR`). */
  workDir: string;
  /** Port the measured app should listen on. */
  appPort: number;
  /** Path to the built bootstrap module loaded with `--import`. */
  bootstrapPath: string;
  /** Node binary the server runs on. Default: the one running next-leak. */
  nodePath?: string;
  /**
   * Run `next dev` instead of a standalone server: `serverPath` is then the
   * app's Next CLI entry, started in `appDir`. Next forks the process that
   * renders and copies `NODE_OPTIONS` into it, so the instrumentation goes
   * there, and both processes open a channel.
   */
  dev?: { appDir: string; args?: readonly string[] };
  /** Directory the server starts in. Default: the one `serverPath` is in. */
  cwd?: string;
  hostname?: string;
  /**
   * Path the readiness probe asks for. Defaults to `/`, but a run should pass
   * the route it is about to measure: an app can serve that route perfectly
   * and still fail on `/` — an i18n redirect, an auth wall, a rewrite — and
   * the wait would then be judging a page nobody asked about (#74).
   */
  readyPath?: string;
  /**
   * How the readiness probe asks, for a route measured with another method
   * than GET. The probe reaches the app once, and that one request should run
   * the handler the load is about to run, with a body it can read: a GET
   * would execute a handler the run never measures, before the baseline.
   */
  readyRequest?: { method?: string; body?: string; headers?: Record<string, string> };
  maxOldSpaceMb?: number;
  /**
   * Budget for each of the two waits below, not for the pair. Default:
   * `DEFAULT_READY_TIMEOUT_MS`.
   */
  readyTimeoutMs?: number;
  env?: Record<string, string>;
};

export type LaunchedApp = {
  pid: number;
  appPort: number;
  controlPort: number;
  /** Secret the control channel expects on every request; generated per launch. */
  controlToken: string;
  /**
   * Why the measured process is gone, or null while it is alive. Without it
   * a child that died mid-run surfaces as "fetch failed", which reads like a
   * bug in the tool and hides the finding — most often that the app blew
   * through the heap limit the run configured.
   *
   * `heapExhausted` separates that one death from every other, because it is
   * the only one the run is allowed to call a verdict rather than a failure.
   */
  explainExit: () => Promise<RuntimeDeath | null>;
  /** What the process has written to stderr so far, bounded to a window from each end. */
  stderr?: () => string;
  /** SIGTERM, then SIGKILL after a grace period. Resolves when the child exited. */
  close: () => Promise<void>;
};

/**
 * How the measured process died. `heapExhausted` is the one death that is a
 * measurement: the app did not fit in the limit the run gave it, which is the
 * finding the tool exists to produce. Every other death is a failure.
 */
export type RuntimeDeath = {
  reason: string;
  heapExhausted: boolean;
  /**
   * The kernel's out-of-memory killer ended it: memory outside the V8 heap,
   * which --max-old-space-size does not bound, outgrew the machine or the
   * container. A finding too, for the same reason as heap exhaustion.
   */
  memoryExhausted: boolean;
};

export class LaunchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LaunchError";
  }
}

const activeChildren = new Set<ChildProcess>();

/**
 * Characters of stderr kept from each end of the stream. 4096 comfortably
 * holds a fatal header (GC trace + FATAL line) on one side and the last
 * frames plus any explanatory epilogue on the other.
 */
const STDERR_WINDOW = 4096;

/** Interrupt safety: no measured-app process may outlive the CLI. */
export function killActiveChildren(): void {
  for (const child of activeChildren) {
    stop(child, "SIGKILL", devServers.has(child));
  }
}

/** Measured processes, each leading its own group, which has to go with it. */
const devServers = new WeakSet<ChildProcess>();

/**
 * Puts a process this tool spawned under the same interrupt safety as a
 * measured app — a build launched by `next-leak build` must not outlive a
 * Ctrl+C either.
 */
export function registerChild(child: ChildProcess): void {
  activeChildren.add(child);
  child.once("exit", () => activeChildren.delete(child));
}

export function unregisterChild(child: ChildProcess): void {
  activeChildren.delete(child);
}

/**
 * Turns a stack dump into a sentence when the cause is recognisable. Seen in
 * the wild: a webpack `output: standalone` build that ships without
 * `@swc/helpers`, which fails identically when started by hand — the tool is
 * the messenger, and should say so instead of printing 20 lines of trace.
 */
/** What a startup failure says when the port was no longer free. */
export const PORT_TAKEN = "the port was taken by another process while starting.";

export function explainStartupFailure(stderr: string): string {
  const missingModule = /Cannot find module '([^']+)'/.exec(stderr);
  if (missingModule !== null) {
    return (
      `the standalone build is missing a dependency (${missingModule[1]}). ` +
      `This is a build problem, not a measurement one: \`node .next/standalone/server.js\` ` +
      `fails the same way on its own. Rebuild, or copy the missing package into ` +
      `.next/standalone/node_modules.`
    );
  }
  if (/EADDRINUSE/.test(stderr)) {
    return PORT_TAKEN;
  }
  return `stderr:\n${stderr}`;
}

/**
 * Same idea as `explainStartupFailure`, for a process that died *during* a
 * run. Heap exhaustion is the one death this tool can name outright, and it
 * is a finding rather than an accident: the app did not fit in the limit the
 * run gave it.
 */
/**
 * Whether a stderr window carries V8's own fatal heap message. The build path
 * asks the same question of build output in `build-verdict.ts`; the two are
 * deliberately not shared yet, because `launcher` importing the build verdict
 * would couple the runtime path to it for one regex.
 */
export function stderrShowsHeapExhaustion(stderr: string): boolean {
  return /heap out of memory|Reached heap limit|Ineffective mark-compacts/i.test(stderr);
}

export function explainRuntimeFailure(stderr: string, maxOldSpaceMb: number): string {
  if (stderrShowsHeapExhaustion(stderr)) {
    return (
      `the measured process ran out of heap and was killed by V8 mid-run ` +
      `(limit in force: --max-old-space-size=${maxOldSpaceMb} MB). That is the ` +
      `measurement: this route does not fit in ${maxOldSpaceMb} MB under this load. ` +
      `Raise it with --max-old-space <mb> to match your deployment, or lower ` +
      `--requests/--connections to measure a lighter regime.`
    );
  }
  return `the measured process exited mid-run. ${explainStartupFailure(stderr)}`;
}

/** A process the kernel's out-of-memory killer ended, in one sentence a reader can act on. */
export function explainMemoryKill(maxOldSpaceMb: number): string {
  return (
    `the measured process was killed by the system's out-of-memory killer mid-run ` +
    `(its memory cgroup recorded the kill). That is the measurement: under this load ` +
    `it outgrew the memory this machine or container allows, outside the V8 heap — ` +
    `--max-old-space-size=${maxOldSpaceMb} MB does not bound Buffers or native memory. ` +
    `Lower --requests/--connections to measure a lighter regime.`
  );
}

/**
 * What to say when the process is alive and answering on its control channel,
 * but never opened the app port. The old message named the port and stopped
 * there, which reads like the tool failed to connect to something that was
 * running. The process is up: what did not happen is the listen.
 */
export function appNeverListened(
  hostname: string,
  port: number,
  budgetMs: number,
  stderr: string,
  lastFailure: string | undefined = undefined
): string {
  // Naming the refusal is what keeps this message honest: it is the evidence
  // that nothing was there, rather than an inference from a probe that failed
  // for reasons of its own.
  const refused = lastFailure === undefined ? "" : ` (${lastFailure})`;
  const head =
    `app on ${hostname}:${port} — the process started and answered on its control ` +
    `channel, but never accepted a connection${refused} within ${Math.round(budgetMs / 1000)}s`;
  // The app usually said why, on a stream this process has been buffering all
  // along. It was only ever printed when the child exited, so a boot that hung
  // instead of dying — the exact case this message covers — threw the
  // explanation away and left the user with a port number (#71).
  if (stderr.trim() !== "") {
    return `${head}. It wrote this while starting:\n${stderr.trim()}`;
  }
  return (
    `${head}, and wrote nothing to stderr. An app that boots slower than that ` +
    `needs a larger budget: --ready-timeout <seconds>. Otherwise it is hanging ` +
    `during startup — starting the same server.js by hand, with PORT set, hangs ` +
    `the same way and can be interrupted to see where`
  );
}

/**
 * Connection errors that mean nothing accepted the connection. Everything
 * else — a destroyed socket, a reset, a redirect loop, a proxy whose upstream
 * is down — happens *after* the TCP handshake, and so is proof the port was
 * open.
 *
 * The distinction is the whole point. The probe used to `catch {}` every
 * failure into "not listening yet", which is true for exactly one of these
 * cases and a lie for the rest: #74 was an app serving its measured route
 * while the tool spent 60 s reporting that it never listened.
 */
const NOT_LISTENING_CODES = new Set([
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
]);

/**
 * `fetch` rejects with a bare `TypeError: fetch failed`; what happened is one
 * level down, and not always as a `code` — a redirect loop arrives as a
 * message with none.
 */
export function probeFailure(cause: unknown): string {
  const inner = (cause as { cause?: unknown })?.cause;
  const code = (inner as { code?: unknown })?.code;
  if (typeof code === "string") {
    return code;
  }
  const message = (inner as { message?: unknown })?.message;
  if (typeof message === "string" && message !== "") {
    return message;
  }
  return cause instanceof Error ? cause.message : String(cause);
}

/** Whether a probe failure means the port is not open yet. */
export function meansNotListening(failure: string): boolean {
  return NOT_LISTENING_CODES.has(failure);
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * `describe` is called at the moment of the timeout, not before it: what the
 * failure should say can depend on what the process did while being waited on.
 */
async function pollUntil<T>(
  deadline: number,
  describe: () => string,
  probe: () => Promise<T | undefined>,
  failed: () => string | undefined
): Promise<T> {
  for (;;) {
    const failure = failed();
    if (failure !== undefined) {
      throw new LaunchError(failure);
    }
    const result = await probe();
    if (result !== undefined) {
      return result;
    }
    if (Date.now() > deadline) {
      throw new LaunchError(`timed out waiting for ${describe()}`);
    }
    await sleep(100);
  }
}

type SpawnSpec = {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
};

/** The process to start: a standalone `server.js`, or the app's `next dev`. */
export function spawnSpec(
  options: LaunchOptions,
  hostname: string,
  controlToken: string
): SpawnSpec {
  const instrumentation = [
    "--expose-gc",
    `--max-old-space-size=${options.maxOldSpaceMb ?? DEFAULT_MAX_OLD_SPACE_MB}`,
    "--import",
    pathToFileURL(options.bootstrapPath).href,
  ];
  const channel = { NEXT_LEAK_DIR: options.workDir, NEXT_LEAK_TOKEN: controlToken };
  const command = options.nodePath ?? process.execPath;
  if (options.dev !== undefined) {
    // Through NODE_OPTIONS, which Next copies into the fork that renders. The
    // heap cap has to travel there too: without one, Next gives the fork half
    // of the machine's memory.
    const inherited = options.env?.["NODE_OPTIONS"] ?? process.env["NODE_OPTIONS"] ?? "";
    return {
      command,
      args: [options.serverPath, "dev", "-p", String(options.appPort), "-H", hostname, ...(options.dev.args ?? [])],
      cwd: options.dev.appDir,
      env: {
        ...process.env,
        ...options.env,
        NODE_OPTIONS: `${inherited} ${instrumentation.join(" ")}`.trim(),
        ...channel,
      },
    };
  }
  return {
    command,
    args: [...instrumentation, options.serverPath],
    cwd: options.cwd ?? path.dirname(options.serverPath),
    env: {
      ...process.env,
      ...options.env,
      NODE_ENV: "production",
      PORT: String(options.appPort),
      HOSTNAME: hostname,
      ...channel,
    },
  };
}

/**
 * Whether a control channel belongs to the process to measure.
 *
 * A standalone server measures whichever of its processes answers. A dev server
 * never measures the process the launcher spawned: that is the `next dev` CLI,
 * which renders nothing. On 16.4.6 it held 15 MB of heap while the fork
 * rendering every request held 65 MB, and the first channel to answer could be
 * either.
 */
export function isMeasuredChannel(
  channelPid: number,
  spawnedPid: number | undefined,
  dev: boolean
): boolean {
  return !dev || channelPid !== spawnedPid;
}

/**
 * Spawns the measured server in a fresh child process with GC exposed and the
 * control-channel bootstrap preloaded, and waits until both the app port and
 * the control channel respond.
 */
export async function launchInstrumented(options: LaunchOptions): Promise<LaunchedApp> {
  const hostname = options.hostname ?? "127.0.0.1";
  const readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
  // Handed over in the environment and never written next to the port: the
  // control file is readable by anyone who can list the work directory.
  const controlToken = randomBytes(32).toString("hex");

  const spec = spawnSpec(options, hostname, controlToken);
  const child: ChildProcess = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: spec.env,
    stdio: ["ignore", "ignore", "pipe"],
    // The measured app runs in its own process group so stopping it reaches
    // any fork it starts, not just the process this tool spawned. Measured:
    // after Ctrl-C of a run started through `npm exec`, which did not forward
    // the signal, 3 `next-server` processes of 155-500 MB were left behind.
    detached: true,
  });

  // Head AND tail, not tail alone. A real V8 fatal dump puts its one
  // load-bearing line ("FATAL ERROR: ... heap out of memory") ahead of ~75
  // native stack frames, several thousand characters before the end — a
  // tail-only window showed an anonymous C++ stack and the OOM recognition
  // below never fired. Found measuring the vercel/next.js#89091 repro, whose
  // measured process died at the cap and was reported as a generic exit.
  let stderrHead = "";
  let stderrTailBuffer = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    const text = chunk.toString();
    if (stderrHead.length < STDERR_WINDOW) {
      stderrHead = (stderrHead + text).slice(0, STDERR_WINDOW);
    }
    stderrTailBuffer = (stderrTailBuffer + text).slice(-STDERR_WINDOW);
  });
  const stderrWindow = (): string =>
    stderrHead === stderrTailBuffer || stderrTailBuffer === ""
      ? stderrHead
      : `${stderrHead}\n[...]\n${stderrTailBuffer}`;
  let exited = false;
  activeChildren.add(child);
  devServers.add(child);
  // Read before the load starts: an OOM kill shows as this count rising.
  const killedForMemory = child.pid === undefined ? () => false : watchOomKills(child.pid);
  let exitSignal: NodeJS.Signals | null = null;
  child.once("exit", (_code, signal) => {
    exited = true;
    exitSignal = signal;
    activeChildren.delete(child);
    // What it started can outlive it, whether it was stopped or died on its
    // own; its process group cannot.
    stop(child, "SIGKILL", true);
  });
  const failed = (): string | undefined =>
    exited ? `server exited before becoming ready. ${explainStartupFailure(stderrWindow())}` : undefined;

  try {
    const controlPort = await pollUntil(
      Date.now() + readyTimeoutMs,
      () => `control channel in ${options.workDir}`,
      // Several processes may announce a channel (clustered servers); accept
      // the first one that actually answers instead of trusting a filename.
      async () => {
        let entries: string[];
        try {
          entries = (await readdir(options.workDir)).filter(
            (entry) => entry.startsWith("control-") && entry.endsWith(".json")
          );
        } catch {
          return undefined;
        }
        for (const entry of entries) {
          try {
            const parsed = controlFileSchema.parse(
              JSON.parse(await readFile(path.join(options.workDir, entry), "utf8"))
            );
            if (!isMeasuredChannel(parsed.pid, child.pid, options.dev !== undefined)) {
              continue;
            }
            const response = await fetch(`http://127.0.0.1:${parsed.port}/gc`, {
              headers: { [CONTROL_TOKEN_HEADER]: controlToken },
            });
            if (response.ok) {
              return parsed.port;
            }
          } catch {
            continue;
          }
        }
        return undefined;
      },
      failed
    );

    // Its own budget, started here. The control channel comes up when the
    // bootstrap is imported, which is before the app has loaded a single
    // module of its own — so the time the channel took says nothing about
    // how long the app needs, and must not be deducted from it.
    // GET, not HEAD, and the route the run is about to measure rather than
    // `/`: the probe should ask for what the load will ask for, which is also
    // why a route measured with another method is probed with it. `redirect:
    // "manual"` because a 307 is already an answer — following it can leave
    // the wait chasing a locale loop that has nothing to do with readiness.
    let lastFailure: string | undefined;
    await pollUntil(
      Date.now() + readyTimeoutMs,
      () => appNeverListened(hostname, options.appPort, readyTimeoutMs, stderrWindow(), lastFailure),
      async () => {
        const url = `http://${hostname}:${options.appPort}${options.readyPath ?? "/"}`;
        try {
          const response = await fetch(url, { method: "GET", redirect: "manual", ...options.readyRequest });
          await response.body?.cancel();
          return true;
        } catch (cause) {
          const failure = probeFailure(cause);
          lastFailure = failure;
          // Only a refused connection means "not up yet". Anything else was
          // answered by something, so the app is listening — whatever it did
          // afterwards is the load phase's problem to report, not a reason to
          // call the route failed before measuring it.
          return meansNotListening(failure) ? undefined : true;
        }
      },
      failed
    );

    return {
      pid: child.pid ?? -1,
      appPort: options.appPort,
      controlPort,
      controlToken,
      explainExit: async () => {
        // The request that failed can fail before Node reports the exit: a
        // SIGKILL refuses the connection at once, and the exit event follows.
        if (!exited) {
          await waitForExit(child, EXIT_GRACE_MS);
        }
        if (!exited) {
          return null;
        }
        const stderr = stderrWindow();
        const heapExhausted = stderrShowsHeapExhaustion(stderr);
        const memoryExhausted = !heapExhausted && killedForMemory(exitSignal);
        return {
          reason: memoryExhausted
            ? explainMemoryKill(options.maxOldSpaceMb ?? DEFAULT_MAX_OLD_SPACE_MB)
            : explainRuntimeFailure(stderr, options.maxOldSpaceMb ?? DEFAULT_MAX_OLD_SPACE_MB),
          heapExhausted,
          memoryExhausted,
        };
      },
      stderr: stderrWindow,
      close: async () => {
        if (exited) {
          return;
        }
        const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
        stop(child, "SIGTERM", true);
        const killTimer = setTimeout(() => stop(child, "SIGKILL", true), 3000);
        await gone;
        clearTimeout(killTimer);
      },
    };
  } catch (cause) {
    stop(child, "SIGKILL", true);
    throw cause;
  }
}

/**
 * How long a failed call waits for the measured process's exit to be
 * reported before calling it alive. #97938's 16.3.0 on Node 22, killed by the
 * OOM killer, refused /gc before its exit event arrived.
 */
const EXIT_GRACE_MS = 2000;

/** Resolves when the child exits or the wait runs out, whichever comes first. */
export function waitForExit(child: ChildProcess, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timer);
      child.off("exit", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    child.once("exit", done);
  });
}

/** Signals the measured process, or its whole group when it is a dev server. */
function stop(child: ChildProcess, signal: NodeJS.Signals, group: boolean): void {
  if (group && child.pid !== undefined) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // The group is already gone; fall through to the process itself.
    }
  }
  child.kill(signal);
}
