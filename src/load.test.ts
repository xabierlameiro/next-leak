import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { describeUnprerenderedParams, LoadError, runLoadPhase, slowRouteNote } from "./load.js";

let server: http.Server | undefined;

function listen(handler: http.RequestListener): Promise<number> {
  return new Promise((resolve, reject) => {
    server = http.createServer(handler);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server?.address();
      if (address === undefined || address === null || typeof address === "string") {
        reject(new Error("no port"));
        return;
      }
      resolve(address.port);
    });
  });
}

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

describe("runLoadPhase", () => {
  it("sends the exact request amount against a healthy route", async () => {
    let seen = 0;
    const port = await listen((req, res) => {
      seen += 1;
      res.end("ok");
    });
    const result = await runLoadPhase({
      url: `http://127.0.0.1:${port}/`,
      amount: 50,
      connections: 5,
    });
    expect(result.ok2xx).toBe(50);
    expect(result.non2xx).toBe(0);
    expect(seen).toBe(50);
  }, 30_000);

  // Regression: autocannon can report requests as sent with zero recorded
  // responses (a reset connection, a malformed URL before autocannon 9 started
  // normalising them). Accepting that produced a confident "stable" verdict
  // for a route that was never actually loaded.
  it("fails when requests complete without any recorded 2xx response", async () => {
    const port = await listen((req) => req.socket.destroy());
    await expect(
      runLoadPhase({ url: `http://127.0.0.1:${port}/`, amount: 30, connections: 5 })
    ).rejects.toBeInstanceOf(LoadError);
  }, 30_000);

  it("reports unanswered requests distinctly in the error message", async () => {
    const port = await listen((req) => req.socket.destroy());
    await runLoadPhase({ url: `http://127.0.0.1:${port}/`, amount: 10, connections: 2 }).then(
      () => {
        throw new Error("expected a LoadError");
      },
      (error: unknown) => {
        expect(String((error as Error).message)).toContain("no recorded response");
      }
    );
  }, 30_000);

  it("fails the phase when the error budget is exceeded", async () => {
    let n = 0;
    const port = await listen((req, res) => {
      n += 1;
      res.statusCode = n % 2 === 0 ? 500 : 200;
      res.end();
    });
    await expect(
      runLoadPhase({ url: `http://127.0.0.1:${port}/`, amount: 50, connections: 5 })
    ).rejects.toBeInstanceOf(LoadError);
  }, 30_000);
});

// Killed mutants: the redirect explainer's status window, the error budget's
// exact boundary, and the failure message's arithmetic were all mutable
// without a test noticing.
describe("mutation-hardening: load", () => {
  it("names the redirect target across the whole 3xx window, and only there", async () => {
    const at = async (status: number, location?: string): Promise<() => Promise<unknown>> => {
      const port = await listen((_req, res) => {
        res.statusCode = status;
        if (location !== undefined) {
          res.setHeader("location", location);
        }
        res.end();
      });
      return () => runLoadPhase({ url: `http://127.0.0.1:${port}/`, amount: 20, connections: 2 });
    };

    // 300 is inside the window: the message must point at the target.
    await expect((await at(300, "/es"))()).rejects.toThrow(/redirects \(300\) to "\/es"/);
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));

    await expect((await at(307, "/es"))()).rejects.toMatchObject({
      notAFault: expect.stringContaining('redirects (307) to "/es"'),
    });
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));

    // 500 is outside it: a location header there is not a redirect.
    await expect((await at(500, "/es"))()).rejects.toMatchObject({ notAFault: undefined });
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    await expect((await at(500, "/es"))()).rejects.toThrow(LoadError);
    await expect((await at(500, "/es"))()).rejects.not.toThrow(/redirects/);
  }, 30_000);

  it("says a route wants credentials or has no GET handler, instead of calling it faulty", async () => {
    const answering = async (status: number): Promise<() => Promise<unknown>> => {
      const port = await listen((_req, res) => {
        res.statusCode = status;
        res.end();
      });
      return () => runLoadPhase({ url: `http://127.0.0.1:${port}/api/me`, amount: 20, connections: 2 });
    };
    const closeServer = () =>
      new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));

    await expect((await answering(401))()).rejects.toMatchObject({
      notAFault: expect.stringContaining('answers 401: it wants credentials this run did not send'),
    });
    await closeServer();
    await expect((await answering(403))()).rejects.toMatchObject({
      notAFault: expect.stringContaining('"headers" in next-leak.config.json'),
    });
    await closeServer();
    await expect((await answering(405))()).rejects.toMatchObject({
      notAFault: expect.stringContaining("no GET handler"),
    });
    await closeServer();
    // A 500 is the route's own failure and stays one.
    await expect((await answering(500))()).rejects.toMatchObject({ notAFault: undefined });
  }, 30_000);

  it("says a route rejects the request as sent, and quotes what it answered", async () => {
    const port = await listen((_req, res) => {
      res.statusCode = 400;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: { message: "startAt is required" } }));
    });
    await expect(
      runLoadPhase({ url: `http://127.0.0.1:${port}/api/stats`, amount: 20, connections: 2 })
    ).rejects.toMatchObject({
      notAFault: expect.stringMatching(/answers 400.*"query" in next-leak\.config\.json\. It said: .*startAt is required/),
    });
  }, 30_000);

  it("probes with the headers the load sent, so credentials that work are not asked for again", async () => {
    const port = await listen((req, res) => {
      // With the header the app lets the request in and then fails on its own.
      res.statusCode = req.headers.authorization === "Bearer ok" ? 500 : 401;
      res.end();
    });
    await expect(
      runLoadPhase({
        url: `http://127.0.0.1:${port}/api/me`,
        amount: 20,
        connections: 2,
        headers: { authorization: "Bearer ok" },
      })
    ).rejects.toMatchObject({ notAFault: undefined });
  }, 30_000);

  it("tolerates failures exactly at the error budget", async () => {
    // 1 failure in 100 requests sits exactly ON the 1% budget: the phase must
    // pass — the budget is "more than", not "at least".
    let served = 0;
    const port = await listen((_req, res) => {
      served += 1;
      res.statusCode = served === 1 ? 500 : 200;
      res.end("ok");
    });
    const result = await runLoadPhase({
      url: `http://127.0.0.1:${port}/`,
      amount: 100,
      connections: 1,
    });
    expect(result.non2xx).toBe(1);
  }, 30_000);

  it("does not report phantom unanswered requests when every failure answered", async () => {
    // Every request gets a real 500: failures == non2xx, so the "no recorded
    // response" clause must stay out of the message. A sign flip in that
    // arithmetic invents unanswered requests out of answered ones.
    const port = await listen((_req, res) => {
      res.statusCode = 500;
      res.end();
    });
    await runLoadPhase({ url: `http://127.0.0.1:${port}/`, amount: 30, connections: 3 }).then(
      () => {
        throw new Error("expected a LoadError");
      },
      (error: unknown) => {
        const message = String((error as Error).message);
        expect(message).toContain("30 non-2xx");
        expect(message).not.toContain("no recorded response");
      }
    );
  }, 30_000);
});

// Leaks keyed by URL (route caches, LRUs — vercel/next.js#94890) are invisible
// when every request hits the same path.
describe("unique URL generation", () => {
  it("sends a distinct path per request when the URL contains {n}", async () => {
    const seen: string[] = [];
    const port = await listen((req, res) => {
      seen.push(req.url ?? "");
      res.end("ok");
    });
    const result = await runLoadPhase({
      url: `http://127.0.0.1:${port}/logs/item-{n}`,
      amount: 25,
      connections: 5,
    });
    expect(result.ok2xx).toBe(25);
    expect(new Set(seen).size).toBe(25);
    expect(seen.every((path) => path.startsWith("/logs/item-"))).toBe(true);
  }, 30_000);

  it("keeps a single path when there is no marker", async () => {
    const seen: string[] = [];
    const port = await listen((req, res) => {
      seen.push(req.url ?? "");
      res.end("ok");
    });
    await runLoadPhase({ url: `http://127.0.0.1:${port}/fixed`, amount: 10, connections: 2 });
    expect(new Set(seen)).toEqual(new Set(["/fixed"]));
  }, 30_000);
});

// Real traffic carries headers; some leaks only exist on the code paths they
// unlock (compression, sessions). Measuring header-less measures another app.
describe("request headers", () => {
  it("sends configured headers with every request", async () => {
    const seen: Array<string | undefined> = [];
    const port = await listen((req, res) => {
      seen.push(req.headers["accept-encoding"] as string | undefined);
      res.end("ok");
    });
    await runLoadPhase({
      url: `http://127.0.0.1:${port}/`,
      amount: 10,
      connections: 2,
      headers: { "accept-encoding": "gzip, br" },
    });
    expect(seen).toHaveLength(10);
    expect(seen.every((value) => value === "gzip, br")).toBe(true);
  }, 30_000);
});


// `{n}` gives every request its own URL; `{n%N}` gives N distinct URLs
// revisited. The reported leaks turn on the second shape — #96533 revalidates
// a fixed set of 200 posts over and over — and until now only the first
// existed.
describe("a list of paths", () => {
  it("requests each listed path in turn instead of the one in the url", async () => {
    const counts = new Map<string, number>();
    const port = await listen((request, response) => {
      const path = request.url ?? "";
      counts.set(path, (counts.get(path) ?? 0) + 1);
      response.end("ok");
    });

    const result = await runLoadPhase({
      url: `http://127.0.0.1:${port}/docs/a`,
      amount: 30,
      connections: 3,
      paths: ["/docs/a", "/docs/b", "/docs/c%20d"],
    });

    expect(result.sent).toBe(30);
    expect(Object.fromEntries(counts)).toEqual({ "/docs/a": 10, "/docs/b": 10, "/docs/c%20d": 10 });
  });

  it("ignores an empty list", async () => {
    const seen = new Set<string>();
    const port = await listen((request, response) => {
      seen.add(request.url ?? "");
      response.end("ok");
    });
    await runLoadPhase({ url: `http://127.0.0.1:${port}/only`, amount: 10, connections: 2, paths: [] });
    expect([...seen]).toEqual(["/only"]);
  });
});

describe("bounded key cardinality", () => {
  it("cycles through exactly N distinct paths", async () => {
    const seen = new Set<string>();
    const port = await listen((request, response) => {
      seen.add(request.url ?? "");
      response.end("ok");
    });

    await runLoadPhase({
      url: `http://127.0.0.1:${port}/posts/post-{n%5}`,
      amount: 60,
      connections: 4,
    });

    expect(seen.size).toBe(5);
    expect([...seen].sort()).toEqual([
      "/posts/post-0",
      "/posts/post-1",
      "/posts/post-2",
      "/posts/post-3",
      "/posts/post-4",
    ]);
  });

  it("revisits the same keys rather than growing without limit", async () => {
    const counts = new Map<string, number>();
    const port = await listen((request, response) => {
      const path = request.url ?? "";
      counts.set(path, (counts.get(path) ?? 0) + 1);
      response.end("ok");
    });

    await runLoadPhase({
      url: `http://127.0.0.1:${port}/p/{n%3}`,
      amount: 30,
      connections: 2,
    });

    expect(counts.size).toBe(3);
    // Every key seen more than once: that is what "revisited" means.
    expect([...counts.values()].every((count) => count > 1)).toBe(true);
  });

  it("keeps the error budget working on bounded paths", async () => {
    const port = await listen((_request, response) => {
      response.statusCode = 500;
      response.end("no");
    });

    await expect(
      runLoadPhase({ url: `http://127.0.0.1:${port}/p/{n%4}`, amount: 20, connections: 2 })
    ).rejects.toBeInstanceOf(LoadError);
  });

  it("preserves the query string alongside the bound", async () => {
    const seen = new Set<string>();
    const port = await listen((request, response) => {
      seen.add(request.url ?? "");
      response.end("ok");
    });

    await runLoadPhase({
      url: `http://127.0.0.1:${port}/p/{n%2}?weightKb=8`,
      amount: 10,
      connections: 2,
    });

    expect([...seen].sort()).toEqual(["/p/0?weightKb=8", "/p/1?weightKb=8"]);
  });

  it("leaves unbounded {n} giving every request its own URL", async () => {
    const seen = new Set<string>();
    const port = await listen((request, response) => {
      seen.add(request.url ?? "");
      response.end("ok");
    });

    await runLoadPhase({
      url: `http://127.0.0.1:${port}/p/{n}`,
      amount: 25,
      connections: 2,
    });

    expect(seen.size).toBeGreaterThan(20);
  });
});

// A failed load phase says the run did not happen; it does not say whose fault
// that is, and the two causes need opposite responses from the user.
describe("saturation is not the same as a broken route", () => {
  it("adds the route's own pace when most of a timed-out phase went unanswered", () => {
    const answered = (ok2xx: number, durationSeconds: number) =>
      slowRouteNote({ sent: 2000, ok2xx, non2xx: 0, errors: 2000 - ok2xx, timeouts: 2000 - ok2xx, durationSeconds });

    expect(answered(9, 220)).toContain("It answered 9 of 2000 in 220s (about 0.0 req/s)");
    expect(answered(9, 220)).toContain("lower --requests");
    // Nothing answered: no pace to report. Most answered: concurrency is the story.
    expect(answered(0, 220)).toBe("");
    expect(answered(1920, 90)).toBe("");
  });

  it("names --connections when the failures are timeouts", async () => {
    // The #97424 shape: 0 non-2xx, all timeouts, because each render fans out
    // to 30 fetches and 5 concurrent renders is already too many.
    const port = await listen((_request, response) => {
      // Never answers: every request times out.
      void response;
    });

    const failure = await runLoadPhase({
      url: `http://127.0.0.1:${port}/`,
      amount: 8,
      connections: 4,
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(LoadError);
    const message = (failure as LoadError).message;
    expect(message).toContain("timeouts rather than error responses");
    expect(message).toContain("--connections (currently 4)");
    expect(message).toContain("before concluding anything about memory");
  }, 60_000);

  it("blames the route when it answers with errors, and does not suggest less load", async () => {
    const port = await listen((_request, response) => {
      response.statusCode = 500;
      response.end("no");
    });

    const failure = await runLoadPhase({
      url: `http://127.0.0.1:${port}/`,
      amount: 20,
      connections: 2,
    }).catch((error: unknown) => error);

    const message = (failure as LoadError).message;
    expect(message).toContain("answered with errors under load");
    expect(message).not.toContain("--connections");
  });

  it("says nothing extra when the load stayed within budget", async () => {
    const port = await listen((_request, response) => response.end("ok"));

    await expect(
      runLoadPhase({ url: `http://127.0.0.1:${port}/`, amount: 10, connections: 2 })
    ).resolves.toBeDefined();
  });
});

// Measured against a real app with `post-0..post-2` prerendered and
// `dynamicParams = false`: the varying value made every request a 404 and the
// run told the user the fault was in their route. It was not.
describe("a closed param set is not a broken route", () => {
  /** Serves only the params a build would have prerendered. */
  const closedParamSet = (prerendered: number): http.RequestListener => {
    return (req, res) => {
      const slug = (req.url ?? "").replace(/^\/post-/, "");
      if (Number(slug) < prerendered) {
        res.end("ok");
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    };
  };

  it("blames the sample value, not the route, when only novel params 404", async () => {
    const port = await listen(closedParamSet(3));
    const failure = await runLoadPhase({
      url: `http://127.0.0.1:${port}/post-{n}`,
      amount: 40,
      connections: 4,
    }).catch((cause: unknown) => cause);

    expect(failure).toBeInstanceOf(LoadError);
    const message = (failure as LoadError).message;
    expect(message).toContain("never prerendered");
    expect(message).toContain("the route itself is fine");
    // The old, wrong diagnosis must be gone.
    expect(message).not.toContain("fault in the route");
  });

  it("names the bounded marker as the way out", async () => {
    const port = await listen(closedParamSet(3));
    const failure = await runLoadPhase({
      url: `http://127.0.0.1:${port}/post-{n}`,
      amount: 40,
      connections: 4,
    }).catch((cause: unknown) => cause);

    expect((failure as LoadError).message).toContain("{n%N}");
  });

  // A route that is genuinely broken answers badly for every value, including
  // the one the build prerendered, so the probe must not claim the value is at
  // fault and must let the route diagnosis speak.
  it("still blames the route when even a prerendered param fails", async () => {
    const port = await listen((_req, res) => {
      res.statusCode = 500;
      res.end("boom");
    });
    const failure = await runLoadPhase({
      url: `http://127.0.0.1:${port}/post-{n}`,
      amount: 40,
      connections: 4,
    }).catch((cause: unknown) => cause);

    const message = (failure as LoadError).message;
    expect(message).toContain("fault in the route");
    expect(message).not.toContain("never prerendered");
  });

  it("says nothing about params when the path carries no marker", async () => {
    const port = await listen(closedParamSet(0));
    const failure = await runLoadPhase({
      url: `http://127.0.0.1:${port}/post-7`,
      amount: 40,
      connections: 4,
    }).catch((cause: unknown) => cause);

    expect((failure as LoadError).message).not.toContain("never prerendered");
  });
});

// The probe spends two requests to reach a conclusion; when it cannot get
// them, or when they do not disagree, it must stay quiet and let the route
// diagnosis speak rather than invent a cause.
describe("the closed-param-set probe stays quiet without evidence", () => {
  it("says nothing when the server is gone before the probe runs", async () => {
    let port = 0;
    port = await listen((_req, res) => {
      res.statusCode = 404;
      res.end("not found");
    });
    const url = `http://127.0.0.1:${port}/post-{n}`;
    const failure = await runLoadPhase({ url, amount: 20, connections: 2 }).catch(
      (cause: unknown) => cause
    );
    // The load already failed; whether the probe reached a verdict or not, the
    // message must never be empty about why.
    const message = (failure as LoadError).message;
    expect(message).toContain("requests failed");
  });

  it("does not claim the value is at fault when novel params are served", async () => {
    // Every param answers 200, so a wall of non-2xx cannot be about the value.
    const port = await listen((req, res) => {
      if ((req.url ?? "").includes("999999") || (req.url ?? "").endsWith("post-0")) {
        res.end("ok");
        return;
      }
      res.statusCode = 503;
      res.end("busy");
    });
    const failure = await runLoadPhase({
      url: `http://127.0.0.1:${port}/post-{n}`,
      amount: 30,
      connections: 3,
    }).catch((cause: unknown) => cause);

    expect((failure as LoadError).message).not.toContain("never prerendered");
  });

  it("works the same for a bounded marker", async () => {
    const port = await listen((req, res) => {
      const slug = (req.url ?? "").replace(/^\/post-/, "");
      if (Number(slug) < 1) {
        res.end("ok");
        return;
      }
      res.statusCode = 404;
      res.end("not found");
    });
    const failure = await runLoadPhase({
      url: `http://127.0.0.1:${port}/post-{n%8}`,
      amount: 32,
      connections: 4,
    }).catch((cause: unknown) => cause);

    expect((failure as LoadError).message).toContain("requests failed");
  });
});

describe("describeUnprerenderedParams", () => {
  it("says nothing about a path with no varying marker", async () => {
    expect(await describeUnprerenderedParams("http://127.0.0.1:1/post-3")).toBeNull();
  });

  it("says nothing when the probe cannot reach the app", async () => {
    // Port 1 refuses: both probes throw, so there is nothing to compare and the
    // route diagnosis must keep its say.
    expect(await describeUnprerenderedParams("http://127.0.0.1:1/post-{n}")).toBeNull();
  });

  it("blames the value when a novel param 404s and a prerendered one does not", async () => {
    const port = await listen((req, res) => {
      if ((req.url ?? "").includes("999999")) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      res.end("ok");
    });
    const message = await describeUnprerenderedParams(`http://127.0.0.1:${port}/post-{n}`);

    expect(message).toContain("never prerendered");
    expect(message).toContain("{n%N}");
  });

  it("says nothing when both probes 404 — that is a broken route", async () => {
    const port = await listen((_req, res) => {
      res.statusCode = 404;
      res.end("not found");
    });
    expect(await describeUnprerenderedParams(`http://127.0.0.1:${port}/post-{n}`)).toBeNull();
  });

  it("reads the bounded marker as well as the unique one", async () => {
    const port = await listen((req, res) => {
      if ((req.url ?? "").includes("999999")) {
        res.statusCode = 404;
        res.end("not found");
        return;
      }
      res.end("ok");
    });
    const message = await describeUnprerenderedParams(`http://127.0.0.1:${port}/post-{n%5}`);

    expect(message).toContain("never prerendered");
  });
});

// A route handler that only exports POST answers 405 to a GET, so none of these
// requests can be told apart from a GET by status alone: the server records
// what actually arrived.
describe("runLoadPhase with a method and body", () => {
  type Seen = { method: string | undefined; url: string | undefined; type: string | undefined; length: string | undefined; body: string };

  async function recording(answer: (seen: Seen) => number = () => 200): Promise<{ port: number; seen: Seen[] }> {
    const seen: Seen[] = [];
    const port = await listen((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const entry = {
          method: req.method,
          url: req.url,
          type: req.headers["content-type"],
          length: req.headers["content-length"],
          body: Buffer.concat(chunks).toString(),
        };
        seen.push(entry);
        res.statusCode = answer(entry);
        res.end();
      });
    });
    return { port, seen };
  }

  it("sends every request with the method, the body and a JSON content type", async () => {
    const { port, seen } = await recording();
    const body = '{"name":"café"}';
    const result = await runLoadPhase({
      url: `http://127.0.0.1:${port}/api/items`,
      amount: 20,
      connections: 3,
      request: { method: "POST", body },
    });
    expect(result.ok2xx).toBe(20);
    expect(seen).toHaveLength(20);
    for (const entry of seen) {
      expect(entry).toMatchObject({
        method: "POST",
        url: "/api/items",
        type: "application/json",
        length: String(Buffer.byteLength(body)),
        body,
      });
    }
  });

  it("lets a Content-Type from the config win over the default", async () => {
    const { port, seen } = await recording();
    await runLoadPhase({
      url: `http://127.0.0.1:${port}/api/items`,
      amount: 5,
      connections: 1,
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      request: { method: "PATCH", body: "a=1" },
    });
    expect(new Set(seen.map((entry) => entry.type))).toEqual(new Set(["application/x-www-form-urlencoded"]));
    expect(new Set(seen.map((entry) => entry.method))).toEqual(new Set(["PATCH"]));
  });

  it("sends a DELETE with no body and no content type", async () => {
    const { port, seen } = await recording();
    await runLoadPhase({ url: `http://127.0.0.1:${port}/api/items/1`, amount: 5, connections: 1, request: { method: "DELETE" } });
    expect(seen.every((entry) => entry.method === "DELETE" && entry.body === "" && entry.type === undefined)).toBe(true);
  });

  it("gives every request its own {n} in the body, and Content-Length matches each one", async () => {
    const { port, seen } = await recording();
    await runLoadPhase({
      url: `http://127.0.0.1:${port}/api/items`,
      amount: 30,
      connections: 4,
      request: { method: "POST", body: '{"id":{n}}' },
    });
    expect(new Set(seen.map((entry) => entry.body)).size).toBe(30);
    expect(seen.every((entry) => entry.length === String(entry.body.length))).toBe(true);
    expect(seen.every((entry) => entry.type === "application/json")).toBe(true);
  });

  it("revisits exactly N body values for {n%N}", async () => {
    const { port, seen } = await recording();
    await runLoadPhase({
      url: `http://127.0.0.1:${port}/api/items`,
      amount: 30,
      connections: 4,
      request: { method: "PUT", body: "slot-{n%3}" },
    });
    expect(new Set(seen.map((entry) => entry.body))).toEqual(new Set(["slot-0", "slot-1", "slot-2"]));
  });

  it("keeps the path sequences working beside a body that varies", async () => {
    const { port, seen } = await recording();
    await runLoadPhase({
      url: `http://127.0.0.1:${port}/api/items/{n%2}`,
      amount: 10,
      connections: 2,
      request: { method: "POST", body: "v{n}" },
    });
    expect(new Set(seen.map((entry) => entry.url))).toEqual(new Set(["/api/items/0", "/api/items/1"]));
    expect(new Set(seen.map((entry) => entry.body)).size).toBe(10);

    seen.length = 0;
    await runLoadPhase({
      url: `http://127.0.0.1:${port}/api/items/{n}`,
      amount: 10,
      connections: 2,
      request: { method: "POST", body: "v{n}" },
    });
    expect(new Set(seen.map((entry) => entry.url)).size).toBe(10);
    expect(seen.every((entry) => !(entry.url ?? "").includes("<id>"))).toBe(true);

    seen.length = 0;
    await runLoadPhase({
      url: `http://127.0.0.1:${port}/api/a`,
      paths: ["/api/a", "/api/b"],
      amount: 6,
      connections: 1,
      request: { method: "POST", body: "{}" },
    });
    expect(seen.map((entry) => `${entry.method} ${entry.url}`)).toEqual([
      "POST /api/a", "POST /api/b", "POST /api/a", "POST /api/b", "POST /api/a", "POST /api/b",
    ]);
  });

  it("changes nothing for a request without a shape: a GET with no body", async () => {
    const { port, seen } = await recording();
    await runLoadPhase({ url: `http://127.0.0.1:${port}/api/items`, amount: 5, connections: 1 });
    expect(seen.every((entry) => entry.method === "GET" && entry.body === "" && entry.type === undefined)).toBe(true);
  });

  it("probes with the method it sent: a POST-only 401 is reported, not hidden behind a GET 200", async () => {
    const { port, seen } = await recording((entry) => (entry.method === "POST" ? 401 : 200));
    await expect(
      runLoadPhase({
        url: `http://127.0.0.1:${port}/api/items`,
        amount: 20,
        connections: 2,
        request: { method: "POST", body: "{}" },
      })
    ).rejects.toMatchObject({ notAFault: expect.stringContaining("answers 401") });
    expect(seen.every((entry) => entry.method === "POST")).toBe(true);
  }, 30_000);

  it("points a 405 at the requests key, and names the method that was sent", async () => {
    const { port } = await recording(() => 405);
    const plain = runLoadPhase({ url: `http://127.0.0.1:${port}/api/items`, amount: 20, connections: 2 });
    await expect(plain).rejects.toMatchObject({
      notAFault: expect.stringMatching(/405 to GET.*"requests" in next-leak\.config\.json.*"method": "POST"/),
    });
    const sent = runLoadPhase({
      url: `http://127.0.0.1:${port}/api/items`,
      amount: 20,
      connections: 2,
      request: { method: "POST", body: "{}" },
    });
    await expect(sent).rejects.toMatchObject({
      notAFault: expect.stringMatching(/405 to POST.*no POST handler.*"requests" in next-leak\.config\.json/),
    });
  }, 30_000);
});
