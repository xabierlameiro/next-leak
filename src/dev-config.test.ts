import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { readDevConfig } from "./dev-config.js";
import { validateDevTarget } from "./dev-target.js";

/** An app whose copy of Next resolves its config with the given module. */
async function app(loader: string | null): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "next-leak-dev-config-"));
  const files = { "dist/bin/next": "", ...(loader !== null && { "dist/server/config.js": loader }) };
  for (const [name, text] of Object.entries(files)) {
    const file = path.join(dir, "node_modules", "next", name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
  }
  return dir;
}

describe("readDevConfig", () => {
  it("asks the app's own Next for the config of a dev server", async () => {
    const dir = await app(
      `exports.default = async (phase, dir) => ({ basePath: "/" + phase + (dir === process.cwd()), trailingSlash: true });`
    );
    expect(await readDevConfig(dir)).toEqual({ basePath: "/phase-development-servertrue", trailingSlash: true });
  });

  it("reads the answer past whatever the config prints", async () => {
    const dir = await app(
      `module.exports = async () => { console.log("loading"); process.stdout.write("no newline"); return { basePath: "/docs" }; };`
    );
    expect(await readDevConfig(dir)).toEqual({ basePath: "/docs", trailingSlash: false });
  });

  it.each([
    ["it is not there", null],
    ["it throws", `exports.default = async () => { throw new Error("bad config"); };`],
    ["it answers nothing", `exports.default = async () => process.exit(0);`],
  ])("names the routes as they are when %s", async (_, loader) => {
    expect(await readDevConfig(await app(loader))).toEqual({ basePath: "", trailingSlash: false });
  });

  it("reaches the dev target only when there is something to say", async () => {
    const set = await validateDevTarget(
      await app(`exports.default = async () => ({ basePath: "/docs", trailingSlash: true });`)
    );
    expect(set).toMatchObject({ basePath: "/docs", trailingSlash: true });

    const unset = await validateDevTarget(await app(`exports.default = async () => ({ basePath: "" });`));
    expect(unset).not.toHaveProperty("basePath");
    expect(unset).not.toHaveProperty("trailingSlash");
  });
});
