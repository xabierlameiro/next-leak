import * as fc from "fast-check";
import { describe, expect, it } from "vitest";
import { helpText, parseCliArgs } from "./cli-args.js";
import { dynamicSegmentsOf, probeRequestPath, resolveRoutePath, UNIQUE_MARKER } from "./route-config.js";

/**
 * Properties rather than examples, for the two places that take text nobody
 * here wrote: the command line, and the sample values of
 * `next-leak.config.json`.
 */

const KNOWN_FLAGS = [...helpText("0.0.0").matchAll(/^ {2}(?:-\w, )?(--[\w-]+)/gm)].map((match) => match[1] ?? "");

const token = fc.oneof(
  fc.constantFrom(...KNOWN_FLAGS),
  fc.constantFrom("build", "dev", "bisect", "analyze", ".", "--", "-", "-1", "0", "3", "1e9", "", "leak,pressure"),
  fc.string()
);

describe("parseCliArgs, for any command line", () => {
  it("answers with a result or a usage error, and never throws", () => {
    expect(KNOWN_FLAGS.length).toBeGreaterThan(20);
    fc.assert(
      fc.property(fc.array(token, { maxLength: 12 }), (argv) => {
        const parsed = parseCliArgs(argv);
        expect(["run", "build", "bisect", "analyze", "help", "version", "error"]).toContain(parsed.kind);
        if (parsed.kind === "error") {
          expect(parsed.message.length).toBeGreaterThan(0);
        }
      }),
      { numRuns: 2000 }
    );
  });
});

const paramName = fc.stringMatching(/^[a-z][a-zA-Z0-9]{0,8}$/);
const literal = fc.stringMatching(/^[a-z0-9-]{1,8}$/);

describe("resolveRoutePath, for any sample value", () => {
  it("returns a path a request line can carry: printable ASCII, no fragment, no space", () => {
    fc.assert(
      fc.property(literal, paramName, fc.string({ minLength: 1 }), fc.boolean(), (prefix, name, value, catchAll) => {
        const template = `/${prefix}/[${catchAll ? "..." : ""}${name}]`;
        const resolved = resolveRoutePath(template, { params: { [name]: value } });
        expect(resolved).not.toBeNull();
        expect(resolved).toMatch(/^\/[\x21-\x7e]*$/);
        expect(resolved).not.toContain("#");
        expect(resolved?.startsWith(`/${prefix}/`)).toBe(true);
      }),
      { numRuns: 2000 }
    );
  });

  it("keeps a sample value in one segment unless the parameter is a catch-all", () => {
    fc.assert(
      fc.property(paramName, fc.string({ minLength: 1 }), (name, value) => {
        const resolved = resolveRoutePath(`/[${name}]`, { params: { [name]: value } });
        expect(resolved?.slice(1)).not.toContain("/");
      }),
      { numRuns: 2000 }
    );
  });

  it("resolves a template exactly when every required parameter has a value", () => {
    fc.assert(
      fc.property(fc.uniqueArray(paramName, { minLength: 1, maxLength: 4 }), fc.array(fc.boolean(), { minLength: 4, maxLength: 4 }), (names, given) => {
        const template = `/${names.map((name) => `[${name}]`).join("/")}`;
        const params = Object.fromEntries(names.filter((_name, index) => given[index] === true).map((name) => [name, "x"]));
        const everyOneGiven = names.every((_name, index) => given[index] === true);
        expect(dynamicSegmentsOf(template).map((segment) => segment.name)).toEqual(names);
        expect(resolveRoutePath(template, { params }) !== null).toBe(everyOneGiven);
      }),
      { numRuns: 1000 }
    );
  });
});

describe("probeRequestPath, for any request path", () => {
  it("leaves no per-request marker behind", () => {
    const piece = fc.oneof(literal, fc.constant(UNIQUE_MARKER), fc.integer({ min: 1, max: 999 }).map((bound) => `{n%${bound}}`));
    fc.assert(
      fc.property(fc.array(piece, { minLength: 1, maxLength: 6 }), (pieces) => {
        const probe = probeRequestPath(`/${pieces.join("/")}`);
        expect(probe).not.toContain(UNIQUE_MARKER);
        expect(probe).toMatch(/^\/[a-z0-9\-/{}n%]*$/);
      }),
      { numRuns: 1000 }
    );
  });
});
