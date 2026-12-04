import { describe, expect, it } from "vitest";
import { explainMissingStandaloneFile } from "./standalone-files.js";

describe("explainMissingStandaloneFile", () => {
  it("names the app file the standalone output lacks", () => {
    // What tailwindcss.com's server wrote for /blog/[slug] and /feeds/[format].
    const stderr =
      "⨯ Error: ENOENT: no such file or directory, scandir '/work/tw/.next/standalone/src/blog'\n" +
      "    at ignore-listed frames {\n  errno: -2,\n  code: 'ENOENT',\n  syscall: 'scandir',";

    const explained = explainMissingStandaloneFile(stderr);

    expect(explained).toContain('could not find "src/blog" in the standalone output');
    expect(explained).toContain("outputFileTracingIncludes");
  });

  it("says nothing about files outside the standalone output", () => {
    expect(
      explainMissingStandaloneFile("Error: ENOENT: no such file or directory, open '/etc/app/config.json'")
    ).toBeNull();
  });

  it("says nothing about Next's own files or dependencies, which tracing is not the fix for", () => {
    expect(
      explainMissingStandaloneFile(
        "Error: ENOENT: no such file or directory, open '/work/app/.next/standalone/.next/server/pages-manifest.json'"
      )
    ).toBeNull();
    expect(
      explainMissingStandaloneFile(
        "Error: ENOENT: no such file or directory, open '/work/app/.next/standalone/node_modules/sharp/build/x.node'"
      )
    ).toBeNull();
  });

  it("says nothing when stderr is clean", () => {
    expect(explainMissingStandaloneFile("")).toBeNull();
  });
});
