import { describe, expect, it } from "vitest";
import { helpText, parseCliArgs } from "../cli-args.js";

describe("next-leak scan arguments", () => {
  it("defaults to the current directory", () => {
    expect(parseCliArgs(["scan"])).toEqual({
      kind: "scan",
      options: { dir: ".", app: null, json: false, failOn: null, rules: false, candidates: false, changed: null, markdown: null },
    });
  });

  it("takes a directory and every flag", () => {
    const parsed = parseCliArgs(["scan", "repo", "--app", "apps/web", "--json", "--fail-on", "a,b", "--rules", "--candidates", "--changed", "files.txt", "--markdown", "out.md"]);
    expect(parsed).toEqual({
      kind: "scan",
      options: { dir: "repo", app: "apps/web", json: true, failOn: ["a", "b"], rules: true, candidates: true, changed: "files.txt", markdown: "out.md" },
    });
  });

  it("rejects an unknown flag, a second directory and a flag without a value", () => {
    for (const argv of [["scan", "--routes", "/a"], ["scan", "--cylces"], ["scan", "a", "b"], ["scan", "--app"], ["scan", "--fail-on", "--json"], ["scan", "--changed"], ["scan", "--markdown", "--json"]]) {
      expect(parseCliArgs(argv).kind, argv.join(" ")).toBe("error");
    }
  });

  it("does not change analyze, bisect, build or dev, or a directory named scan", () => {
    expect(parseCliArgs(["build", "app"]).kind).toBe("build");
    expect(parseCliArgs(["analyze", "a", "b"]).kind).toBe("analyze");
    expect(parseCliArgs(["dev", "app"]).kind).toBe("run");
    expect(parseCliArgs(["bisect", "app", "--next", "16.0.0..16.1.0", "--routes", "/"]).kind).toBe("bisect");
    expect(parseCliArgs(["./scan"]).kind).toBe("run");
  });

  it("is in the help", () => {
    expect(helpText("0.0.0")).toContain("next-leak scan [dir]");
    expect(helpText("0.0.0")).toContain("--changed <file>");
    expect(parseCliArgs(["scan", "--help"]).kind).toBe("help");
  });
});
