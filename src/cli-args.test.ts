import path from "node:path";
import { describe, expect, it } from "vitest";
import { helpText, parseCliArgs } from "./cli-args.js";

describe("parseCliArgs build command", () => {
  // Signalling a worker for a heap snapshot can stall the build being measured,
  // so the curve-and-verdict path has to stay the one you get by default.
  it("leaves build attribution off unless it is asked for", () => {
    const plain = parseCliArgs(["build", "./app"]);
    const asked = parseCliArgs(["build", "./app", "--attribute"]);

    expect(plain).toEqual({
      kind: "build",
      options: { appDir: "./app", output: null, attributeBuild: false },
    });
    expect(asked.kind === "build" && asked.options.attributeBuild).toBe(true);
  });
});

describe("parseCliArgs", () => {
  it("parses a bare app dir with defaults", () => {
    const parsed = parseCliArgs(["./my-app"]);
    expect(parsed).toEqual({
      kind: "run",
      options: {
        appDir: "./my-app",
        dev: false,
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
      },
    });
  });

  it("parses every flag", () => {
    const parsed = parseCliArgs([
      "app", "--routes", "/api,/dashboard", "--cycles", "6", "--repeat", "3", "--confirm-budget", "45", "--node", "/opt/node22/bin/node", "--requests", "1000",
      "--connections", "20", "--idle", "8", "--warmup", "50", "--max-old-space", "2048",
      "--ready-timeout", "120", "--quick",
      "--diff-all", "--no-resolve", "--self-check", "--write-config", "--output", "/tmp/out",
    ]);
    if (parsed.kind !== "run") {
      throw new Error(`expected run, got ${parsed.kind}`);
    }
    expect(parsed.options).toEqual({
      appDir: "app",
      dev: false,
      routes: ["/api", "/dashboard"],
      cycles: 6,
      repeat: 3,
      confirmBudgetMinutes: 45,
      budgetMinutes: null,
      all: false,
      node: ["/opt/node22/bin/node"],
      requests: 1000,
      connections: 20,
      idleSeconds: 8,
      warmupRequests: 50,
      maxOldSpaceMb: 2048,
      readyTimeoutSeconds: 120,
      quick: true,
      ci: false,
      noResolve: true,
      selfCheck: true,
      diffAll: true,
      keepSnapshots: false,
      keepRuns: null,
      attributeBuild: false,
      writeConfig: true,
      output: "/tmp/out",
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
    });
  });

  it("takes 0 for --confirm-budget, which turns the confirmations off", () => {
    const parsed = parseCliArgs(["app", "--confirm-budget", "0"]);
    expect(parsed.kind === "run" && parsed.options.confirmBudgetMinutes).toBe(0);
  });

  it("rejects a negative, fractional or oversized --confirm-budget", () => {
    expect(parseCliArgs(["app", "--confirm-budget", "-1"])).toEqual({
      kind: "error",
      message: 'option "--confirm-budget" needs a whole number of minutes, got "-1"',
    });
    expect(parseCliArgs(["app", "--confirm-budget", "1.5"]).kind).toBe("error");
    expect(parseCliArgs(["app", "--confirm-budget", "1440"]).kind).toBe("run");
    expect(parseCliArgs(["app", "--confirm-budget", "1441"])).toEqual({
      kind: "error",
      message: 'option "--confirm-budget" is capped at 1440 minutes (got 1441)',
    });
  });

  it("rejects --confirm-budget on a build", () => {
    expect(parseCliArgs(["build", "app", "--confirm-budget", "5"]).kind).toBe("error");
  });

  it("rejects unknown flags naming them (typos never fall back to defaults)", () => {
    const parsed = parseCliArgs(["app", "--cicles", "6"]);
    expect(parsed).toEqual({ kind: "error", message: 'unknown option "--cicles" — see --help' });
  });

  it("rejects non-numeric and missing values", () => {
    expect(parseCliArgs(["app", "--cycles", "many"]).kind).toBe("error");
    expect(parseCliArgs(["app", "--requests"]).kind).toBe("error");
    expect(parseCliArgs(["app", "--output", "--cycles"]).kind).toBe("error");
  });

  it("enforces the 3-cycle minimum the verdict needs", () => {
    const parsed = parseCliArgs(["app", "--cycles", "2"]);
    expect(parsed.kind).toBe("error");
    if (parsed.kind === "error") {
      expect(parsed.message).toContain("at least 3 cycles");
    }
  });

  it.each([[["--ci", "--fail-on", "leak"]], [["--quick"]], [["--routes", "/a"]]])(
    "rejects options without an app directory: %j",
    (argv) => {
      expect(parseCliArgs(argv)).toEqual({
        kind: "error",
        message: "missing app directory, try: npx next-leak . [options]",
      });
    }
  );

  it("names the command whose app directory is missing", () => {
    expect(parseCliArgs(["build", "--attribute"])).toEqual({
      kind: "error",
      message: "missing app directory, try: npx next-leak build . [options]",
    });
  });

  it("routes -h/-v and bare invocation", () => {
    expect(parseCliArgs(["-h"]).kind).toBe("help");
    expect(parseCliArgs(["app", "--version"]).kind).toBe("version");
    expect(parseCliArgs([]).kind).toBe("help");
    expect(parseCliArgs(["a", "b"]).kind).toBe("error");
  });
});

describe("helpText", () => {
  it("documents every flag with its default", () => {
    const help = helpText("1.2.3");
    expect(help).toContain("next-leak 1.2.3");
    for (const flag of ["--routes", "--cycles", "--requests", "--connections", "--idle", "--diff-all", "--output", "--help", "--version"]) {
      expect(help).toContain(flag);
    }
    expect(help).toContain("default 3");
    expect(help).toContain("default 5000");
    expect(help).toContain("default 100");
    expect(help).toContain("default 30");
  });
});

describe("parseCliArgs guardrails", () => {
  it("rejects an empty route selector instead of silently measuring everything", () => {
    const parsed = parseCliArgs(["app", "--routes", ",,,"]);
    expect(parsed.kind).toBe("error");
    if (parsed.kind === "error") {
      expect(parsed.message).toContain("at least one route");
    }
  });

  it("reports negative numbers as bad values, not missing ones", () => {
    const parsed = parseCliArgs(["app", "--requests", "-5"]);
    expect(parsed.kind).toBe("error");
    if (parsed.kind === "error") {
      expect(parsed.message).toContain("positive integer");
    }
  });

  it("caps absurd values that would start an endless run", () => {
    for (const [flag, value] of [["--requests", "999999999999"], ["--cycles", "5000"], ["--connections", "99999"], ["--idle", "999999"]]) {
      const parsed = parseCliArgs(["app", flag ?? "", value ?? ""]);
      expect(parsed.kind, `${flag} ${value}`).toBe("error");
    }
  });
});

// Closing the surviving mutants: every line below is text a user reads, or a
// boundary where a silent off-by-one changes what runs.
describe("parseCliArgs message and boundary precision", () => {
  const errorMessage = (args: string[]): string => {
    const parsed = parseCliArgs(args);
    if (parsed.kind !== "error") {
      throw new Error(`expected an error for ${args.join(" ")}`);
    }
    return parsed.message;
  };

  it("distinguishes negative numbers from missing values and from flags", () => {
    expect(errorMessage(["app", "--requests", "-5"])).toContain("positive integer");
    expect(errorMessage(["app", "--requests", "-5.5"])).toContain("positive integer");
    // A real flag after an option is a missing value, not a bad one.
    expect(errorMessage(["app", "--requests", "--cycles"])).toContain("needs a value <n>");
    expect(errorMessage(["app", "--output", "-x"])).toContain("needs a value <dir>");
  });

  it("accepts values exactly at the cap and rejects one past it", () => {
    const run = (flag: string, value: string) => parseCliArgs(["app", flag, value]).kind;
    expect(run("--requests", "1000000")).toBe("run");
    expect(run("--requests", "1000001")).toBe("error");
    expect(run("--cycles", "100")).toBe("run");
    expect(run("--cycles", "101")).toBe("error");
    expect(run("--connections", "10000")).toBe("run");
    expect(run("--connections", "10001")).toBe("error");
    expect(run("--idle", "3600")).toBe("run");
    expect(run("--idle", "3601")).toBe("error");
  });

  it("names the cap and the offending value in the message", () => {
    expect(errorMessage(["app", "--cycles", "5000"])).toContain("capped at 100");
    expect(errorMessage(["app", "--cycles", "5000"])).toContain("got 5000");
  });

  it("accepts exactly 3 cycles and rejects 2 with the verdict rationale", () => {
    expect(parseCliArgs(["app", "--cycles", "3"]).kind).toBe("run");
    expect(errorMessage(["app", "--cycles", "2"])).toContain("at least 3 cycles");
  });

  // Repetitions cost a whole measurement each, so the cap is about the clock
  // rather than about memory: past ten, the runtime is the finding.
  it("bounds --repeat at both ends", () => {
    expect(parseCliArgs(["app", "--repeat", "1"]).kind).toBe("run");
    expect(parseCliArgs(["app", "--repeat", "10"]).kind).toBe("run");
    expect(errorMessage(["app", "--repeat", "0"])).toContain("positive integer");
    expect(errorMessage(["app", "--repeat", "11"])).toContain("capped at 10");
    expect(errorMessage(["app", "--repeat", "2.5"])).toContain("positive integer");
  });

  // The measured app used to be pinned at 512 MB with no way out: an app whose
  // legitimate working set is larger simply could not be measured.
  it("bounds --max-old-space at both ends", () => {
    expect(parseCliArgs(["app", "--max-old-space", "128"]).kind).toBe("run");
    expect(parseCliArgs(["app", "--max-old-space", "8192"]).kind).toBe("run");
    expect(errorMessage(["app", "--max-old-space", "64"])).toContain("at least 128 MB");
    expect(errorMessage(["app", "--max-old-space", "65537"])).toContain("capped at 65536");
  });

  it("honours --help and --version wherever they appear", () => {
    expect(parseCliArgs(["app", "--routes", "/x", "--help"]).kind).toBe("help");
    expect(parseCliArgs(["--help", "app"]).kind).toBe("help");
    expect(parseCliArgs(["app", "--cycles", "5", "-v"]).kind).toBe("version");
  });

  it("rejects fractional and non-numeric values", () => {
    expect(errorMessage(["app", "--cycles", "3.5"])).toContain("positive integer");
    expect(errorMessage(["app", "--idle", "abc"])).toContain('got "abc"');
  });
});

describe("helpText formatting", () => {
  const help = helpText("9.9.9");

  it("never runs a flag into its description", () => {
    // `--confirm-budget <minutes>Cap, for…`: a flag as wide as the column
    // left no space before the text.
    const options = help.slice(help.indexOf("Options:"), help.indexOf("Exit codes:"));
    const flagRows = options.split("\n").filter((row) => /^ {2}-/.test(row));
    expect(flagRows.length).toBeGreaterThan(10);
    for (const row of flagRows) {
      // Either the description follows after two spaces, or the row is the
      // flag alone and the description is on the next line.
      const body = row.slice(2).trimEnd();
      const flagAlone = /^(-\w, )?--[\w-]+( \S+)?$/.test(body);
      expect(body.includes("  ") || flagAlone, row).toBe(true);
    }
    expect(options).toContain(`  --confirm-budget <minutes>\n${" ".repeat(28)}`);
  });

  it("puts a first run before the full usage, and the common flags before the rest", () => {
    expect(help.indexOf("Start here:")).toBeLessThan(help.indexOf("Usage:"));
    expect(help).toContain("  next-leak . --quick ");
    const common = help.slice(help.indexOf("Options:"), help.indexOf("More options:"));
    const rest = help.slice(help.indexOf("More options:"), help.indexOf("Exit codes:"));
    for (const flag of ["--routes", "--quick", "--ci", "--requests", "--cycles", "--warmup", "--fail-on", "--output"]) {
      expect(common, flag).toContain(`  ${flag} `);
      expect(rest.split("\n").some((line) => line.startsWith(`  ${flag} `)), flag).toBe(false);
    }
    expect(common).not.toContain("--connections");
    expect(rest).toContain("  --connections");
    expect(rest).toContain("  -h, --help");
  });

  it("renders aliases, argument names and descriptions on one line each", () => {
    expect(help).toContain("  --routes <list>           Only measure these routes");
    expect(help).toContain("  -h, --help                Show this help");
    expect(help).toContain("  -v, --version             Print the version");
    expect(help).toContain("  --diff-all                Diff snapshots for stable routes too (slow)");
  });

  it("documents usage, the ritual and exit codes", () => {
    expect(help).toContain("next-leak <app-dir> [options]");
    expect(help).toContain('output: "standalone"');
    expect(help).toContain("warm-up → GC → baseline snapshot");
    expect(help).toContain("130 when");
  });
});

describe("parseCliArgs value normalisation", () => {
  it("rejects zero as a value", () => {
    for (const flag of ["--requests", "--cycles", "--connections", "--idle"]) {
      expect(parseCliArgs(["app", flag, "0"]).kind, flag).toBe("error");
    }
  });

  it("trims whitespace around route selectors", () => {
    const parsed = parseCliArgs(["app", "--routes", " /api , /dashboard "]);
    if (parsed.kind !== "run") throw new Error("expected run");
    expect(parsed.options.routes).toEqual(["/api", "/dashboard"]);
  });

  it("treats a malformed negative-looking value as a missing value", () => {
    const parsed = parseCliArgs(["app", "--requests", "--5"]);
    expect(parsed.kind).toBe("error");
  });
});

// The fast preset exists because a default run on a 60-route app is hours,
// and hours is where first-time users give up.
describe("--quick", () => {
  it("parses the flag and defaults to off", () => {
    const on = parseCliArgs(["/app", "--quick"]);
    const off = parseCliArgs(["/app"]);
    if (on.kind !== "run" || off.kind !== "run") throw new Error("expected run");
    expect(on.options.quick).toBe(true);
    expect(off.options.quick).toBe(false);
  });

  it("coexists with explicit overrides, which win downstream", () => {
    const parsed = parseCliArgs(["/app", "--quick", "--cycles", "6"]);
    if (parsed.kind !== "run") throw new Error("expected run");
    expect(parsed.options.quick).toBe(true);
    expect(parsed.options.cycles).toBe(6);
  });

  it("documents itself in the help text", () => {
    expect(helpText("0.0.0")).toContain("--quick");
  });
});

// A build fails before it can write the standalone bundle the default command
// needs, so measuring one has to be its own entry point.
describe("build command", () => {
  it("parses the app directory after the command", () => {
    const parsed = parseCliArgs(["build", "/app"]);
    if (parsed.kind !== "build") throw new Error("expected build");
    expect(parsed.options.appDir).toBe("/app");
  });

  it("leaves the default command untouched", () => {
    const parsed = parseCliArgs(["/app"]);
    expect(parsed.kind).toBe("run");
  });

  it("still reaches a directory that happens to be named build", () => {
    const parsed = parseCliArgs(["./build"]);
    expect(parsed.kind).toBe("run");
  });

  it("refuses --markdown, which is for a measured run", () => {
    expect(parseCliArgs(["build", "/app", "--markdown", "out.md"]).kind).toBe("error");
  });

  it("takes --output", () => {
    const parsed = parseCliArgs(["build", "/app", "--output", "/tmp/runs"]);
    if (parsed.kind !== "build") throw new Error("expected build");
    expect(parsed.options.output).toBe("/tmp/runs");
  });

  it("resolves a relative --output against the working directory", () => {
    const parsed = parseCliArgs(["/app", "--output", "runs"]);
    if (parsed.kind !== "run") throw new Error("expected run");
    expect(parsed.options.output).toBe(path.join(process.cwd(), "runs"));
  });

  it("rejects load-shaping flags by name instead of ignoring them", () => {
    // Silently dropping a flag someone typed is how a run ends up measuring
    // something other than what was asked for.
    const parsed = parseCliArgs(["build", "/app", "--connections", "50"]);
    if (parsed.kind !== "error") throw new Error("expected error");
    expect(parsed.message).toContain("--connections");
    expect(parsed.message).toContain("does not apply");
  });

  it("rejects every run-only flag", () => {
    for (const flag of [["--quick"], ["--diff-all"], ["--no-resolve"], ["--cycles", "6"]]) {
      const parsed = parseCliArgs(["build", "/app", ...flag]);
      expect(parsed.kind).toBe("error");
    }
  });

  it("rejects --attribute on a run instead of ignoring it", () => {
    // The same rule in the other direction: a run attributes on its own, and
    // someone who typed the flag is expecting it to change something.
    const parsed = parseCliArgs(["/app", "--attribute"]);
    if (parsed.kind !== "error") throw new Error("expected error");
    expect(parsed.message).toContain("--attribute");
    expect(parsed.message).toContain("next-leak build");
  });

  it("shows help when the command has no directory", () => {
    expect(parseCliArgs(["build"]).kind).toBe("help");
  });

  it("documents both commands in the help text", () => {
    const help = helpText("0.0.0");
    expect(help).toContain("next-leak build <app-dir>");
    expect(help).toContain("measure the memory of \"next build\"");
    expect(help).toContain("do not apply to it");
  });
});

describe("--write-config", () => {
  it("parses the flag and defaults to off", () => {
    const on = parseCliArgs(["/app", "--write-config"]);
    const off = parseCliArgs(["/app"]);
    if (on.kind !== "run" || off.kind !== "run") throw new Error("expected run");
    expect(on.options.writeConfig).toBe(true);
    expect(off.options.writeConfig).toBe(false);
  });

  it("documents itself, including that it never overwrites", () => {
    const help = helpText("0.0.0");
    expect(help).toContain("--write-config");
    expect(help).toContain("never overwrites");
  });

  it("does not apply to the build command", () => {
    expect(parseCliArgs(["build", "/app", "--write-config"]).kind).toBe("error");
  });
});

describe("--warmup", () => {
  it("parses the size and documents its default", () => {
    const parsed = parseCliArgs(["/app", "--warmup", "20"]);
    if (parsed.kind !== "run") throw new Error("expected run");
    expect(parsed.options.warmupRequests).toBe(20);
    expect(helpText("0.0.0")).toContain("default 200");
  });

  it("says why someone would lower it", () => {
    // The right amount is a property of the app's caches, not of the tool: on
    // an app that caches per request, warm-up fills the cache the baseline
    // then measures.
    expect(helpText("0.0.0")).toContain("cache per request");
  });

  it("rejects nonsense like every other numeric flag", () => {
    expect(parseCliArgs(["/app", "--warmup", "0"]).kind).toBe("error");
    expect(parseCliArgs(["/app", "--warmup", "abc"]).kind).toBe("error");
  });
});

describe("--node", () => {
  it("takes one or more binaries, made absolute when given as a path", () => {
    const parsed = parseCliArgs(["app", "--node", "/opt/node22/bin/node, ./bin/node,node"]);
    if (parsed.kind !== "run") throw new Error(`expected run, got ${parsed.kind}`);

    expect(parsed.options.node).toEqual([
      "/opt/node22/bin/node",
      path.resolve("./bin/node"),
      "node",
    ]);
  });

  it("needs at least one binary", () => {
    expect(parseCliArgs(["app", "--node", " , "])).toEqual({
      kind: "error",
      message: 'option "--node" needs at least one path to a Node binary',
    });
  });

  it("refuses several binaries with --repeat", () => {
    const parsed = parseCliArgs(["app", "--node", "/a/node,/b/node", "--repeat", "2"]);

    expect(parsed.kind).toBe("error");
    expect(parsed.kind === "error" && parsed.message).toContain("cannot be combined");
  });

  it("allows one binary with --repeat, and several with --repeat 1", () => {
    expect(parseCliArgs(["app", "--node", "/a/node", "--repeat", "2"]).kind).toBe("run");
    expect(parseCliArgs(["app", "--node", "/a/node,/b/node", "--repeat", "1"]).kind).toBe("run");
  });

  it("is refused by the build command like any run-only option", () => {
    const parsed = parseCliArgs(["build", "app", "--node", "/a/node"]);

    expect(parsed).toEqual({
      kind: "error",
      message: 'option "--node" shapes HTTP load and does not apply to "next-leak build" — see --help',
    });
  });

  it("is listed in --help", () => {
    expect(helpText("0.0.0")).toContain("--node <paths>");
  });
});

describe("the dev command", () => {
  it("runs on next dev and takes the server-run options", () => {
    const parsed = parseCliArgs(["dev", "./app", "--routes", "/,/dynamic", "--requests", "400"]);
    if (parsed.kind !== "run") throw new Error(`expected run, got ${parsed.kind}`);

    expect(parsed.options.dev).toBe(true);
    expect(parsed.options.appDir).toBe("./app");
    expect(parsed.options.routes).toEqual(["/", "/dynamic"]);
    expect(parsed.options.requests).toBe(400);
  });

  it("still reaches a directory named dev as a server run", () => {
    const parsed = parseCliArgs(["./dev"]);

    expect(parsed.kind === "run" && parsed.options.dev).toBe(false);
  });

  it("refuses the build-only option like a server run does", () => {
    expect(parseCliArgs(["dev", "app", "--attribute"]).kind).toBe("error");
  });

  it("is described in --help", () => {
    expect(helpText("0.0.0")).toContain('next-leak dev <app-dir> [options]    measure "next dev"');
  });
});

describe("next-leak bisect", () => {
  it("takes a range, one route and the run options", () => {
    const parsed = parseCliArgs([
      "bisect", "app", "--next", "16.4.2..16.4.3", "--routes", "/blog/[slug]", "--canary",
      "--requests", "300", "--cycles", "4",
    ]);
    if (parsed.kind !== "bisect") throw new Error(`expected bisect, got ${parsed.kind}`);
    expect(parsed.options.range).toEqual({ good: "16.4.2", bad: "16.4.3" });
    expect(parsed.options.route).toBe("/blog/[slug]");
    expect(parsed.options.canary).toBe(true);
    expect(parsed.options.requests).toBe(300);
    expect(parsed.options.cycles).toBe(4);
    expect(parsed.options.appDir).toBe("app");
    expect(parsed.options.mode).toBe("server");
  });

  it("bisects next build with --build, without a route or load options", () => {
    const parsed = parseCliArgs(["bisect", "app", "--next", "16.3.8..16.4.0", "--build", "--canary"]);
    if (parsed.kind !== "bisect") throw new Error(`expected bisect, got ${parsed.kind}`);
    expect(parsed.options.mode).toBe("build");
    expect(parsed.options.route).toBe("next build");
    expect(parsed.options.canary).toBe(true);
    expect(parseCliArgs(["bisect", "app", "--next", "16.3.8..16.4.0", "--build", "--routes", "/x"])).toEqual({
      kind: "error",
      message: 'option "--routes" shapes HTTP load and does not apply to "next-leak bisect --build"',
    });
  });

  it("bisects next dev with --dev, on one route", () => {
    const parsed = parseCliArgs(["bisect", "app", "--next", "16.3.0..16.3.5", "--dev", "--routes", "/api/x"]);
    if (parsed.kind !== "bisect") throw new Error(`expected bisect, got ${parsed.kind}`);
    expect(parsed.options.mode).toBe("dev");
    expect(parsed.options.route).toBe("/api/x");
    expect(parseCliArgs(["bisect", "app", "--next", "16.3.0..16.3.5", "--dev", "--build"])).toEqual({
      kind: "error",
      message: '"--build" and "--dev" are two different bisects — pick one',
    });
    expect(helpText("0.0.0")).toContain("--routes <route> --dev [options]");
  });

  it("needs --next, a valid range and exactly one route", () => {
    expect(parseCliArgs(["bisect", "app", "--routes", "/x"])).toEqual({
      kind: "error",
      message: '"next-leak bisect" needs --next <good>..<bad> (e.g. --next 16.4.2..16.4.3) or --node-range <good>..<bad>',
    });
    expect(parseCliArgs(["bisect", "app", "--next", "16.4.3..16.4.2", "--routes", "/x"])).toEqual({
      kind: "error",
      message: 'option "--next": the good end (16.4.3) has to come before the bad end (16.4.2)',
    });
    const oneRoute = '"next-leak bisect" measures one route — pass it with --routes, e.g. --routes /blog/[slug]';
    expect(parseCliArgs(["bisect", "app", "--next", "16.4.2..16.4.3"])).toEqual({ kind: "error", message: oneRoute });
    expect(parseCliArgs(["bisect", "app", "--next", "16.4.2..16.4.3", "--routes", "/a,/b"])).toEqual({
      kind: "error",
      message: oneRoute,
    });
  });

  it("refuses what does not apply to a bisect", () => {
    const base = ["bisect", "app", "--next", "16.4.2..16.4.3", "--routes", "/x"];
    for (const flag of ["--self-check", "--write-config", "--attribute"]) {
      expect(parseCliArgs([...base, flag]).kind).toBe("error");
    }
    for (const ignored of [["--only-regressions"], ["--budget", "5"], ["--budget", "0"], ["--all"]]) {
      expect(parseCliArgs([...base, ...ignored]), ignored[0]).toMatchObject({
        kind: "error",
        message: expect.stringContaining("--only-regressions, --budget, --all"),
      });
    }
    expect(parseCliArgs([...base, "--repeat", "3"])).toEqual({
      kind: "error",
      message: '"next-leak bisect" takes one --node binary and no --repeat',
    });
    expect(parseCliArgs([...base, "--node", "/a/node,/b/node"]).kind).toBe("error");
  });

  it("keeps --next and --canary to the bisect", () => {
    expect(parseCliArgs(["app", "--next", "16.4.2..16.4.3"])).toEqual({
      kind: "error",
      message:
        'options "--next", "--node-range", "--canary", "--build", "--dev" and "--no-github" apply only to "next-leak bisect" — ' +
        'to measure next dev, run "next-leak dev <app-dir>"',
    });
    expect(parseCliArgs(["app", "--canary"]).kind).toBe("error");
    expect(parseCliArgs(["app", "--build"]).kind).toBe("error");
    expect(parseCliArgs(["app", "--dev"]).kind).toBe("error");
    expect(parseCliArgs(["dev", "app", "--dev"]).kind).toBe("error");
  });

  it("bisects Node.js releases with --node-range, on one route of the existing build", () => {
    const parsed = parseCliArgs(["bisect", "app", "--node-range", "22.12.0..22.20.0", "--routes", "/x", "--cycles", "8"]);
    if (parsed.kind !== "bisect") throw new Error(`expected bisect, got ${parsed.kind}`);
    expect(parsed.options.subject).toBe("node");
    expect(parsed.options.range).toEqual({ good: "22.12.0", bad: "22.20.0" });
    expect(parsed.options.route).toBe("/x");
    expect(parsed.options.cycles).toBe(8);
    expect(parseCliArgs(["bisect", "app", "--node-range", "22..24", "--routes", "/x"])).toEqual({
      kind: "error",
      message: 'option "--node-range": "22..24" needs two exact Node.js versions, e.g. 22.12.0..22.20.0',
    });
    const fixedBuild =
      '"--node-range" bisects Node.js with the app\'s build fixed; --next, --canary, --build and --dev do not apply';
    for (const extra of [["--next", "16.4.2..16.4.3"], ["--canary"], ["--build"], ["--dev"]]) {
      expect(parseCliArgs(["bisect", "app", "--node-range", "22.12.0..22.20.0", "--routes", "/x", ...extra])).toEqual({
        kind: "error",
        message: fixedBuild,
      });
    }
    expect(parseCliArgs(["bisect", "app", "--node-range", "22.12.0..22.20.0", "--routes", "/x", "--node", "/n"])).toEqual({
      kind: "error",
      message: '"--node-range" picks the Node binaries itself; drop --node',
    });
    expect(parseCliArgs(["bisect", "app", "--node-range", "22.12.0..22.20.0"]).kind).toBe("error");
    expect(parseCliArgs(["app", "--node-range", "22.12.0..22.20.0"]).kind).toBe("error");
  });

  it("keeps GitHub out of a bisect with --no-github", () => {
    const parsed = parseCliArgs(["bisect", "app", "--next", "16.4.2..16.4.3", "--routes", "/x", "--no-github"]);
    if (parsed.kind !== "bisect") throw new Error(`expected bisect, got ${parsed.kind}`);
    expect(parsed.options.noGithub).toBe(true);
    expect(parseCliArgs(["app", "--no-github"]).kind).toBe("error");
    expect(helpText("0.0.0")).toContain("--no-github");
  });

  it("keeps snapshots or bounds the runs kept when asked", () => {
    const parsed = parseCliArgs(["app", "--keep-snapshots", "--keep-runs", "5"]);
    if (parsed.kind !== "run") throw new Error(`expected run, got ${parsed.kind}`);
    expect(parsed.options.keepSnapshots).toBe(true);
    expect(parsed.options.keepRuns).toBe(5);
    expect(parseCliArgs(["app", "--keep-runs", "0"])).toEqual({
      kind: "error",
      message: 'option "--keep-runs" needs a positive integer, got "0"',
    });
  });

  it("shows help without an app directory", () => {
    expect(parseCliArgs(["bisect"])).toEqual({ kind: "help" });
  });
});

describe("--fail-on and --json", () => {
  it("parse on a server run and on dev", () => {
    const parsed = parseCliArgs(["app", "--fail-on", "leak, saturating,leak", "--json"]);
    expect(parsed.kind === "run" && parsed.options.failOn).toEqual(["leak", "saturating"]);
    expect(parsed.kind === "run" && parsed.options.json).toBe(true);
    const dev = parseCliArgs(["dev", "app", "--fail-on", "pressure"]);
    expect(dev.kind === "run" && dev.options.failOn).toEqual(["pressure"]);
  });

  it("reject a verdict that does not exist, and stable", () => {
    expect(parseCliArgs(["app", "--fail-on", "leaks"])).toEqual({
      kind: "error",
      message: 'option "--fail-on" takes leak, saturating, pressure, inconclusive — got "leaks"',
    });
    expect(parseCliArgs(["app", "--fail-on", "stable"]).kind).toBe("error");
    expect(parseCliArgs(["app", "--fail-on", ","]).kind).toBe("error");
  });

  it("do not apply to a build or a bisect", () => {
    expect(parseCliArgs(["build", "app", "--json"])).toMatchObject({ kind: "error", message: expect.stringContaining('"--json"') });
    expect(parseCliArgs(["bisect", "app", "--next", "16.4.2..16.4.3", "--routes", "/x", "--fail-on", "leak"])).toMatchObject({
      kind: "error",
      message: expect.stringContaining("--fail-on, --json, --markdown, --compare, --only-regressions, --budget, --all, --compile, --edits and --server do not apply"),
    });
  });
});

describe("analyze", () => {
  it("takes two snapshots, --app and --json", () => {
    const parsed = parseCliArgs(["analyze", "a.heapsnapshot", "b.heapsnapshot", "--app", "app", "--json"]);
    expect(parsed).toEqual({
      kind: "analyze",
      options: { baseline: "a.heapsnapshot", after: "b.heapsnapshot", appDir: path.resolve("app"), json: true },
    });
    expect(parseCliArgs(["analyze", "a", "b"])).toMatchObject({ kind: "analyze", options: { appDir: null, json: false } });
  });

  it("refuses one file, three files, load flags and an empty --app", () => {
    expect(parseCliArgs(["analyze", "a"]).kind).toBe("error");
    expect(parseCliArgs(["analyze", "a", "b", "c"]).kind).toBe("error");
    expect(parseCliArgs(["analyze", "a", "b", "--cycles", "4"])).toMatchObject({
      kind: "error",
      message: expect.stringContaining('"--cycles" does not apply to "next-leak analyze"'),
    });
    expect(parseCliArgs(["analyze", "a", "b", "--app"]).kind).toBe("error");
  });
});

describe("--server", () => {
  it("is made absolute on a server run", () => {
    const parsed = parseCliArgs(["app", "--server", "server.js"]);
    expect(parsed.kind === "run" && parsed.options.server).toBe(path.resolve("server.js"));
  });

  it("does not apply to dev, build or bisect", () => {
    expect(parseCliArgs(["dev", "app", "--server", "server.js"])).toMatchObject({
      kind: "error",
      message: expect.stringContaining('"--server" does not apply to "next-leak dev"'),
    });
    expect(parseCliArgs(["build", "app", "--server", "server.js"]).kind).toBe("error");
    expect(parseCliArgs(["bisect", "app", "--next", "16.4.2..16.4.3", "--routes", "/x", "--server", "s.js"]).kind).toBe("error");
  });
});

describe("dev --edits", () => {
  const message = (argv: string[]): string => {
    const parsed = parseCliArgs(argv);
    return parsed.kind === "error" ? parsed.message : parsed.kind;
  };

  it("takes a count and next dev flags without dashes", () => {
    expect(parseCliArgs(["dev", "app", "--edits", "30", "--dev-flags", "webpack,no-server-fast-refresh"])).toMatchObject({
      kind: "run",
      options: { dev: true, edits: 30, devFlags: ["webpack", "no-server-fast-refresh"] },
    });
  });

  it("takes --only-regressions only with --compare and --fail-on", () => {
    expect(message(["app", "--only-regressions"])).toContain('"--only-regressions" needs --compare and --fail-on');
    expect(message(["app", "--only-regressions", "--compare", "base.json"])).toContain("needs --compare and --fail-on");
    const parsed = parseCliArgs(["app", "--only-regressions", "--compare", "base.json", "--fail-on", "leak"]);
    expect(parsed.kind === "run" && parsed.options.onlyRegressions).toBe(true);
  });

  it("applies only to next-leak dev, and not together with --compile", () => {
    expect(message(["app", "--edits", "5"])).toContain('"--edits" applies only to "next-leak dev"');
    expect(message(["dev", "app", "--edits", "5", "--compile"])).toContain("two measurements");
    expect(message(["build", "app", "--edits", "5"])).toContain('"--edits"');
    expect(message(["bisect", "app", "--next", "16.4.2..16.4.3", "--routes", "/x", "--edits", "5"])).toContain(
      "--edits and --server do not apply"
    );
  });

  it("rejects the options that shape a load, a second node and a count out of range", () => {
    expect(message(["dev", "app", "--edits", "5", "--requests", "100"])).toContain(
      '"--requests" shapes the per-route load, which "next-leak dev --edits" does not send'
    );
    expect(message(["dev", "app", "--edits", "5", "--node", "a,b"])).toContain('"next-leak dev --edits" takes one --node binary');
    expect(message(["dev", "app", "--edits", "0"])).toContain("positive integer");
    expect(message(["dev", "app", "--edits", "5000"])).toContain("capped at 1000");
  });

  it("takes --dev-flags only with next-leak dev, and only flag names", () => {
    expect(message(["app", "--dev-flags", "webpack"])).toContain('applies only to "next-leak dev"');
    expect(parseCliArgs(["dev", "app", "--dev-flags", "webpack"])).toMatchObject({ kind: "run", options: { devFlags: ["webpack"] } });
    expect(message(["dev", "app", "--compile", "--dev-flags", "webpack"])).toBe("run");
    expect(message(["dev", "app", "--edits", "5", "--dev-flags", "port=1;rm"])).toContain("without their dashes");
  });

  it("keeps the --compile conflicts", () => {
    expect(message(["app", "--compile"])).toContain('"--compile" applies only to "next-leak dev"');
    expect(message(["dev", "app", "--compile", "--cycles", "5"])).toContain('"next-leak dev --compile" does not send');
  });
});

describe("--markdown", () => {
  it("resolves the file against the working directory", () => {
    const parsed = parseCliArgs(["app", "--markdown", "summary.md"]);
    if (parsed.kind !== "run") throw new Error("expected a run");
    expect(parsed.options.markdown).toBe(path.resolve("summary.md"));
  });

  it("needs a file and does not apply to the dev modes or bisect", () => {
    expect(parseCliArgs(["app", "--markdown"]).kind).toBe("error");
    expect(parseCliArgs(["dev", "app", "--compile", "--markdown", "x.md"]).kind).toBe("error");
    expect(parseCliArgs(["bisect", "app", "--next", "16.4.2..16.4.3", "--routes", "/", "--markdown", "x.md"]).kind).toBe("error");
  });
});

describe("--compare", () => {
  it("resolves the base run.json and is for measured runs only", () => {
    const parsed = parseCliArgs(["app", "--compare", "base/run.json"]);
    if (parsed.kind !== "run") throw new Error("expected a run");
    expect(parsed.options.compare).toBe(path.resolve("base/run.json"));
    expect(parseCliArgs(["build", "app", "--compare", "x.json"]).kind).toBe("error");
    expect(parseCliArgs(["dev", "app", "--edits", "10", "--compare", "x.json"]).kind).toBe("error");
    expect(parseCliArgs(["bisect", "app", "--next", "16.4.2..16.4.3", "--routes", "/", "--compare", "x.json"]).kind).toBe("error");
  });
});
