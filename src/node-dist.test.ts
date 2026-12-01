import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  checksumOf,
  fetchNodeReleases,
  hasNodeRelease,
  installNode,
  nodeArchiveFor,
  nodeCacheDir,
  nodeVersionsBetween,
  type NodeRelease,
} from "./node-dist.js";

const RELEASES: NodeRelease[] = [
  { version: "v24.0.0", files: ["linux-x64", "osx-arm64-tar"] },
  { version: "v23.0.0", files: ["linux-x64"] },
  { version: "v22.21.0-rc.1", files: ["linux-x64"] },
  { version: "v22.20.0", files: ["linux-x64", "osx-arm64-tar"] },
  { version: "v22.19.0", files: ["osx-arm64-tar"] },
  { version: "v22.18.0", files: ["linux-x64", "osx-arm64-tar"] },
  { version: "v22.12.0", files: ["linux-x64", "osx-arm64-tar"] },
];

describe("nodeArchiveFor", () => {
  it("names the tarball nodejs.org publishes for Linux and macOS", () => {
    expect(nodeArchiveFor("linux", "x64")?.archive("22.20.0")).toBe("node-v22.20.0-linux-x64.tar.xz");
    expect(nodeArchiveFor("linux", "arm64")?.indexFile).toBe("linux-arm64");
    expect(nodeArchiveFor("darwin", "arm64")).toMatchObject({ indexFile: "osx-arm64-tar" });
    expect(nodeArchiveFor("darwin", "arm64")?.archive("24.0.0")).toBe("node-v24.0.0-darwin-arm64.tar.xz");
  });

  it("has none for Windows or other CPUs", () => {
    expect(nodeArchiveFor("win32", "x64")).toBeNull();
    expect(nodeArchiveFor("linux", "ppc64")).toBeNull();
  });
});

describe("nodeVersionsBetween", () => {
  it("lists the releases after the good end up to the bad one, for this platform, without prereleases", () => {
    expect(nodeVersionsBetween(RELEASES, { good: "22.12.0", bad: "24.0.0" }, "linux-x64")).toEqual([
      "22.18.0",
      "22.20.0",
      "23.0.0",
      "24.0.0",
    ]);
    expect(nodeVersionsBetween(RELEASES, { good: "22.12.0", bad: "22.20.0" }, "osx-arm64-tar")).toEqual([
      "22.18.0",
      "22.19.0",
      "22.20.0",
    ]);
  });

  it("knows which releases exist for the platform", () => {
    expect(hasNodeRelease(RELEASES, "22.19.0", "osx-arm64-tar")).toBe(true);
    expect(hasNodeRelease(RELEASES, "22.19.0", "linux-x64")).toBe(false);
    expect(hasNodeRelease(RELEASES, "22.13.0", "linux-x64")).toBe(false);
  });
});

describe("fetchNodeReleases", () => {
  it("reads nodejs.org's list, and says when it cannot", async () => {
    const urls: string[] = [];
    const releases = await fetchNodeReleases(async (url) => {
      urls.push(url);
      return new Response(JSON.stringify(RELEASES));
    });
    expect(urls).toEqual(["https://nodejs.org/dist/index.json"]);
    expect(releases).toHaveLength(RELEASES.length);
    await expect(fetchNodeReleases(async () => new Response("", { status: 503 }))).rejects.toThrow(
      "nodejs.org answered 503 for its release list"
    );
    await expect(fetchNodeReleases(async () => new Response("{}"))).rejects.toThrow("is not a list");
  });
});

describe("nodeCacheDir", () => {
  it("lives under XDG_CACHE_HOME, or ~/.cache", () => {
    expect(nodeCacheDir({ XDG_CACHE_HOME: "/c" })).toBe(path.join("/c", "next-leak", "node"));
    expect(nodeCacheDir({})).toMatch(/\.cache[/\\]next-leak[/\\]node$/);
  });
});

describe("checksumOf", () => {
  const sums = `${"a".repeat(64)}  node-v22.20.0-linux-x64.tar.xz\n${"b".repeat(64)}  node-v22.20.0-darwin-arm64.tar.xz\n`;
  it("finds the archive's line", () => {
    expect(checksumOf(sums, "node-v22.20.0-darwin-arm64.tar.xz")).toBe("b".repeat(64));
    expect(checksumOf(sums, "node-v22.20.0-linux-arm64.tar.xz")).toBeNull();
  });
});

describe("installNode", () => {
  const archive = "node-v22.20.0-linux-x64.tar.xz";
  const bytes = Buffer.from("not really a tarball");
  const sha = createHash("sha256").update(bytes).digest("hex");
  const dist = (sums: string) => async (url: string) =>
    url.endsWith("SHASUMS256.txt") ? new Response(sums) : new Response(bytes);

  it("verifies the archive, unpacks it and returns its node binary", async () => {
    const cacheDir = await mkdtemp(path.join(tmpdir(), "next-leak-node-"));
    const calls: string[][] = [];
    const binary = await installNode({
      version: "22.20.0",
      archive,
      cacheDir,
      fetchImpl: dist(`${sha}  ${archive}\n`),
      exec: async (command, args, cwd) => {
        calls.push([command, ...args]);
        // Stands in for tar: the unpacked tree's binary.
        expect(await readFile(path.join(cwd, archive))).toEqual(bytes);
        await mkdir(path.join(cwd, "bin"), { recursive: true });
        await writeFile(path.join(cwd, "bin", "node"), "");
        return { code: 0, output: "" };
      },
    });
    expect(binary).toBe(path.join(cacheDir, "v22.20.0", "bin", "node"));
    expect(calls[0]?.slice(0, 2)).toEqual(["tar", "-xJf"]);
    // The archive is not kept, and a second install reuses the binary.
    await expect(stat(path.join(cacheDir, "v22.20.0", archive))).rejects.toThrow();
    const again = await installNode({
      version: "22.20.0",
      archive,
      cacheDir,
      fetchImpl: async () => {
        throw new Error("should not download again");
      },
    });
    expect(again).toBe(binary);
  });

  it("refuses an archive that does not match its checksum, before unpacking it", async () => {
    const cacheDir = await mkdtemp(path.join(tmpdir(), "next-leak-node-"));
    await expect(
      installNode({
        version: "22.20.0",
        archive,
        cacheDir,
        fetchImpl: dist(`${"0".repeat(64)}  ${archive}\n`),
        exec: async () => {
          throw new Error("should not unpack");
        },
      })
    ).rejects.toThrow("does not match its SHASUMS256.txt entry");
  });

  it("says when nodejs.org does not have it or tar fails", async () => {
    const cacheDir = await mkdtemp(path.join(tmpdir(), "next-leak-node-"));
    await expect(
      installNode({ version: "22.20.0", archive, cacheDir, fetchImpl: async () => new Response("", { status: 404 }) })
    ).rejects.toThrow("nodejs.org answered 404 for Node 22.20.0");
    await expect(
      installNode({
        version: "22.20.0",
        archive,
        cacheDir,
        fetchImpl: dist(`${sha}  ${archive}\n`),
        exec: async () => ({ code: 2, output: "xz: not found" }),
      })
    ).rejects.toThrow("could not unpack node-v22.20.0-linux-x64.tar.xz: xz: not found");
  });
});
