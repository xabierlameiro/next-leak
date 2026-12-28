import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildFailureReason,
  SECURITY_STOP_REASON,
  installCommand,
  lastLines,
  packageManagerOf,
  pinNext,
  prepareWorkspace,
  spawnExec,
  type Exec,
} from "./bisect-workspace.js";

let app: string;
let root: string;

beforeEach(async () => {
  app = await mkdtemp(path.join(tmpdir(), "next-leak-bisect-app-"));
  root = await mkdtemp(path.join(tmpdir(), "next-leak-bisect-root-"));
  await writeFile(
    path.join(app, "package.json"),
    JSON.stringify({ dependencies: { next: "16.4.6", react: "19.2.0" } })
  );
  await mkdir(path.join(app, "app"), { recursive: true });
  await writeFile(path.join(app, "app", "page.tsx"), "export default function Page() {}");
  for (const dir of ["node_modules", ".next", ".next-leak", ".git"]) {
    await mkdir(path.join(app, dir, "inner"), { recursive: true });
  }
});

afterEach(async () => {
  await rm(app, { recursive: true, force: true });
  await rm(root, { recursive: true, force: true });
});

/** An exec that records its calls and answers each with the next result. */
function recorder(results: Array<{ code: number | null; output: string }> = []) {
  const calls: Array<{ command: string; args: readonly string[]; cwd: string }> = [];
  const exec: Exec = async (command, args, cwd) => {
    calls.push({ command, args, cwd });
    return results.shift() ?? { code: 0, output: "" };
  };
  return { calls, exec };
}

describe("pinNext", () => {
  it("pins next and the packages released with it, nothing else", () => {
    const pinned = pinNext(
      {
        name: "app",
        dependencies: { next: "^16.4.0", react: "19.2.0", "@next/third-parties": "16.4.0" },
        devDependencies: { "eslint-config-next": "16.4.0", typescript: "5.9.0" },
      },
      "16.4.3"
    );
    expect(pinned).toEqual({
      name: "app",
      dependencies: { next: "16.4.3", react: "19.2.0", "@next/third-parties": "16.4.3" },
      devDependencies: { "eslint-config-next": "16.4.3", typescript: "5.9.0" },
    });
  });

  it("pins the overrides that would win over the dependency", () => {
    const pinned = pinNext(
      {
        dependencies: { next: "16.4.6" },
        overrides: { next: "16.4.6", semver: "7.0.0", foo: { next: "16.4.6" } },
        resolutions: { "@next/env": "16.4.6" },
        pnpm: { overrides: { next: "16.4.6" }, neverBuiltDependencies: [] },
      },
      "16.4.3"
    );
    expect(pinned).toEqual({
      dependencies: { next: "16.4.3" },
      overrides: { next: "16.4.3", semver: "7.0.0", foo: { next: "16.4.6" } },
      resolutions: { "@next/env": "16.4.3" },
      pnpm: { overrides: { next: "16.4.3" }, neverBuiltDependencies: [] },
    });
  });

  it("leaves a package.json without dependencies as it is", () => {
    expect(pinNext({ name: "x", dependencies: null }, "1.0.0")).toEqual({ name: "x", dependencies: null });
  });
});

describe("packageManagerOf", () => {
  it("follows the lockfile, npm without one", async () => {
    expect(await packageManagerOf(app)).toBe("npm");
    await writeFile(path.join(app, "yarn.lock"), "");
    expect(await packageManagerOf(app)).toBe("yarn");
    await writeFile(path.join(app, "pnpm-lock.yaml"), "");
    expect(await packageManagerOf(app)).toBe("pnpm");
  });
});

describe("installCommand", () => {
  it("never freezes the lockfile and never runs install scripts", () => {
    expect(installCommand("pnpm")).toEqual({
      command: "pnpm",
      args: ["install", "--no-frozen-lockfile", "--ignore-scripts"],
    });
    expect(installCommand("yarn")).toEqual({
      command: "yarn",
      args: ["install", "--no-immutable", "--ignore-scripts"],
    });
    expect(installCommand("npm")).toEqual({
      command: "npm",
      args: ["install", "--ignore-scripts", "--no-audit", "--no-fund"],
    });
  });
});

describe("prepareWorkspace", () => {
  it("copies the app without what an install or build remakes, pins next, installs and builds", async () => {
    const { calls, exec } = recorder();
    const progress: string[] = [];
    const result = await prepareWorkspace({
      appDir: app,
      version: "16.4.3",
      root,
      exec,
      onProgress: (line) => progress.push(line),
    });

    const dir = path.join(root, "next-16.4.3");
    expect(result).toEqual({ ok: true, dir, reused: false });
    expect((await readdir(dir)).sort()).toEqual([".next-leak-bisect.json", "app", "package.json"]);
    expect(JSON.parse(await readFile(path.join(dir, "package.json"), "utf8")).dependencies.next).toBe("16.4.3");
    expect(calls).toEqual([
      { command: "npm", args: ["install", "--ignore-scripts", "--no-audit", "--no-fund"], cwd: dir },
      {
        command: process.execPath,
        args: [path.join(dir, "node_modules", "next", "dist", "bin", "next"), "build"],
        cwd: dir,
      },
    ]);
    expect(progress).toEqual(["next 16.4.3: installing with npm", "next 16.4.3: building"]);
    // The user's app is untouched.
    expect(JSON.parse(await readFile(path.join(app, "package.json"), "utf8")).dependencies.next).toBe("16.4.6");
  });

  it.each([
    ["the default output directory", [".next-leak", "bisect-16.4.2-16.4.6", "workspaces"]],
    ["an output directory of the app's own", ["tmp", "bisect", "workspaces"]],
  ])("copies the app into %s, inside the app itself", async (_name, inside) => {
    const { exec } = recorder();
    const nested = path.join(app, ...inside);
    await mkdir(path.join(app, "tmp"), { recursive: true });
    await writeFile(path.join(app, "tmp", "notes.txt"), "kept");
    await mkdir(path.join(app, "packages", "ui", "node_modules"), { recursive: true });
    await writeFile(path.join(app, "packages", "ui", "index.ts"), "");

    for (const version of ["16.4.2", "16.4.3"]) {
      const result = await prepareWorkspace({ appDir: app, version, root: nested, exec });

      expect(result).toEqual({ ok: true, dir: path.join(nested, `next-${version}`), reused: false });
      expect((await readdir(result.dir)).sort()).toEqual([
        ".next-leak-bisect.json",
        "app",
        "package.json",
        "packages",
        "tmp",
      ]);
      expect(await readdir(path.join(result.dir, "app"))).toEqual(["page.tsx"]);
      expect(await readdir(path.join(result.dir, "packages", "ui"))).toEqual(["index.ts"]);
      expect(await readFile(path.join(result.dir, "tmp", "notes.txt"), "utf8")).toBe("kept");
      // The version prepared before this one is not copied into it.
      await expect(readdir(path.join(result.dir, ...inside))).rejects.toThrow("ENOENT");
    }
  });

  it("leaves out what this bisect and earlier ones wrote inside the app", async () => {
    const { exec } = recorder();
    // An earlier bisect that finished, one that was interrupted, and this one's measurements.
    const finished = path.join(app, "old");
    const interrupted = path.join(app, "cut", "workspaces");
    const current = path.join(app, "now");
    for (const dir of [path.join(finished, "runs"), path.join(current, "runs", "next-16.4.2")]) {
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "after.heapsnapshot"), "{}");
    }
    await writeFile(path.join(finished, "bisect.json"), "{}");
    await prepareWorkspace({ appDir: app, version: "16.0.0", root: interrupted, exec });

    const result = await prepareWorkspace({
      appDir: app,
      version: "16.4.3",
      root: path.join(current, "workspaces"),
      exec,
    });

    const copied = await readdir(result.dir, { recursive: true });
    expect(copied.sort()).toEqual([
      ".next-leak-bisect.json",
      "app",
      path.join("app", "page.tsx"),
      "cut",
      path.join("cut", "workspaces"),
      "now",
      "package.json",
    ]);
  });

  it("reuses a workspace built for the same version", async () => {
    await prepareWorkspace({ appDir: app, version: "16.4.3", root, exec: recorder().exec });
    const again = recorder();
    const progress: string[] = [];
    const result = await prepareWorkspace({
      appDir: app,
      version: "16.4.3",
      root,
      exec: again.exec,
      onProgress: (line) => progress.push(line),
    });
    expect(result).toMatchObject({ ok: true, reused: true });
    expect(again.calls).toEqual([]);
    expect(progress).toEqual(["next 16.4.3: reusing the workspace prepared before"]);
  });

  it("stops after the install when the build is measured separately, and reuses it either way", async () => {
    const first = recorder();
    const result = await prepareWorkspace({ appDir: app, version: "16.4.3", root, build: false, exec: first.exec });
    expect(result).toMatchObject({ ok: true, reused: false });
    expect(first.calls.map((call) => call.command)).toEqual(["npm"]);

    // Installed but not built: good enough for another build bisect, not for a server one.
    const again = recorder();
    expect(
      await prepareWorkspace({ appDir: app, version: "16.4.3", root, build: false, exec: again.exec })
    ).toMatchObject({ reused: true });
    const server = recorder();
    expect(
      await prepareWorkspace({ appDir: app, version: "16.4.3", root, exec: server.exec })
    ).toMatchObject({ ok: true, reused: false });
    expect(server.calls).toHaveLength(2);

    // Built: good for both.
    const afterBuild = recorder();
    expect(
      await prepareWorkspace({ appDir: app, version: "16.4.3", root, build: false, exec: afterBuild.exec })
    ).toMatchObject({ reused: true });
  });

  it("does not build a workspace that got another version than the one asked for", async () => {
    const calls: string[] = [];
    const exec: Exec = async (command, _args, cwd) => {
      calls.push(command);
      await mkdir(path.join(cwd, "node_modules", "next"), { recursive: true });
      await writeFile(path.join(cwd, "node_modules", "next", "package.json"), JSON.stringify({ version: "16.4.6" }));
      return { code: 0, output: "" };
    };
    expect(await prepareWorkspace({ appDir: app, version: "16.4.3", root, exec })).toMatchObject({
      ok: false,
      stage: "install",
      reason: expect.stringContaining("npm installed next 16.4.6"),
    });
    expect(calls).toEqual(["npm"]);
    expect(await prepareWorkspace({ appDir: app, version: "16.4.6", root, exec })).toMatchObject({ ok: true });
  });

  it("starts over when the workspace was left half-built", async () => {
    const dir = path.join(root, "next-16.4.3");
    await mkdir(path.join(dir, "stale"), { recursive: true });
    await writeFile(path.join(dir, ".next-leak-bisect.json"), JSON.stringify({ version: "16.4.2" }));
    const { calls, exec } = recorder();
    const result = await prepareWorkspace({ appDir: app, version: "16.4.3", root, exec });
    expect(result).toMatchObject({ ok: true, reused: false });
    expect(calls).toHaveLength(2);
    expect(await readdir(dir)).not.toContain("stale");
  });

  it("reports an install or build that fails, with the end of its output", async () => {
    const failedInstall = await prepareWorkspace({
      appDir: app,
      version: "16.4.3",
      root,
      exec: recorder([{ code: 1, output: "resolving\nERR_PNPM_NO_MATCHING_VERSION" }]).exec,
    });
    expect(failedInstall).toMatchObject({
      ok: false,
      stage: "install",
      reason: "resolving\nERR_PNPM_NO_MATCHING_VERSION",
    });

    const failedBuild = await prepareWorkspace({
      appDir: app,
      version: "16.4.4",
      root,
      exec: recorder([{ code: 0, output: "" }, { code: null, output: "Killed" }]).exec,
    });
    expect(failedBuild).toMatchObject({ ok: false, stage: "build", reason: "Killed" });
    // Not marked built, so the next bisect tries it again.
    expect(await readdir(path.join(root, "next-16.4.4"))).not.toContain(".next-leak-bisect.json");
  });
});

describe("buildFailureReason", () => {
  it("names Next's security stop instead of dumping its output", () => {
    expect(buildFailureReason("x\nError [SecurityFatalError]: Your version ...")).toMatch(
      /^Next stopped the build to recommend a security upgrade/
    );
    expect(buildFailureReason("a\nType error")).toBe("a\nType error");
  });

  it("reports a build stopped that way from a workspace", async () => {
    const result = await prepareWorkspace({
      appDir: app,
      version: "16.4.0",
      root,
      exec: recorder([{ code: 0, output: "" }, { code: 1, output: "Error [SecurityFatalError]: ..." }]).exec,
    });
    expect(result).toMatchObject({ ok: false, stage: "build", reason: SECURITY_STOP_REASON });
  });
});

describe("lastLines", () => {
  it("keeps the tail", () => {
    expect(lastLines("a\nb\nc\nd\n", 2)).toBe("c\nd");
    expect(lastLines("only")).toBe("only");
  });
});

describe("spawnExec", () => {
  it("returns the exit code and both streams, never throwing", async () => {
    const ok = await spawnExec(process.execPath, ["-e", "console.log('out'); console.error('err')"], root);
    expect(ok.code).toBe(0);
    expect(ok.output).toContain("out");
    expect(ok.output).toContain("err");
    const failed = await spawnExec(process.execPath, ["-e", "process.exit(3)"], root);
    expect(failed.code).toBe(3);
    const missing = await spawnExec("/nonexistent/command", [], root);
    expect(missing.code).toBeNull();
    expect(missing.output).toContain("ENOENT");
  });
});
