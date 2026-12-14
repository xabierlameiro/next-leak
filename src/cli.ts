#!/usr/bin/env node
import { runNodeBisect } from "./bisect-node.js";
import { snapshotNotice, snapshotsLeft } from "./snapshot-retention.js";
import { formatBisect, runBisect, type BisectReport } from "./bisect-run.js";
import { budgetMinutesFor, measurementOptionsFrom, selfCheckOptionsFrom } from "./cli-run-options.js";
import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { constants as osConstants } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { attributeBuildCapture } from "./build-attribution.js";
import { formatBuildReport } from "./build-report.js";
import { runBuildMeasurement } from "./build-run.js";
import { discardPendingSnapshotsSync } from "./build-snapshot.js";
import { validateDevTarget } from "./dev-target.js";
import { helpText, parseCliArgs, type CliBisectOptions, type ParsedCli } from "./cli-args.js";
import { checkRuntime } from "./guards.js";
import { NodeBinaryError, resolveNodeBinaries, type NodeBinary } from "./node-binaries.js";
import { runSelfCheck } from "./self-check.js";
import { killActiveChildren } from "./launcher.js";
import { baseFromFile, compareWithFile, comparisonLines } from "./compare.js";
import { formatMarkdown } from "./markdown-report.js";
import { FAIL_ON_EXIT_CODE, failOnMatches, failOnSummary, onlyRegressions } from "./fail-on.js";
import { formatReport } from "./report.js";
import { formatAnalyze, runAnalyze } from "./analyze.js";
import { isDevMode, runDevMode } from "./dev-modes.js";
import { SnapshotError } from "./heap-diff.js";
import { RouteConfigError } from "./route-config.js";
import { discoverPagesRoutes, discoverRoutes } from "./manifests.js";
import { renderConfigSkeleton, writtenConfigNote } from "./route-guidance.js";
import { runMeasurement, freePort } from "./runner.js";
import { TargetError, validateTarget } from "./target.js";
import { terminalSafe } from "./terminal-text.js";

const require = createRequire(import.meta.url);
const { version } = require("../package.json") as { version: string };

const INTERRUPT_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;

const HEADROOM_SENTINEL = "NEXT_LEAK_WITH_HEADROOM";
const HEADROOM_MB = 8192;

function hasHeapHeadroom(): boolean {
  return (
    process.execArgv.some((argument) => argument.includes("--max-old-space-size")) ||
    (process.env.NODE_OPTIONS ?? "").includes("--max-old-space-size") ||
    process.env[HEADROOM_SENTINEL] === "1"
  );
}

/**
 * Diffing large heap snapshots needs more old-space than Node's default.
 * Re-exec once with headroom; the sentinel prevents loops, and signals are
 * forwarded so Ctrl+C still reaches the real run.
 */
function reexecWithHeadroom(): void {
  const child = spawn(process.execPath, [`--max-old-space-size=${HEADROOM_MB}`, ...process.argv.slice(1)], {
    stdio: "inherit",
    env: { ...process.env, [HEADROOM_SENTINEL]: "1" },
  });
  for (const signalName of INTERRUPT_SIGNALS) {
    process.on(signalName, () => child.kill(signalName));
  }
  child.once("exit", (code, signal) => {
    process.exit(code ?? (signal === null ? 1 : 128 + (osConstants.signals[signal] ?? 0)));
  });
}

/**
 * First Ctrl+C aborts gracefully (partial run.json survives); the second
 * exits hard for the case where teardown itself is stuck.
 */
function installInterruptHandlers(): AbortController {
  const aborter = new AbortController();
  let interrupts = 0;
  // A launched app must die with the tool, whichever way the tool is asked to
  // stop: a closed terminal sends SIGHUP, and `npm exec` does not forward
  // Ctrl-C. The exit hook is the last point that can still signal them.
  process.once("exit", killActiveChildren);
  for (const signalName of INTERRUPT_SIGNALS) {
    process.on(signalName, () => {
      interrupts += 1;
      if (interrupts > 1) {
        // A build capture may have left a snapshot in the project; this is the
        // last point where anything can remove it.
        discardPendingSnapshotsSync();
        process.exit(130);
      }
      console.error("\n· interrupted — stopping the measured process and saving what was measured to run.json");
      aborter.abort();
      killActiveChildren();
    });
  }
  return aborter;
}

/** Prints the outcome of non-run commands; true when main should stop here. */
function handleNonRunCommand(parsed: ParsedCli): boolean {
  if (parsed.kind === "version") {
    console.log(version);
    return true;
  }
  if (parsed.kind === "help") {
    console.log(helpText(version));
    process.exitCode = process.argv.length > 2 ? 0 : 1;
    return true;
  }
  if (parsed.kind === "error") {
    console.error(`error: ${parsed.message}`);
    process.exitCode = 1;
    return true;
  }
  // scan only reads files: the POSIX process control the guard protects is not involved.
  const guardFailure = parsed.kind === "scan" ? null : checkRuntime();
  if (guardFailure !== null) {
    console.error(`error: ${guardFailure}`);
    process.exitCode = 1;
    return true;
  }
  return false;
}

/**
 * A build measurement diffs at most one snapshot pair, and the parse limit
 * keeps that pair below a gigabyte of worker memory, so this needs far less
 * headroom than a route run. The memory that matters still belongs to the
 * build's own processes.
 */
async function runBuildCommand(
  appDir: string,
  outputDir: string | null,
  attribute: boolean
): Promise<void> {
  const aborter = installInterruptHandlers();
  const workDir = path.join(
    outputDir ?? path.join(appDir, ".next-leak"),
    new Date().toISOString().replace(/[:.]/g, "-")
  );
  await mkdir(workDir, { recursive: true });
  const result = await runBuildMeasurement({
    appDir,
    // Capture is opt-in because signalling a worker for a heap snapshot can
    // stall the build it is measuring. Observed on the #97464 reproduction:
    // the second signal landed and the worker sat frozen for fourteen minutes
    // with an empty snapshot file on disk, and on an earlier run for ninety.
    // A curve and a verdict are what this command promises; naming the objects
    // is worth asking for, not worth risking every run for.
    ...(attribute && { workDir }),
    signal: aborter.signal,
    onProgress: (message) => console.error(`· ${terminalSafe(message)}`),
  });
  const attribution = await attributeBuildCapture(result, appDir, (message) =>
    console.error(`· ${terminalSafe(message)}`)
  );
  console.log(formatBuildReport(result, attribution));
  if (aborter.signal.aborted) {
    process.exitCode = 130;
  }
}

/**
 * Writes the config for routes that cannot be measured without sample params.
 *
 * Refuses to overwrite: someone who already has a config has values in it that
 * this cannot reconstruct, and losing them to a convenience flag is worse than
 * printing the fragment and letting them merge it.
 */
async function writeConfigSkeleton(appDir: string, dev: boolean, server: string | null): Promise<void> {
  // A dev app has no build to read, and nothing prerendered to suggest values from.
  const target = dev
    ? { ...(await validateDevTarget(appDir)), prerender: undefined }
    : await validateTarget(appDir, server ?? undefined);
  const locales = "routes" in target ? target.routes?.i18n?.locales : undefined;
  const routes = [...discoverRoutes(target.appPaths), ...discoverPagesRoutes(target.pages, locales)]
    .filter((route) => route.dynamic && route.unaddressableReason === undefined)
    .map((route) => route.path);
  const skeleton = renderConfigSkeleton(routes, target.prerender);
  if (skeleton === null) {
    console.log("no route needs sample params — nothing to write");
    return;
  }
  const file = path.join(target.appDir, "next-leak.config.json");
  try {
    await writeFile(file, `${skeleton}\n`, { flag: "wx" });
  } catch {
    console.error(
      `error: ${file} already exists — not overwriting. The fragment that would ` +
        `measure the skipped routes:\n\n${skeleton}`
    );
    process.exitCode = 1;
    return;
  }
  console.log(`wrote ${file}`);
  console.log(writtenConfigNote(skeleton));
}

/** The search the options ask for: Next.js versions, or Node.js releases. */
async function searchFor(
  options: CliBisectOptions,
  signal: AbortSignal,
  nodeBinaries: NodeBinary[] | undefined
): Promise<BisectReport> {
  const shared = {
    appDir: path.resolve(options.appDir),
    bootstrapPath: fileURLToPath(new URL("./bootstrap.js", import.meta.url)),
    range: options.range,
    route: options.route,
    ...(options.output !== null && { outputDir: options.output }),
    signal,
    onProgress: (message: string): void => console.error(`· ${terminalSafe(message)}`),
  };
  if (options.subject === "node") {
    return runNodeBisect({ ...shared, measurement: measurementOptionsFrom(options) });
  }
  return runBisect({
    ...shared,
    canary: options.canary,
    listPullRequests: !options.noGithub,
    mode: options.mode,
    measurement: {
      ...measurementOptionsFrom(options),
      ...(nodeBinaries !== undefined && { nodeBinaries }),
    },
  });
}

async function runBisectCommand(options: CliBisectOptions): Promise<void> {
  const aborter = installInterruptHandlers();
  let nodeBinaries: NodeBinary[] | undefined;
  if (options.node !== null) {
    try {
      nodeBinaries = await resolveNodeBinaries(options.node);
    } catch (cause) {
      if (!(cause instanceof NodeBinaryError)) {
        throw cause;
      }
      console.error(`error: ${terminalSafe(cause.message)}`);
      process.exitCode = 1;
      return;
    }
  }
  const report = await searchFor(options, aborter.signal, nodeBinaries);
  console.log(formatBisect(report));
  // An answer, even "the range holds no change", is a success; a search that
  // could not judge an end, or was stopped, is not.
  if (report.outcome.kind === "interrupted" || report.canaryStage?.outcome.kind === "interrupted") {
    process.exitCode = 130;
  } else if (report.outcome.kind === "end-unjudged") {
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (handleNonRunCommand(parsed)) {
    return;
  }
  if (parsed.kind === "build") {
    await runBuildCommand(
      parsed.options.appDir,
      parsed.options.output,
      parsed.options.attributeBuild
    );
    return;
  }
  if (parsed.kind === "scan") {
    // Loaded on demand: the parser it bundles is not needed by any other command.
    const { runScan } = await import("./scan/command.js");
    const aborter = new AbortController();
    process.once("SIGINT", () => aborter.abort());
    const outcome = await runScan(parsed.options, aborter.signal);
    if (outcome.stdout !== "") process.stdout.write(outcome.stdout);
    if (outcome.stderr !== "") process.stderr.write(outcome.stderr);
    if (outcome.markdown !== undefined && parsed.options.markdown !== null) {
      await writeFile(parsed.options.markdown, outcome.markdown);
    }
    process.exitCode = outcome.exitCode;
    return;
  }
  if (parsed.kind === "analyze") {
    if (!hasHeapHeadroom()) {
      reexecWithHeadroom();
      return;
    }
    const result = await runAnalyze({
      ...parsed.options,
      onProgress: (message) => console.error(`· ${terminalSafe(message)}`),
    });
    console.log(parsed.options.json ? JSON.stringify(result, null, 2) : formatAnalyze(result));
    return;
  }
  if (parsed.kind === "bisect") {
    if (!hasHeapHeadroom()) {
      reexecWithHeadroom();
      return;
    }
    await runBisectCommand(parsed.options);
    return;
  }
  if (parsed.kind !== "run") {
    return;
  }
  if (parsed.options.writeConfig) {
    await writeConfigSkeleton(parsed.options.appDir, parsed.options.dev, parsed.options.server);
    return;
  }
  if (!hasHeapHeadroom()) {
    reexecWithHeadroom();
    return;
  }

  const aborter = installInterruptHandlers();

  const { options } = parsed;
  // The exact profile the real-app revalidation ran with (22 routes, zero
  // false positives): fast enough to finish over coffee. It matches the
  // default cycle count — what it trades away is traffic per cycle, so the
  // gate sits on its noise floor and the run is less sensitive to slow leaks.
  // Explicit flags override it, so `--quick --cycles 6` works.
  const bootstrapPath = fileURLToPath(new URL("./bootstrap.js", import.meta.url));

  let nodeBinaries: NodeBinary[] | undefined;
  if (options.node !== null) {
    try {
      nodeBinaries = await resolveNodeBinaries(options.node);
    } catch (cause) {
      if (!(cause instanceof NodeBinaryError)) {
        throw cause;
      }
      console.error(`error: ${terminalSafe(cause.message)}`);
      process.exitCode = 1;
      return;
    }
    console.error(
      `· measured server runs on Node ${nodeBinaries.map((binary) => binary.version).join(", ")}`
    );
  }

  if (isDevMode(options)) {
    const outcome = await runDevMode(options, {
      bootstrapPath,
      signal: aborter.signal,
      ...(nodeBinaries?.[0] !== undefined && { nodePath: nodeBinaries[0].path }),
      onProgress: (message) => console.error(`· ${terminalSafe(message)}`),
    });
    console.log(outcome.output);
    if (aborter.signal.aborted) {
      process.exitCode = 130;
    } else if (outcome.error !== null) {
      console.error(`error: ${outcome.error}`);
      process.exitCode = 1;
    }
    return;
  }

  // Run before the app, not after: a harness that cannot see its own planted
  // leak makes every verdict that follows worthless, and measuring the app
  // first would spend the time to produce them anyway.
  let harnessVerifiedAt: number | undefined;
  let harnessNoise: { noisePerCycle: number; gatePerCycle: number } | undefined;
  if (options.selfCheck) {
    console.error("· self-check: measuring a planted leak to prove the harness works here");
    const check = await runSelfCheck({
      bootstrapPath,
      appPort: await freePort(),
      ...selfCheckOptionsFrom(options),
    });
    console.error(`· ${terminalSafe(check.summary)}`);
    if (!check.passed) {
      console.error(`error: ${terminalSafe(check.summary)}`);
      process.exitCode = 1;
      return;
    }
    harnessVerifiedAt = check.growthPer1000Requests;
    harnessNoise = { noisePerCycle: check.noisePerCycle, gatePerCycle: check.gatePerCycle };
  }

  const budgetMinutes = budgetMinutesFor(options);
  const base = options.compare === null ? undefined : await baseFromFile(options.compare);
  const history = base?.history;
  const report = await runMeasurement({
    appDir: options.appDir,
    bootstrapPath,
    signal: aborter.signal,
    ...(harnessVerifiedAt !== undefined && { harnessVerifiedAt }),
    ...(harnessNoise !== undefined && { harnessNoise }),
    ...measurementOptionsFrom(options),
    ...(options.routes !== null && { routeFilter: options.routes }),
    ...(budgetMinutes !== null && { budgetMs: budgetMinutes * 60_000 }),
    ...(history !== undefined && history.size > 0 && { history }),
    ...(base !== undefined && base.contentHashes.size > 0 && { baseContentHashes: base.contentHashes }),
    ...(options.repeat !== null && { repeat: options.repeat }),
    ...(nodeBinaries !== undefined && { nodeBinaries }),
    ...(options.dev && { dev: true }),
    ...(options.devFlags !== null && { devArgs: options.devFlags.map((flag) => `--${flag}`) }),
    ...(options.server !== null && { server: options.server }),
    ...(options.output !== null && { outputDir: options.output }),
    onProgress: (message) => console.error(`· ${terminalSafe(message)}`),
  });
  const comparison = options.compare === null ? undefined : await compareWithFile(report, options.compare);
  console.log(options.json ? JSON.stringify(report, null, 2) : formatReport(report));
  if (comparison !== undefined) {
    console.error(comparisonLines(comparison).map((line) => `· ${terminalSafe(line)}`).join("\n"));
  }
  if (options.markdown !== null) {
    await writeFile(options.markdown, formatMarkdown(report, comparison));
  }
  const kept = await snapshotsLeft(report.workDir).catch(() => 0);
  if (kept > 0) {
    console.error(`· ${terminalSafe(snapshotNotice(kept, report.workDir))}`);
  }
  if (aborter.signal.aborted) {
    process.exitCode = 130;
    return;
  }
  // A run that measured nothing answered no question, however cleanly it
  // finished. Exiting 0 there reads as "your app is fine" in CI.
  //
  // A route that ran out of heap answered it: that is a leak verdict, so the
  // run did produce a finding and must not also claim it measured nothing.
  if (
    !report.routes.some(
      (route) =>
        route.status === "measured" || route.status === "died-of-heap" || route.status === "died-of-memory"
    )
  ) {
    console.error("error: no route was measured — nothing above is a verdict about your app");
    process.exitCode = 1;
    return;
  }
  const all = options.failOn === null ? [] : failOnMatches(report, options.failOn);
  const matches = options.onlyRegressions ? onlyRegressions(all, comparison) : all;
  if (matches.length < all.length) {
    console.error(`· --only-regressions: ${all.length - matches.length} route(s) matched --fail-on and were already so on the base run`);
  }
  if (matches.length > 0) {
    console.error(`· ${terminalSafe(failOnSummary(matches))}`);
    process.exitCode = FAIL_ON_EXIT_CODE;
  }
}

try {
  await main();
} catch (cause: unknown) {
  if (cause instanceof TargetError || cause instanceof RouteConfigError || cause instanceof SnapshotError) {
    console.error(`error: ${terminalSafe(cause.message)}`);
  } else if ((cause as NodeJS.ErrnoException | null)?.code === "ENOSPC") {
    console.error(
      "error: the disk is full — next-leak could not write its results. Heap snapshots take about as much as " +
        "the heap they describe; free space or point --output at another volume"
    );
  } else {
    console.error(cause);
  }
  process.exitCode = 1;
}
