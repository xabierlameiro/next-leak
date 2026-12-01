import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

/**
 * With jitless set first, defining and parsing object schemas must never
 * reach the Function constructor. Function is replaced before zod is even
 * loaded, so a probe at import time would be caught too.
 */
describe("zod-jitless", () => {
  const original = globalThis.Function;
  afterEach(() => {
    globalThis.Function = original;
  });

  it("keeps zod from building code at runtime", async () => {
    const calls: unknown[][] = [];
    globalThis.Function = new Proxy(original, {
      construct(target, args) {
        calls.push(args);
        return Reflect.construct(target, args);
      },
      apply(target, self, args) {
        calls.push(args);
        return Reflect.apply(target, self, args);
      },
    });
    await import("./zod-jitless.js");
    const { loadRouteConfig } = await import("./route-config.js");
    const appDir = await mkdtemp(path.join(tmpdir(), "next-leak-jitless-"));
    await writeFile(
      path.join(appDir, "next-leak.config.json"),
      JSON.stringify({ routes: { "/blog/[slug]": { slug: "post-{n}" } }, headers: { cookie: "a=b" } })
    );
    const { z } = await import("zod");
    const schema = z.object({ a: z.string(), b: z.object({ c: z.number() }) });
    expect(schema.parse({ a: "x", b: { c: 1 } })).toEqual({ a: "x", b: { c: 1 } });
    expect((await loadRouteConfig(appDir)).headers).toEqual({ cookie: "a=b" });
    expect(calls).toEqual([]);
  });
});
