import path from "node:path";
import { parseFailOn, type FailOnVerdict } from "./fail-on.js";
import { parseRange, type VersionRange } from "./next-versions.js";

export type CliRunOptions = {
  appDir: string;
  /** `next-leak dev`: measure on `next dev` instead of a standalone build. */
  dev: boolean;
  routes: string[] | null;
  cycles: number | null;
  /**
   * How many times to measure each route, from a fresh server each time.
   *
   * More cycles watch one process for longer; repetitions watch different
   * processes. The spreads that make a verdict unpublishable live between
   * processes: vercel/next.js#84648 gave 602, 826 and 875 MB on three runs of
   * one build and 39 MB on a fourth.
   */
  repeat: number | null;
  /** Minutes the low-confidence confirmations may take in all; 0 turns them off. */
  confirmBudgetMinutes: number | null;
  /**
   * Minutes the whole run may spend measuring routes; 0 means no limit, null
   * that none was given (see `budgetMinutesFor` for the default).
   */
  budgetMinutes: number | null;
  /** Measure every route: no limit and no cut, as `--budget 0`. */
  all: boolean;
  /**
   * Node binaries the measured server runs on, in order. Several compare the
   * versions within one run: vercel/next.js#97938 held about 650 MB after 300
   * requests on Node 22 and nothing on Node 24, same build, same command.
   */
  node: string[] | null;
  requests: number | null;
  connections: number | null;
  idleSeconds: number | null;
  warmupRequests: number | null;
  maxOldSpaceMb: number | null;
  /** Seconds each measured process gets to boot before the route is failed. */
  readyTimeoutSeconds: number | null;
  quick: boolean;
  ci: boolean;
  noResolve: boolean;
  selfCheck: boolean;
  diffAll: boolean;
  keepSnapshots: boolean;
  keepRuns: number | null;
  attributeBuild: boolean;
  writeConfig: boolean;
  output: string | null;
  /** `next-leak bisect`: the `<good>..<bad>` Next.js versions to search. */
  nextRange: string | null;
  /** `next-leak bisect`: include canary releases between the ends. */
  canary: boolean;
  /** `next-leak bisect`: judge `next build`'s peak memory instead of a route. */
  bisectBuild: boolean;
  /** `next-leak bisect`: measure the route on `next dev` instead of a built server. */
  bisectDev: boolean;
  /** `next-leak bisect`: the `<good>..<bad>` Node.js releases to search, the build held fixed. */
  nodeRange: string | null;
  /** `next-leak bisect`: do not list pull requests from api.github.com. */
  noGithub: boolean;
  /** `next-leak dev --compile`: one dev server, routes compiled one at a time. */
  compile: boolean;
  /** `next-leak dev --edits <n>`: one dev server, a source edit per round. */
  edits: number | null;
  /** Extra `next dev` flags for `--compile` and `--edits`, without their dashes. */
  devFlags: string[] | null;
  /** A custom server file to run instead of the standalone `server.js`. */
  server: string | null;
  /** Exit 2 when a route's verdict is one of these. */
  failOn: FailOnVerdict[] | null;
  /** Print run.json to stdout instead of the text report. */
  json: boolean;
  /** Also write the run as Markdown here: a CI job summary or a pull request comment. */
  markdown: string | null;
  /** An earlier run.json to compare this run with, route by route. */
  compare: string | null;
  /** With `compare`: `failOn` counts only routes that got worse than on the base run. */
  onlyRegressions: boolean;
};

export type CliBuildOptions = {
  appDir: string;
  output: string | null;
  /** Opt-in: signal the worker for snapshots and name what it retains. */
  attributeBuild: boolean;
};

export type CliBisectOptions = CliRunOptions & {
  /** Next.js versions, or Node.js releases with `--node-range`. */
  subject: "next" | "node";
  range: VersionRange;
  /** A route for a server or dev bisect; "next build" for a build bisect. */
  route: string;
  mode: "server" | "build" | "dev";
};

export type CliAnalyzeOptions = {
  baseline: string;
  after: string;
  appDir: string | null;
  json: boolean;
};

export type CliScanOptions = {
  dir: string;
  app: string | null;
  json: boolean;
  /** Rule ids, or "any"; checked against the catalog when the scan runs. */
  failOn: string[] | null;
  rules: boolean;
  candidates: boolean;
  /** File with one changed path per line: only findings in those files are kept. */
  changed: string | null;
  /** Where to write the pull request section (Markdown) of the scan. */
  markdown: string | null;
};

export type ParsedCli =
  | { kind: "scan"; options: CliScanOptions }
  | { kind: "run"; options: CliRunOptions }
  | { kind: "analyze"; options: CliAnalyzeOptions }
  | { kind: "bisect"; options: CliBisectOptions }
  | { kind: "build"; options: CliBuildOptions }
  | { kind: "help" }
  | { kind: "version" }
  | { kind: "error"; message: string };

/** The command name that switches from measuring a server to measuring a build. */
const BUILD_COMMAND = "build";

/** The command name that searches Next.js versions for the first that leaks. */
const BISECT_COMMAND = "bisect";

/** The command name that diffs two snapshots someone already took. */
const ANALYZE_COMMAND = "analyze";

/**
 * `next-leak analyze <baseline> <after> [--app <dir>] [--json]`. Parsed on its
 * own: it takes two files, not an app directory, and none of the load flags.
 */
function parseAnalyze(argv: string[]): ParsedCli {
  const files: string[] = [];
  let appDir: string | null = null;
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? "";
    if (argument === "--help" || argument === "-h") return { kind: "help" };
    if (argument === "--json") {
      json = true;
    } else if (argument === "--app") {
      const value = argv[index + 1] ?? "";
      if (value === "" || value.startsWith("-")) {
        return { kind: "error", message: `option "--app" needs a value <dir>` };
      }
      appDir = path.resolve(value);
      index += 1;
    } else if (argument.startsWith("-")) {
      return {
        kind: "error",
        message: `option "${argument}" does not apply to "next-leak analyze", which takes --app and --json`,
      };
    } else {
      files.push(argument);
    }
  }
  const [baseline, after, ...extra] = files;
  if (baseline === undefined || after === undefined || extra.length > 0) {
    return {
      kind: "error",
      message: `"next-leak analyze" takes two snapshots: next-leak analyze <baseline.heapsnapshot> <after.heapsnapshot> [--app <dir>]`,
    };
  }
  return { kind: "analyze", options: { baseline, after, appDir, json } };
}

/** The command name that reads a Next.js app's source for patterns that were measured. */
const SCAN_COMMAND = "scan";

/**
 * `next-leak scan [dir] [--app <path>] [--json] [--fail-on <ids|any>] [--rules] [--candidates] [--changed <file>] [--markdown <file>]`.
 * Parsed on its own: it reads source and takes none of the measurement flags.
 */
function parseScan(argv: string[]): ParsedCli {
  const options: CliScanOptions = { dir: ".", app: null, json: false, failOn: null, rules: false, candidates: false, changed: null, markdown: null };
  let dirGiven = false;
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index] ?? "";
    if (argument === "--help" || argument === "-h") return { kind: "help" };
    if (applyScanSwitch(argument, options)) continue;
    if (SCAN_VALUE_FLAGS.has(argument)) {
      const failure = applyScanValue(argument, argv[index + 1] ?? "", options);
      if (failure !== null) return failure;
      index += 1;
    } else if (argument.startsWith("-")) {
      return {
        kind: "error",
        message: `option "${argument}" does not apply to "next-leak scan", which takes --app, --json, --fail-on, --rules, --candidates, --changed and --markdown`,
      };
    } else if (dirGiven) {
      return { kind: "error", message: `unexpected extra argument "${argument}" — one directory only` };
    } else {
      options.dir = argument;
      dirGiven = true;
    }
  }
  return { kind: "scan", options };
}

const SCAN_VALUE_FLAGS = new Set(["--app", "--fail-on", "--changed", "--markdown"]);

/** Sets a scan flag that takes no value; false when `argument` is not one. */
function applyScanSwitch(argument: string, options: CliScanOptions): boolean {
  if (argument === "--json") options.json = true;
  else if (argument === "--rules") options.rules = true;
  else if (argument === "--candidates") options.candidates = true;
  else return false;
  return true;
}

/** Sets `--app` or `--fail-on`; an error result when the value is missing or empty. */
function applyScanValue(argument: string, value: string, options: CliScanOptions): ParsedCli | null {
  if (value === "" || value.startsWith("-")) {
    return { kind: "error", message: `option "${argument}" needs a value` };
  }
  if (argument === "--app") {
    options.app = value;
    return null;
  }
  if (argument === "--changed" || argument === "--markdown") {
    options[argument === "--changed" ? "changed" : "markdown"] = value;
    return null;
  }
  const ids = value.split(",").map((id) => id.trim()).filter((id) => id !== "");
  if (ids.length === 0) return { kind: "error", message: `option "--fail-on" needs rule ids or "any"` };
  options.failOn = [...new Set(ids)];
  return null;
}

/** The command name that switches from a standalone server to `next dev`. */
const DEV_COMMAND = "dev";

/**
 * Flags that shape HTTP load or the per-route ritual, and so mean nothing to a
 * build. Rejected by name rather than ignored: silently dropping a flag someone
 * typed is how a run ends up measuring something other than what was asked.
 */
const RUN_ONLY_FLAGS: ReadonlyArray<[keyof CliRunOptions, string]> = [
  ["routes", "--routes"],
  ["cycles", "--cycles"],
  ["repeat", "--repeat"],
  ["confirmBudgetMinutes", "--confirm-budget"],
  ["budgetMinutes", "--budget"],
  ["all", "--all"],
  ["node", "--node"],
  ["requests", "--requests"],
  ["connections", "--connections"],
  ["idleSeconds", "--idle"],
  ["warmupRequests", "--warmup"],
  ["maxOldSpaceMb", "--max-old-space"],
  ["readyTimeoutSeconds", "--ready-timeout"],
  ["quick", "--quick"],
  ["ci", "--ci"],
  ["noResolve", "--no-resolve"],
  ["selfCheck", "--self-check"],
  ["diffAll", "--diff-all"],
  ["keepSnapshots", "--keep-snapshots"],
  ["keepRuns", "--keep-runs"],
  ["writeConfig", "--write-config"],
  ["server", "--server"],
  ["compile", "--compile"],
  ["edits", "--edits"],
  ["devFlags", "--dev-flags"],
  ["failOn", "--fail-on"],
  ["json", "--json"],
  ["markdown", "--markdown"],
  ["compare", "--compare"],
  ["onlyRegressions", "--only-regressions"],
];

function runOnlyFlagUsed(options: CliRunOptions): string | null {
  for (const [field, flag] of RUN_ONLY_FLAGS) {
    const value = options[field];
    if (value !== null && value !== false) {
      return flag;
    }
  }
  return null;
}

type FlagSpec = {
  flag: string;
  alias?: string;
  value: "none" | "string" | "int" | "list";
  argName?: string;
  help: string;
};

/** Single source of truth: parsing and --help both derive from this table. */
const FLAGS: FlagSpec[] = [
  {
    flag: "--routes",
    value: "list",
    argName: "<list>",
    help: "Only measure these routes — comma-separated templates or prefixes (e.g. /api,/dashboard)",
  },
  { flag: "--cycles", value: "int", argName: "<n>", help: "Load cycles per route (default 4, minimum 3)" },
  {
    flag: "--repeat",
    value: "int",
    argName: "<n>",
    help:
      "Measure each route n times from a fresh server (default 1) — the run takes n times as long, " +
      "and routes whose repetitions disagree are reported inconclusive",
  },
  {
    flag: "--confirm-budget",
    value: "int",
    argName: "<minutes>",
    help:
      "Cap, for the whole run, on the time low-confidence verdicts may spend on second passes from a fresh server " +
      "(default: no cap, one confirmation and one settling pass per route; 0 turns them off) — " +
      "borderline leaks are confirmed regardless",
  },
  {
    flag: "--budget",
    value: "int",
    argName: "<minutes>",
    help:
      "Wall-clock limit for measuring all routes (default 30 with --quick or --ci, none otherwise; 0 means none) — " +
      "routes are measured in order of value and the ones left when it ends are reported as not selected",
  },
  {
    flag: "--all",
    value: "none",
    help: "Measure every route, however long it takes: no budget and no cut (the same as --budget 0)",
  },
  {
    flag: "--node",
    value: "list",
    argName: "<paths>",
    help:
      "Node binaries the measured server runs on, comma-separated (default: the Node running next-leak) — " +
      "with several, each route is measured once per binary and the report compares them",
  },
  { flag: "--requests", value: "int", argName: "<n>", help: "Requests per cycle (default 5000)" },
  { flag: "--connections", value: "int", argName: "<n>", help: "Concurrent connections (default 100)" },
  { flag: "--idle", value: "int", argName: "<seconds>", help: "Idle seconds before each sample (default 30)" },
  {
    flag: "--warmup",
    value: "int",
    argName: "<n>",
    help: "Requests before the baseline snapshot (default 200) — lower it on apps that cache per request",
  },
  {
    flag: "--max-old-space",
    value: "int",
    argName: "<mb>",
    help: "Heap cap of each measured process (default 512) — raise it for apps whose working set is larger",
  },
  {
    flag: "--ready-timeout",
    value: "int",
    argName: "<seconds>",
    help: "Seconds each measured process gets to start listening (default 60) — raise it for slow-booting apps",
  },
  {
    flag: "--quick",
    value: "none",
    help: "Fast preset: 2000 requests x 4 cycles, 8s idle — same cycle count as the default, less traffic per cycle",
  },
  {
    flag: "--ci",
    value: "none",
    help: "Preset for a CI job: the --quick load, and a second pass only for a verdict that can fail the job (--fail-on, leak by default) or that could not be called",
  },
  { flag: "--diff-all", value: "none", help: "Diff snapshots for stable routes too (slow)" },
  {
    flag: "--keep-snapshots",
    value: "none",
    help: "Keep the heap snapshots of stable and pressure routes (deleted by default: they are never diffed)",
  },
  {
    flag: "--keep-runs",
    value: "int",
    argName: "<n>",
    help: "Delete the oldest run directories under the output directory beyond the n most recent",
  },
  {
    flag: "--attribute",
    value: "none",
    help: "build only: also name what the worker retains — signals it for heap snapshots, which can stall the build",
  },
  {
    flag: "--no-resolve",
    value: "none",
    help: "Do not measure a route again: neither inconclusive routes with more cycles nor borderline leaks from a fresh server (default: once each)",
  },
  {
    flag: "--self-check",
    value: "none",
    help: "Measure a planted leak first to prove the harness works here — costs one extra route's worth of time",
  },
  {
    flag: "--compile",
    value: "none",
    help:
      "dev only: keep one next dev up, request each route for the first time in turn and report " +
      "the memory each compilation adds — takes --routes, --max-old-space, --ready-timeout, --output, --json",
  },
  {
    flag: "--edits",
    value: "int",
    argName: "<n>",
    help:
      "dev only: keep one next dev up, append a comment to a route's source file n times, request every " +
      "route after each edit and report what the edits leave behind — the files are restored at the end",
  },
  {
    flag: "--dev-flags",
    value: "list",
    argName: "<flags>",
    help: "dev only: flags for next dev, without dashes (e.g. webpack,no-server-fast-refresh)",
  },
  {
    flag: "--server",
    value: "string",
    argName: "<file>",
    help:
      "Measure a custom server: run this file from the app directory instead of .next/standalone/server.js — " +
      "it must listen on PORT and HOSTNAME; no standalone output needed",
  },
  {
    flag: "--fail-on",
    value: "list",
    argName: "<verdicts>",
    help: "Exit 2 when any route's verdict is one of these, comma-separated: leak, saturating, pressure, inconclusive",
  },
  {
    flag: "--json",
    value: "none",
    help: "Print run.json to stdout instead of the text report; progress stays on stderr",
  },
  {
    flag: "--markdown",
    value: "string",
    argName: "<file>",
    help: "Also write the run as a Markdown table to this file — for a CI job summary or a pull request comment",
  },
  {
    flag: "--compare",
    value: "string",
    argName: "<run.json>",
    help: "Compare with an earlier run under the same load (the base branch's run.json): which routes got worse or better",
  },
  {
    flag: "--only-regressions",
    value: "none",
    help: "With --compare and --fail-on: fail only for routes that got worse than on the base run, or are new",
  },
  { flag: "--output", value: "string", argName: "<dir>", help: "Where to write runs (default <app-dir>/.next-leak)" },
  {
    flag: "--next",
    value: "string",
    argName: "<good>..<bad>",
    help: "bisect only: the Next.js versions to search between, e.g. 16.4.2..16.4.3",
  },
  {
    flag: "--canary",
    value: "none",
    help: "bisect only: include canary releases between the two ends",
  },
  {
    flag: "--build",
    value: "none",
    help: "bisect only: judge next build's peak memory (bad at twice the good end's) instead of a route",
  },
  {
    flag: "--dev",
    value: "none",
    help: "bisect only: measure the route on next dev instead of a built server",
  },
  {
    flag: "--node-range",
    value: "string",
    argName: "<good>..<bad>",
    help: "bisect only: search Node.js releases instead, running the app's existing build, e.g. 22.12.0..22.20.0",
  },
  {
    flag: "--no-github",
    value: "none",
    help: "bisect only: do not list the pull requests in the range from api.github.com",
  },
  {
    flag: "--write-config",
    value: "none",
    help: "Write next-leak.config.json for the routes that need sample params, then exit (never overwrites)",
  },
  { flag: "--help", alias: "-h", value: "none", help: "Show this help" },
  { flag: "--version", alias: "-v", value: "none", help: "Print the version" },
];

/** Width of the flag column in `--help`. */
const HELP_COLUMN = 26;

/** The flags a first run reaches for; `--help` lists them before the rest. */
const COMMON_FLAGS = new Set([
  "--routes",
  "--quick",
  "--ci",
  "--requests",
  "--cycles",
  "--warmup",
  "--fail-on",
  "--output",
]);

export function helpText(version: string): string {
  const row = (spec: FlagSpec): string => {
    const alias = spec.alias ? `${spec.alias}, ` : "";
    const argName = spec.argName ? ` ${spec.argName}` : "";
    const left = `${alias}${spec.flag}${argName}`;
    // A flag as wide as the column ran straight into its description
    // (`--confirm-budget <minutes>Cap, for…`), so the widest ones wrap.
    return left.length > HELP_COLUMN - 2
      ? `  ${left}\n${" ".repeat(HELP_COLUMN + 2)}${spec.help}`
      : `  ${left.padEnd(HELP_COLUMN)}${spec.help}`;
  };
  const common = FLAGS.filter((spec) => COMMON_FLAGS.has(spec.flag)).map(row).join("\n");
  const rest = FLAGS.filter((spec) => !COMMON_FLAGS.has(spec.flag)).map(row).join("\n");
  return `next-leak ${version}

Find out whether your Next.js app actually leaks memory — how much, on which
route, and whose fault it is.

Start here:
  NEXT_PRIVATE_STANDALONE=1 next build   build with standalone output
  next-leak .                            measure every route of the app
  next-leak . --quick                    the same with less traffic per cycle
  next-leak . --routes /api,/dashboard   only these routes

Usage:
  next-leak <app-dir> [options]        measure a built server under load
  next-leak dev <app-dir> [options]    measure "next dev" under the same load
  next-leak dev <app-dir> --compile    what one "next dev" holds per route it compiles
  next-leak dev <app-dir> --edits <n>  what one "next dev" keeps after each source edit
  next-leak build <app-dir>            measure the memory of "next build"
  next-leak bisect <app-dir> --next <good>..<bad> --routes <route> [options]
                                       find the first Next.js version where the route leaks
  next-leak bisect <app-dir> --next <good>..<bad> --routes <route> --dev [options]
                                       the same on next dev
  next-leak bisect <app-dir> --next <good>..<bad> --build
                                       find the first version whose next build peaks at twice the good end
  next-leak bisect <app-dir> --node-range <good>..<bad> --routes <route> [options]
                                       find the first Node.js release where the route leaks
  next-leak scan [dir] [--app <path>] [--json] [--fail-on <rule ids|any>] [--rules] [--candidates]
                 [--changed <file>] [--markdown <file>]
                                       read the source for patterns next-leak has measured, in seconds,
                                       with the command that would confirm each; no build, no server;
                                       --changed <file> keeps findings in the paths listed there (one
                                       per line), --markdown <file> writes a pull request section
  next-leak analyze <baseline.heapsnapshot> <after.heapsnapshot> [--app <dir>] [--json]
                                       diff two snapshots taken elsewhere (production, a container);
                                       --app names owners and known causes from that build

The app must be built with output: "standalone" (next build). For each
discovered route, next-leak boots a fresh instrumented process and runs:
warm-up → GC → baseline snapshot → [load → idle → GC → sample] × cycles →
snapshot. Evidence (report.html, ISSUE drafts, raw snapshots, run.json) is
written under the output directory.

The dev command needs no build: it starts the app's own "next dev" for
each route, measures the process Next forks to render, and takes the same
options as a server run. Routes come from app/, src/app/, pages/ and src/pages/.

The build command needs neither a previous build nor standalone output: it runs
the build itself and samples the resident memory of each static-generation
worker, which is where large sites run out of heap while prerendering. It takes
--output only; the options below shape HTTP load and do not apply to it.

Options:
${common}

More options:
${rest}

Exit codes: 0 when the run completes (whatever the verdicts, unless
--fail-on names one), 2 when a route's verdict is in --fail-on, 130 when
interrupted, 1 on errors.
`;
}

/** Upper bounds that keep a mistyped digit from starting a run that never ends. */
const LIMITS: Record<string, number | undefined> = {
  "--cycles": 100,
  "--repeat": 10,
  "--confirm-budget": 1_440,
  "--budget": 10_080,
  "--requests": 1_000_000,
  "--connections": 10_000,
  "--idle": 3_600,
  "--warmup": 1_000_000,
  "--max-old-space": 65_536,
  "--ready-timeout": 600,
  "--edits": 1_000,
};

/**
 * Below this the measured process cannot hold a Next.js server plus the heap
 * snapshot machinery, and every route dies as an OOM the report would blame on
 * the app.
 */
const MIN_MAX_OLD_SPACE_MB = 128;

function findSpec(argument: string): FlagSpec | undefined {
  return FLAGS.find((spec) => spec.flag === argument || spec.alias === argument);
}

type FlagOutcome = { kind: "ok" } | { kind: "error"; message: string };

const flagError = (message: string): FlagOutcome => ({ kind: "error", message });
const FLAG_OK: FlagOutcome = { kind: "ok" };

function applyRoutesFlag(value: string, options: CliRunOptions): FlagOutcome {
  const routes = value.split(",").map((route) => route.trim()).filter((route) => route !== "");
  if (routes.length === 0) {
    // Silently measuring everything after an empty selector was a trap.
    return flagError(`option "--routes" needs at least one route`);
  }
  options.routes = routes;
  return FLAG_OK;
}

function applyNodeFlag(value: string, options: CliRunOptions): FlagOutcome {
  const binaries = value.split(",").map((binary) => binary.trim()).filter((binary) => binary !== "");
  if (binaries.length === 0) {
    return flagError(`option "--node" needs at least one path to a Node binary`);
  }
  // A bare name ("node") is left for the OS to find on PATH; a path is made
  // absolute, because the server is spawned from another directory.
  options.node = binaries.map((binary) => (binary.includes(path.sep) ? path.resolve(binary) : binary));
  return FLAG_OK;
}

/** Zero is a value here: it turns the confirmations off. */
function applyConfirmBudgetFlag(value: string, options: CliRunOptions): FlagOutcome {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 0) {
    return flagError(`option "--confirm-budget" needs a whole number of minutes, got "${value}"`);
  }
  const maximum = LIMITS["--confirm-budget"] ?? Number.POSITIVE_INFINITY;
  if (parsed > maximum) {
    return flagError(`option "--confirm-budget" is capped at ${maximum} minutes (got ${parsed})`);
  }
  options.confirmBudgetMinutes = parsed;
  return FLAG_OK;
}

/** Zero is a value here: it means no limit. */
function applyBudgetFlag(value: string, options: CliRunOptions): FlagOutcome {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return flagError(`option "--budget" needs a number of minutes (0 for no limit), got "${value}"`);
  }
  const maximum = LIMITS["--budget"] ?? Number.POSITIVE_INFINITY;
  if (parsed > maximum) {
    return flagError(`option "--budget" is capped at ${maximum} minutes (got ${parsed}) — use --all for no limit`);
  }
  options.budgetMinutes = parsed;
  return FLAG_OK;
}

/** The option each numeric flag sets. */
const NUMERIC_FIELDS: Partial<
  Record<
    string,
    | "cycles"
    | "repeat"
    | "requests"
    | "connections"
    | "idleSeconds"
    | "warmupRequests"
    | "maxOldSpaceMb"
    | "readyTimeoutSeconds"
    | "keepRuns"
    | "edits"
  >
> = {
  "--cycles": "cycles",
  "--repeat": "repeat",
  "--requests": "requests",
  "--connections": "connections",
  "--idle": "idleSeconds",
  "--warmup": "warmupRequests",
  "--max-old-space": "maxOldSpaceMb",
  "--ready-timeout": "readyTimeoutSeconds",
  "--keep-runs": "keepRuns",
  "--edits": "edits",
};

function applyNumericFlag(flag: string, value: string, options: CliRunOptions): FlagOutcome {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return flagError(`option "${flag}" needs a positive integer, got "${value}"`);
  }
  const maximum = LIMITS[flag];
  if (maximum !== undefined && parsed > maximum) {
    return flagError(
      `option "${flag}" is capped at ${maximum} (got ${parsed}) — a run that large would never finish`
    );
  }
  if (flag === "--cycles" && parsed < 3) {
    return flagError("the trend verdict needs at least 3 cycles (--cycles 3 or more)");
  }
  if (flag === "--max-old-space" && parsed < MIN_MAX_OLD_SPACE_MB) {
    return flagError(
      `option "--max-old-space" needs at least ${MIN_MAX_OLD_SPACE_MB} MB (got ${parsed}) — ` +
        `below that the measured app cannot start`
    );
  }
  const field = NUMERIC_FIELDS[flag];
  if (field !== undefined) {
    options[field] = parsed;
  }
  return FLAG_OK;
}

function applyDevFlags(value: string, options: CliRunOptions): FlagOutcome {
  const flags = value.split(",").map((flag) => flag.trim()).filter((flag) => flag !== "");
  const invalid = flags.find((flag) => !/^[a-z][a-z0-9-]*$/.test(flag));
  if (flags.length === 0 || invalid !== undefined) {
    return flagError(
      `option "--dev-flags" takes next dev flags without their dashes, comma-separated (e.g. webpack), got "${invalid ?? value}"`
    );
  }
  options.devFlags = flags;
  return FLAG_OK;
}

function applyFlag(spec: FlagSpec, value: string, options: CliRunOptions): FlagOutcome {
  switch (spec.flag) {
    case "--routes":
      return applyRoutesFlag(value, options);
    case "--node":
      return applyNodeFlag(value, options);
    case "--confirm-budget":
      return applyConfirmBudgetFlag(value, options);
    case "--budget":
      return applyBudgetFlag(value, options);
    case "--all":
      options.all = true;
      return FLAG_OK;
    case "--cycles":
    case "--repeat":
    case "--requests":
    case "--connections":
    case "--idle":
    case "--warmup":
    case "--max-old-space":
    case "--ready-timeout":
    case "--keep-runs":
    case "--edits":
      return applyNumericFlag(spec.flag, value, options);
    case "--dev-flags":
      return applyDevFlags(value, options);
    case "--quick":
      options.quick = true;
      return FLAG_OK;
    case "--ci":
      options.ci = true;
      return FLAG_OK;
    case "--diff-all":
      options.diffAll = true;
      return FLAG_OK;
    case "--keep-snapshots":
      options.keepSnapshots = true;
      return FLAG_OK;
    case "--attribute":
      options.attributeBuild = true;
      return FLAG_OK;
    case "--write-config":
      options.writeConfig = true;
      return FLAG_OK;
    case "--self-check":
      options.selfCheck = true;
      return FLAG_OK;
    case "--no-resolve":
      options.noResolve = true;
      return FLAG_OK;
    case "--next":
      options.nextRange = value;
      return FLAG_OK;
    case "--canary":
      options.canary = true;
      return FLAG_OK;
    case "--build":
      options.bisectBuild = true;
      return FLAG_OK;
    case "--dev":
      options.bisectDev = true;
      return FLAG_OK;
    case "--node-range":
      options.nodeRange = value;
      return FLAG_OK;
    case "--no-github":
      options.noGithub = true;
      return FLAG_OK;
    case "--fail-on": {
      const failOn = parseFailOn(value);
      if (typeof failOn === "string") return flagError(failOn);
      options.failOn = failOn;
      return FLAG_OK;
    }
    case "--json":
      options.json = true;
      return FLAG_OK;
    case "--compile":
      options.compile = true;
      return FLAG_OK;
    case "--server":
      options.server = path.resolve(value);
      return FLAG_OK;
    case "--markdown":
      options.markdown = path.resolve(value);
      return FLAG_OK;
    case "--compare":
      options.compare = path.resolve(value);
      return FLAG_OK;
    case "--only-regressions":
      options.onlyRegressions = true;
      return FLAG_OK;
    case "--output":
      // The measured server runs with its cwd in .next/standalone and receives
      // this directory through NEXT_LEAK_DIR. Left relative, the server writes
      // its control channel under a different directory than the CLI watches,
      // and every route times out.
      options.output = path.resolve(value);
      return FLAG_OK;
    default:
      return FLAG_OK;
  }
}

/** Reads the value token following a flag, validating it looks like a value. */
function readFlagValue(spec: FlagSpec, argv: string[], index: number): { value: string } | { error: string } {
  if (spec.value === "none") {
    return { value: "" };
  }
  const value = argv[index + 1] ?? "";
  // A negative number is a bad value, not a missing one — say so plainly.
  const looksNegativeNumber = /^-\d+(\.\d+)?$/.test(value);
  if (value === "" || (value.startsWith("-") && !looksNegativeNumber)) {
    return { error: `option "${spec.flag}" needs a value ${spec.argName ?? ""}` };
  }
  return { value };
}

type FlagStep = { consumed: number } | { done: ParsedCli };

/** Processes one flag token; returns extra tokens consumed or an early exit. */
function parseFlagAt(argv: string[], index: number, options: CliRunOptions): FlagStep {
  const argument = argv[index] ?? "";
  const spec = findSpec(argument);
  if (spec === undefined) {
    return { done: { kind: "error", message: `unknown option "${argument}" — see --help` } };
  }
  if (spec.flag === "--help") {
    return { done: { kind: "help" } };
  }
  if (spec.flag === "--version") {
    return { done: { kind: "version" } };
  }
  const read = readFlagValue(spec, argv, index);
  if ("error" in read) {
    return { done: { kind: "error", message: read.error } };
  }
  const outcome = applyFlag(spec, read.value, options);
  if (outcome.kind === "error") {
    return { done: { kind: "error", message: outcome.message } };
  }
  return { consumed: spec.value === "none" ? 0 : 1 };
}

/** Flags that shape the per-route load, which a compile run does not send. */
const LOAD_ONLY_FLAGS: ReadonlyArray<[keyof CliRunOptions, string]> = [
  ["cycles", "--cycles"],
  ["repeat", "--repeat"],
  ["confirmBudgetMinutes", "--confirm-budget"],
  ["budgetMinutes", "--budget"],
  ["all", "--all"],
  ["requests", "--requests"],
  ["connections", "--connections"],
  ["idleSeconds", "--idle"],
  ["warmupRequests", "--warmup"],
  ["quick", "--quick"],
  ["ci", "--ci"],
  ["noResolve", "--no-resolve"],
  ["selfCheck", "--self-check"],
  ["diffAll", "--diff-all"],
  ["keepSnapshots", "--keep-snapshots"],
  ["keepRuns", "--keep-runs"],
  ["failOn", "--fail-on"],
  ["markdown", "--markdown"],
  ["compare", "--compare"],
  ["onlyRegressions", "--only-regressions"],
];

function compileModeConflict(options: CliRunOptions): string | null {
  const mode = options.compile ? "--compile" : "--edits";
  if (!options.compile && options.edits === null) {
    return options.devFlags === null || options.dev
      ? null
      : `option "--dev-flags" applies only to "next-leak dev": the flags go to next dev`;
  }
  if (options.compile && options.edits !== null) {
    return `options "--compile" and "--edits" are two measurements — run them one at a time`;
  }
  if (!options.dev) {
    return `option "${mode}" applies only to "next-leak dev": it measures one next dev that stays up`;
  }
  for (const [field, flag] of LOAD_ONLY_FLAGS) {
    const value = options[field];
    if (value !== null && value !== false) {
      return `option "${flag}" shapes the per-route load, which "next-leak dev ${mode}" does not send`;
    }
  }
  if ((options.node?.length ?? 0) > 1) {
    return `"next-leak dev ${mode}" takes one --node binary`;
  }
  return null;
}

/** Options a server run accepts one at a time but not together. */
function runConflict(options: CliRunOptions): string | null {
  const compileConflict = compileModeConflict(options);
  if (compileConflict !== null) {
    return compileConflict;
  }
  if (options.server !== null && options.dev) {
    return `option "--server" does not apply to "next-leak dev", which starts next dev itself`;
  }
  if (options.attributeBuild) {
    return `option "--attribute" applies only to "next-leak build": a run already names what it retains — see --help`;
  }
  if (options.all && options.budgetMinutes !== null && options.budgetMinutes > 0) {
    return `options "--all" and "--budget ${options.budgetMinutes}" contradict each other: --all measures every route with no limit — drop one`;
  }
  if (options.onlyRegressions && (options.compare === null || options.failOn === null)) {
    return `option "--only-regressions" needs --compare and --fail-on: it narrows what --fail-on counts to what changed since the base run`;
  }
  if ((options.node?.length ?? 0) > 1 && (options.repeat ?? 1) > 1) {
    return (
      `options "--node" with several binaries and "--repeat" cannot be combined — ` +
      `compare Node versions or repeat one, not both`
    );
  }
  return null;
}

/** The one route a route bisect measures, or why the options do not give one. */
function bisectRoute(options: CliRunOptions): { route: string } | { error: string } {
  const [route, ...others] = options.routes ?? [];
  if (route === undefined || others.length > 0) {
    return { error: `"next-leak bisect" measures one route — pass it with --routes, e.g. --routes /blog/[slug]` };
  }
  if (
    options.attributeBuild ||
    options.writeConfig ||
    options.selfCheck ||
    options.failOn !== null ||
    options.json ||
    options.markdown !== null ||
    options.compare !== null ||
    options.onlyRegressions ||
    options.budgetMinutes !== null ||
    options.all ||
    options.compile ||
    options.edits !== null ||
    options.devFlags !== null ||
    options.server !== null
  ) {
    return {
      error:
        `"next-leak bisect" measures one route per version; ` +
        `--attribute, --write-config, --self-check, --fail-on, --json, --markdown, --compare, --only-regressions, --budget, --all, --compile, --edits and --server do not apply`,
    };
  }
  if ((options.repeat ?? 1) > 1) {
    return { error: `"next-leak bisect" takes one --node binary and no --repeat` };
  }
  return { route };
}

/** `next-leak bisect --node-range`: Node.js releases, the app's build held fixed. */
function nodeBisectCommand(options: CliRunOptions, text: string): ParsedCli {
  if (options.nextRange !== null || options.canary || options.bisectBuild || options.bisectDev) {
    return {
      kind: "error",
      message: `"--node-range" bisects Node.js with the app's build fixed; --next, --canary, --build and --dev do not apply`,
    };
  }
  if (options.node !== null) {
    return { kind: "error", message: `"--node-range" picks the Node binaries itself; drop --node` };
  }
  const range = parseRange(text, "Node.js", "22.12.0..22.20.0");
  if (typeof range === "string") {
    return { kind: "error", message: `option "--node-range": ${range}` };
  }
  const chosen = bisectRoute(options);
  if ("error" in chosen) {
    return { kind: "error", message: chosen.error };
  }
  return { kind: "bisect", options: { ...options, subject: "node", range, route: chosen.route, mode: "server" } };
}

/** `next-leak bisect`: a range, exactly one route, and the run options for it. */
function bisectCommand(options: CliRunOptions): ParsedCli {
  if (options.nodeRange !== null) {
    return nodeBisectCommand(options, options.nodeRange);
  }
  if (options.nextRange === null) {
    return {
      kind: "error",
      message: `"next-leak bisect" needs --next <good>..<bad> (e.g. --next 16.4.2..16.4.3) or --node-range <good>..<bad>`,
    };
  }
  const range = parseRange(options.nextRange);
  if (typeof range === "string") {
    return { kind: "error", message: `option "--next": ${range}` };
  }
  if (options.bisectBuild && options.bisectDev) {
    return { kind: "error", message: `"--build" and "--dev" are two different bisects — pick one` };
  }
  if (options.bisectBuild) {
    const misplaced = runOnlyFlagUsed(options);
    if (misplaced !== null) {
      return {
        kind: "error",
        message: `option "${misplaced}" shapes HTTP load and does not apply to "next-leak bisect --build"`,
      };
    }
    return { kind: "bisect", options: { ...options, subject: "next", range, route: "next build", mode: "build" } };
  }
  const chosen = bisectRoute(options);
  if ("error" in chosen) {
    return { kind: "error", message: chosen.error };
  }
  if ((options.node?.length ?? 0) > 1) {
    return { kind: "error", message: `"next-leak bisect" takes one --node binary and no --repeat` };
  }
  return {
    kind: "bisect",
    options: { ...options, subject: "next", range, route: chosen.route, mode: options.bisectDev ? "dev" : "server" },
  };
}

/** The commands that are parsed on their own, apart from the run options. */
function parseStandaloneCommand(argv: string[]): ParsedCli | null {
  if (argv[0] === SCAN_COMMAND) return parseScan(argv.slice(1));
  if (argv[0] === ANALYZE_COMMAND) return parseAnalyze(argv.slice(1));
  return null;
}

/**
 * A command line with no app directory. With options a run was meant: help and
 * exit 0 would pass a CI step that measured nothing. The options are not
 * echoed: --header can carry a token.
 */
function withoutAppDir(argv: string[], rest: string[]): ParsedCli {
  if (rest.length === 0) {
    return { kind: "help" };
  }
  const command = argv.length > rest.length ? `${argv[0]} ` : "";
  return { kind: "error", message: `missing app directory, try: npx next-leak ${command}. [options]` };
}

export function parseCliArgs(argv: string[]): ParsedCli {
  // `next-leak build <dir>` measures a build; anything else keeps the original
  // meaning. Only an exact first token counts, so a directory named "build" is
  // still reachable as `next-leak ./build`.
  const standalone = parseStandaloneCommand(argv);
  if (standalone !== null) return standalone;
  const isBuild = argv[0] === BUILD_COMMAND;
  const isDev = argv[0] === DEV_COMMAND;
  const isBisect = argv[0] === BISECT_COMMAND;
  const rest = isBuild || isDev || isBisect ? argv.slice(1) : argv;
  const options: CliRunOptions = {
    appDir: "",
    dev: isDev,
    routes: null,
    cycles: null,
    repeat: null,
    confirmBudgetMinutes: null,
    budgetMinutes: null,
    all: false,
    node: null,
    requests: null,
    connections: null,
    idleSeconds: null,
    warmupRequests: null,
    maxOldSpaceMb: null,
    readyTimeoutSeconds: null,
    quick: false,
    ci: false,
    noResolve: false,
    selfCheck: false,
    diffAll: false,
    keepSnapshots: false,
    keepRuns: null,
    attributeBuild: false,
    writeConfig: false,
    output: null,
    nextRange: null,
    canary: false,
    bisectBuild: false,
    bisectDev: false,
    nodeRange: null,
    noGithub: false,
    compile: false,
    edits: null,
    devFlags: null,
    server: null,
    failOn: null,
    json: false,
    markdown: null,
    compare: null,
    onlyRegressions: false,
  };

  for (let index = 0; index < rest.length; index += 1) {
    const argument = rest[index] ?? "";
    if (!argument.startsWith("-")) {
      if (options.appDir !== "") {
        return { kind: "error", message: `unexpected extra argument "${argument}" — one app directory only` };
      }
      options.appDir = argument;
      continue;
    }
    const step = parseFlagAt(rest, index, options);
    if ("done" in step) {
      return step.done;
    }
    index += step.consumed;
  }

  if (options.appDir === "") {
    return withoutAppDir(argv, rest);
  }
  if (isBisect) {
    return bisectCommand(options);
  }
  if (
    options.nextRange !== null ||
    options.nodeRange !== null ||
    options.canary ||
    options.bisectBuild ||
    options.bisectDev ||
    options.noGithub
  ) {
    return {
      kind: "error",
      message:
        `options "--next", "--node-range", "--canary", "--build", "--dev" and "--no-github" apply only to "next-leak bisect" — ` +
        `to measure next dev, run "next-leak dev <app-dir>"`,
    };
  }
  if (isBuild) {
    return buildCommand(options);
  }
  const conflict = runConflict(options);
  return conflict === null ? { kind: "run", options } : { kind: "error", message: conflict };
}

/** `next-leak build`: only what applies to a build. */
function buildCommand(options: CliRunOptions): ParsedCli {
  const misplaced = runOnlyFlagUsed(options);
  if (misplaced !== null) {
    return {
      kind: "error",
      message: `option "${misplaced}" shapes HTTP load and does not apply to "next-leak build" — see --help`,
    };
  }
  return {
    kind: "build",
    options: {
      appDir: options.appDir,
      output: options.output,
      attributeBuild: options.attributeBuild,
    },
  };
}
