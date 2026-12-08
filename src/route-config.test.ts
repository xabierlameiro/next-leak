import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  boundedBody,
  boundedMarkerOf,
  loadRouteConfig,
  mixesMarkers,
  probeInit,
  probeRequestPath,
  requestFor,
  requestHeaders,
  resolveRoutePath,
  ROUTE_CONFIG_FILE,
  RouteConfigError,
} from "./route-config.js";

describe("loadRouteConfig", () => {
  it("returns an empty config when no file exists", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "next-leak-config-"));
    expect(await loadRouteConfig(dir)).toEqual({});
  });

  it("loads and validates a config file", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "next-leak-config-"));
    await writeFile(
      path.join(dir, ROUTE_CONFIG_FILE),
      JSON.stringify({ params: { lang: "en" }, routes: { "/[lang]/x/[id]": { id: "7" } } })
    );
    expect((await loadRouteConfig(dir)).params).toEqual({ lang: "en" });
  });

  it("fails loudly on invalid JSON or unknown keys", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "next-leak-config-"));
    await writeFile(path.join(dir, ROUTE_CONFIG_FILE), "{nope");
    await expect(loadRouteConfig(dir)).rejects.toBeInstanceOf(RouteConfigError);
    await writeFile(path.join(dir, ROUTE_CONFIG_FILE), JSON.stringify({ typo: {} }));
    await expect(loadRouteConfig(dir)).rejects.toBeInstanceOf(RouteConfigError);
  });

  it("names the key and what was expected of it", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "next-leak-config-"));
    await writeFile(path.join(dir, ROUTE_CONFIG_FILE), JSON.stringify({ typo: {} }));
    await expect(loadRouteConfig(dir)).rejects.toThrow(/Unrecognized key: .{2}typo/);
    await writeFile(path.join(dir, ROUTE_CONFIG_FILE), JSON.stringify({ abandonAfterMs: "soon" }));
    await expect(loadRouteConfig(dir)).rejects.toThrow(/expected number, received string/);
  });
});

describe("resolveRoutePath", () => {
  const config = {
    params: { lang: "en" },
    routes: { "/[lang]/candidate/[candidateId]": { candidateId: "abc123" } },
  };

  it("substitutes global params", () => {
    expect(resolveRoutePath("/[lang]/dashboard", config)).toBe("/en/dashboard");
  });

  it("prefers per-route values over globals", () => {
    expect(resolveRoutePath("/[lang]/candidate/[candidateId]", config)).toBe(
      "/en/candidate/abc123"
    );
  });

  it("returns null when a param has no value", () => {
    expect(resolveRoutePath("/[lang]/share/[shareId]", config)).toBeNull();
  });

  it("substitutes catch-alls and drops valueless optional catch-alls", () => {
    expect(resolveRoutePath("/docs/[...slug]", { params: { slug: "intro" } })).toBe("/docs/intro");
    expect(resolveRoutePath("/docs/[[...slug]]", {})).toBe("/docs");
    expect(resolveRoutePath("/docs/[...slug]", {})).toBeNull();
  });

  it("leaves static routes untouched", () => {
    expect(resolveRoutePath("/plain", {})).toBe("/plain");
    expect(resolveRoutePath("/", {})).toBe("/");
  });

  // Regression: unencoded values produced requests that measured the wrong
  // route (a `#` truncates the path) or never completed at all (non-ASCII).
  it("percent-encodes param values", () => {
    const encode = (value: string) => resolveRoutePath("/p/[id]", { params: { id: value } });
    expect(encode("hola mundo")).toBe("/p/hola%20mundo");
    expect(encode("a#b")).toBe("/p/a%23b");
    expect(encode("x?y=1")).toBe("/p/x%3Fy%3D1");
    expect(encode("camión")).toBe("/p/cami%C3%B3n");
    // Path traversal cannot escape the segment it was substituted into.
    expect(encode("../../etc/passwd")).toBe("/p/..%2F..%2Fetc%2Fpasswd");
  });

  it("percent-encodes non-ASCII literal segments from the manifest", () => {
    expect(resolveRoutePath("/configuración", {})).toBe("/configuraci%C3%B3n");
  });

  it("keeps slashes inside catch-all values while encoding each segment", () => {
    expect(resolveRoutePath("/docs/[...slug]", { params: { slug: "guía/año 1" } })).toBe(
      "/docs/gu%C3%ADa/a%C3%B1o%201"
    );
  });
});

describe("unique URL marker", () => {
  it("preserves {n} through percent-encoding so the load phase can vary it", () => {
    expect(resolveRoutePath("/logs/[id]", { params: { id: "item-{n}" } })).toBe("/logs/item-{n}");
    // Everything else in the same value is still encoded.
    expect(resolveRoutePath("/logs/[id]", { params: { id: "año {n}" } })).toBe("/logs/a%C3%B1o%20{n}");
  });
});

describe("headers in config", () => {
  it("accepts a headers map", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "next-leak-config-"));
    await writeFile(
      path.join(dir, ROUTE_CONFIG_FILE),
      JSON.stringify({ headers: { "accept-encoding": "gzip", cookie: "session=x" } })
    );
    const config = await loadRouteConfig(dir);
    expect(config.headers).toEqual({ "accept-encoding": "gzip", cookie: "session=x" });
  });
});

describe("query strings and client abandonment", () => {
  it("appends a per-route query string after the resolved path", () => {
    const config = {
      routes: { "/api/payload/[slug]": { slug: "item-{n}" } },
      query: { "/api/payload/[slug]": "weightKb=2048" },
    };
    expect(resolveRoutePath("/api/payload/[slug]", config)).toBe(
      "/api/payload/item-{n}?weightKb=2048"
    );
  });

  it("applies a prefix/* query to every route under it, the longest prefix first", () => {
    const config = {
      params: { websiteId: "w1" },
      query: {
        "/api/websites/[websiteId]/*": "startAt=1&endAt=2",
        "/api/websites/[websiteId]/events/*": "startAt=1&endAt=2&unit=day",
        "/api/websites/[websiteId]/stats": "",
      },
    };
    expect(resolveRoutePath("/api/websites/[websiteId]/metrics", config)).toBe(
      "/api/websites/w1/metrics?startAt=1&endAt=2"
    );
    expect(resolveRoutePath("/api/websites/[websiteId]/events/series", config)).toBe(
      "/api/websites/w1/events/series?startAt=1&endAt=2&unit=day"
    );
    expect(resolveRoutePath("/api/websites/[websiteId]/stats", config)).toBe(
      "/api/websites/w1/stats"
    );
    expect(resolveRoutePath("/api/websites", config)).toBe("/api/websites");
    expect(resolveRoutePath("/api/me", { query: { "*": "x=1" } })).toBe("/api/me?x=1");
  });

  it("leaves the path untouched when no query is configured for it", () => {
    expect(resolveRoutePath("/a", { query: { "/b": "x=1" } })).toBe("/a");
    expect(resolveRoutePath("/a", { query: { "/a": "" } })).toBe("/a");
  });

  it("accepts abandonAfterMs and rejects nonsense values", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "next-leak-config-"));
    await writeFile(path.join(dir, ROUTE_CONFIG_FILE), JSON.stringify({ abandonAfterMs: 50 }));
    expect((await loadRouteConfig(dir)).abandonAfterMs).toBe(50);
    await writeFile(path.join(dir, ROUTE_CONFIG_FILE), JSON.stringify({ abandonAfterMs: -5 }));
    await expect(loadRouteConfig(dir)).rejects.toBeInstanceOf(RouteConfigError);
  });

  it("reads abandonFrom and defaults it to nothing", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "next-leak-config-"));
    await writeFile(
      path.join(dir, ROUTE_CONFIG_FILE),
      JSON.stringify({ abandonAfterMs: 60, abandonFrom: "request" })
    );
    expect((await loadRouteConfig(dir)).abandonFrom).toBe("request");

    await writeFile(path.join(dir, ROUTE_CONFIG_FILE), JSON.stringify({ abandonAfterMs: 60 }));
    expect((await loadRouteConfig(dir)).abandonFrom).toBeUndefined();
  });

  it("rejects an unknown origin and one with no deadline to anchor", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "next-leak-config-"));
    await writeFile(
      path.join(dir, ROUTE_CONFIG_FILE),
      JSON.stringify({ abandonAfterMs: 60, abandonFrom: "connect" })
    );
    await expect(loadRouteConfig(dir)).rejects.toBeInstanceOf(RouteConfigError);

    // An origin with no deadline configures nothing, so it is a mistake worth
    // naming rather than a no-op to swallow.
    await writeFile(
      path.join(dir, ROUTE_CONFIG_FILE),
      JSON.stringify({ abandonFrom: "request" })
    );
    await expect(loadRouteConfig(dir)).rejects.toBeInstanceOf(RouteConfigError);
  });
});

// `{n}` is unbounded by construction; the reported leaks turn on a fixed set of
// keys revisited instead — #96533 revalidates the same 200 posts over and over.
describe("bounded cardinality marker", () => {
  it("reads the bound out of a sample value", () => {
    expect(boundedMarkerOf("post-{n%200}")).toEqual({ marker: "{n%200}", bound: 200 });
  });

  it("reads nothing from an unbounded value", () => {
    expect(boundedMarkerOf("post-{n}")).toBeNull();
    expect(boundedMarkerOf("post-1")).toBeNull();
  });

  it("ignores a bound that is not a positive integer", () => {
    expect(boundedMarkerOf("post-{n%0}")).toBeNull();
  });

  it("survives the percent-encoding that resolution applies", () => {
    // encodeURIComponent turns `{n%5}` into `%7Bn%255%7D`; if that reached the
    // load phase every request would hit the same literal path.
    const resolved = resolveRoutePath("/posts/[slug]", {
      routes: { "/posts/[slug]": { slug: "post-{n%5}" } },
    });

    expect(resolved).toBe("/posts/post-{n%5}");
  });

  it("rejects a value carrying both markers, before any measurement starts", async () => {
    // Silently preferring one would make the run measure a cardinality nobody
    // asked for, and cardinality is exactly what these leaks turn on.
    const dir = await mkdtemp(path.join(tmpdir(), "next-leak-cfg-"));
    await writeFile(
      path.join(dir, ROUTE_CONFIG_FILE),
      JSON.stringify({ params: { slug: "post-{n}-{n%10}" } })
    );

    await expect(loadRouteConfig(dir)).rejects.toBeInstanceOf(RouteConfigError);
    await expect(loadRouteConfig(dir)).rejects.toThrow(/cannot carry both/);
  });
});

// The readiness probe asks for the route about to be measured. Sent with its
// markers intact it asks for a literal `{n}`, planting a key in the route's
// cache that no request of the run ever revisits — before the baseline
// snapshot is taken.
describe("probeRequestPath", () => {
  it("resolves the unique marker to a value the build likely prerendered", () => {
    expect(probeRequestPath("/posts/post-{n}")).toBe("/posts/post-0");
  });

  it("resolves the bounded marker, which the load sequence visits too", () => {
    expect(probeRequestPath("/posts/post-{n%50}")).toBe("/posts/post-0");
  });

  it("resolves every marker in a path, not just the first", () => {
    expect(probeRequestPath("/{n}/post-{n}")).toBe("/0/post-0");
  });

  it("leaves a path without markers alone, query string included", () => {
    expect(probeRequestPath("/posts/post-1?draft=1")).toBe("/posts/post-1?draft=1");
  });
});

// A single value carrying both markers is rejected when the config loads, but
// two params of the same route can each carry a different one. The load phase
// resolves the bounded marker and leaves `{n}` in the path as a literal, so
// those requests would ask for a URL with `%7Bn%7D` in it.
describe("mixesMarkers", () => {
  it("catches the two markers arriving from different params", () => {
    expect(mixesMarkers("/a/v-{n}/b/w-{n%5}")).toBe(true);
    expect(mixesMarkers("/a/v-{n%5}/b/w-{n}")).toBe(true);
  });

  it("passes a path that picks one cardinality", () => {
    expect(mixesMarkers("/a/v-{n}/b/fixed")).toBe(false);
    expect(mixesMarkers("/a/v-{n%5}/b/fixed")).toBe(false);
    expect(mixesMarkers("/a/fixed")).toBe(false);
  });

  it("is the shape resolveRoutePath actually produces", () => {
    const resolved = resolveRoutePath("/[lang]/posts/[slug]", {
      routes: { "/[lang]/posts/[slug]": { lang: "es-{n%3}", slug: "post-{n}" } },
    });

    expect(resolved).toBe("/es-{n%3}/posts/post-{n}");
    expect(mixesMarkers(resolved ?? "")).toBe(true);
  });
});

// A route handler that only exports POST answers 405 to a GET, and until this
// key existed a GET was all a run could send: the route was skipped, and a leak
// behind its body parsing could not be measured at all.
describe("method and body per route", () => {
  const load = async (config: unknown) => {
    const dir = await mkdtemp(path.join(tmpdir(), "next-leak-config-"));
    await writeFile(path.join(dir, ROUTE_CONFIG_FILE), JSON.stringify(config));
    return loadRouteConfig(dir);
  };

  it("accepts every supported method, with a body on the ones that carry one", async () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const entry = { method, body: '{"name":"x-{n}"}' };
      expect((await load({ requests: { "/api/items": entry } })).requests).toEqual({ "/api/items": entry });
    }
    // A body is optional on all of them, and GET is a valid thing to spell out.
    expect((await load({ requests: { "/api/items": { method: "DELETE" } } })).requests).toEqual({
      "/api/items": { method: "DELETE" },
    });
    expect((await load({ requests: { "/api/items": { method: "GET" } } })).requests).toEqual({
      "/api/items": { method: "GET" },
    });
  });

  it("refuses a body on a GET and says which key to change", async () => {
    const config = { requests: { "/api/items": { method: "GET", body: "{}" } } };
    await expect(load(config)).rejects.toBeInstanceOf(RouteConfigError);
    await expect(load(config)).rejects.toThrow(/a GET request carries no body — set \\?"method\\?"/);
    // The issue is pinned on the body of that route, not on the file at large.
    await expect(load(config)).rejects.toThrow(/"requests",\s*"\/api\/items",\s*"body"/);
  });

  it("refuses a JSON body whose {n} stands where a number goes", async () => {
    const config = { requests: { "/api/items": { method: "POST", body: '{"id":{n}}' } } };
    await expect(load(config)).rejects.toBeInstanceOf(RouteConfigError);
    await expect(load(config)).rejects.toThrow(/write \\?"\{n\}\\?" in quotes/);
    await expect(load(config)).rejects.toThrow(/"requests",\s*"\/api\/items",\s*"body"/);
    // Quoted, bounded, or in a body that is not JSON at all, the marker is fine.
    for (const body of ['{"id":"{n}"}', '{"id":{n%50}}', "id={n}"]) {
      const entry = { method: "POST", body };
      expect((await load({ requests: { "/api/items": entry } })).requests, body).toEqual({ "/api/items": entry });
    }
  });

  it("refuses a method it cannot send, in any spelling", async () => {
    for (const method of ["HEAD", "OPTIONS", "post", "", 7]) {
      await expect(load({ requests: { "/api/items": { method } } }), String(method)).rejects.toBeInstanceOf(
        RouteConfigError
      );
    }
  });

  it("refuses an entry with no method, rather than guessing one for its body", async () => {
    await expect(load({ requests: { "/api/items": { body: "{}" } } })).rejects.toBeInstanceOf(RouteConfigError);
    await expect(load({ requests: { "/api/items": {} } })).rejects.toBeInstanceOf(RouteConfigError);
  });

  it("refuses a body that is not a string, and keys the schema does not know", async () => {
    await expect(load({ requests: { "/api/items": { method: "POST", body: { name: "x" } } } })).rejects.toThrow(
      /expected string, received object/
    );
    await expect(
      load({ requests: { "/api/items": { method: "POST", headers: { "content-type": "text/xml" } } } })
    ).rejects.toThrow(/Unrecognized key: .{2}headers/);
    await expect(load({ requests: { "/api/items": "POST" } })).rejects.toBeInstanceOf(RouteConfigError);
  });

  it("holds a body to the one-marker rule every sample value follows", async () => {
    await expect(
      load({ requests: { "/api/items": { method: "POST", body: '{"a":"{n}","b":"{n%5}"}' } } })
    ).rejects.toThrow(/cannot carry both/);
    await expect(
      load({ requests: { "/api/items": { method: "POST", body: '{"b":"{n%5}"}' } } })
    ).resolves.toBeDefined();
  });
});

describe("requestFor", () => {
  const config = {
    requests: {
      "/api/items": { method: "POST" as const, body: "own" },
      "/api/admin/*": { method: "PUT" as const },
      "/api/*": { method: "PATCH" as const },
    },
  };

  it("prefers the route's own entry, then the longest prefix it falls under", () => {
    expect(requestFor("/api/items", config)).toEqual({ method: "POST", body: "own" });
    expect(requestFor("/api/admin/users/[id]", config)).toEqual({ method: "PUT" });
    expect(requestFor("/api/health", config)).toEqual({ method: "PATCH" });
  });

  it("says nothing for a route the config does not cover, so it stays a GET", () => {
    expect(requestFor("/blog/[slug]", config)).toBeUndefined();
    expect(requestFor("/api/items", {})).toBeUndefined();
    // `/api/*` is a prefix, not a pattern: `/apiary` is not under it.
    expect(requestFor("/apiary", config)).toBeUndefined();
  });

  it("covers every route with a star", () => {
    expect(requestFor("/anything", { requests: { "*": { method: "DELETE" } } })).toEqual({ method: "DELETE" });
  });
});

describe("probeInit", () => {
  it("adds nothing to a plain GET", () => {
    expect(probeInit(undefined)).toEqual({});
  });

  it("carries the method alone when there is no body", () => {
    expect(probeInit({ method: "DELETE" })).toEqual({ method: "DELETE" });
  });

  it("resolves the markers in the body the way the probe path resolves them", () => {
    expect(probeInit({ method: "POST", body: '{"name":"x-{n}"}' })).toEqual({
      method: "POST",
      body: '{"name":"x-0"}',
    });
    expect(probeInit({ method: "PUT", body: "k-{n%7}/{n%7}" })).toEqual({ method: "PUT", body: "k-0/0" });
  });
});

describe("requestHeaders", () => {
  it("leaves the headers alone when no body is sent", () => {
    const headers = { cookie: "a=b" };
    expect(requestHeaders(headers, undefined)).toBe(headers);
    expect(requestHeaders(headers, { method: "DELETE" })).toBe(headers);
    expect(requestHeaders(undefined, { method: "POST" })).toBeUndefined();
  });

  it("labels a JSON body as JSON, judged with its markers resolved", () => {
    expect(requestHeaders(undefined, { method: "POST", body: '{"name":"x-{n}"}' })).toEqual({
      "content-type": "application/json",
    });
    // Not JSON as written; JSON once `{n%9}` is a number.
    expect(requestHeaders({ cookie: "a=b" }, { method: "POST", body: '{"id":{n%9}}' })).toEqual({
      cookie: "a=b",
      "content-type": "application/json",
    });
  });

  it("labels any other body as plain text, which is what fetch would call it", () => {
    expect(requestHeaders(undefined, { method: "POST", body: "name=x&age=3" })).toEqual({
      "content-type": "text/plain;charset=UTF-8",
    });
  });

  it("lets a content type from the config win, however it is capitalised", () => {
    for (const name of ["content-type", "Content-Type", "CONTENT-TYPE"]) {
      const headers = { [name]: "application/x-www-form-urlencoded" };
      expect(requestHeaders(headers, { method: "POST", body: '{"a":1}' })).toBe(headers);
    }
  });
});

describe("boundedBody", () => {
  it("resolves every bounded marker against its own bound", () => {
    expect(boundedBody('{"user":"u-{n%3}","shard":{n%2}}', 5)).toBe('{"user":"u-2","shard":1}');
    expect(boundedBody("k-{n%4}", 4)).toBe("k-0");
  });

  it("leaves the unique marker and marker-free text for whoever sends the request", () => {
    expect(boundedBody('{"id":"{n}"}', 9)).toBe('{"id":"{n}"}');
    expect(boundedBody("plain", 9)).toBe("plain");
  });

  it("does not divide by a bound of zero", () => {
    expect(boundedBody("k-{n%0}", 3)).toBe("k-{n%0}");
  });
});
