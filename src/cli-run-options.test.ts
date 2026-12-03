import { describe, expect, it } from "vitest";
import { parseCliArgs, type CliRunOptions } from "./cli-args.js";
import { measurementOptionsFrom, selfCheckOptionsFrom } from "./cli-run-options.js";

const optionsOf = (...argv: string[]): CliRunOptions => {
  const parsed = parseCliArgs(["./app", ...argv]);
  if (parsed.kind !== "run") {
    throw new Error(`expected a run, got ${parsed.kind}`);
  }
  return parsed.options;
};

describe("selfCheckOptionsFrom", () => {
  it("leaves the defaults alone when no flag sets the load", () => {
    expect(selfCheckOptionsFrom(optionsOf("--self-check"))).toEqual({});
  });

  it("plants the leak under the quick preset when the run uses it", () => {
    expect(selfCheckOptionsFrom(optionsOf("--self-check", "--quick"))).toEqual({
      loadRequests: 2000,
      cycles: 4,
      idleMs: 8000,
    });
  });

  it("lets an explicit flag override the preset, as the run does", () => {
    expect(
      selfCheckOptionsFrom(optionsOf("--self-check", "--quick", "--requests", "300", "--idle", "5"))
    ).toMatchObject({ loadRequests: 300, idleMs: 5000 });
  });
});

describe("the --ci preset", () => {
  it("takes the quick load and a second pass only for a leak or an undecided route", () => {
    expect(measurementOptionsFrom(optionsOf("--ci"))).toEqual({
      loadRequests: 2000,
      cycles: 4,
      idleMs: 8000,
      secondPassFor: ["leak", "inconclusive"],
    });
  });

  it("follows --fail-on", () => {
    expect(
      measurementOptionsFrom(optionsOf("--ci", "--fail-on", "leak,pressure")).secondPassFor
    ).toEqual(["leak", "pressure", "inconclusive"]);
  });

  it("leaves every verdict its second pass without it", () => {
    expect(measurementOptionsFrom(optionsOf("--quick")).secondPassFor).toBeUndefined();
  });

  it("yields to explicit flags", () => {
    expect(measurementOptionsFrom(optionsOf("--ci", "--cycles", "6")).cycles).toBe(6);
  });
});
