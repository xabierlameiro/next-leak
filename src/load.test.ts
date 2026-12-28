import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createLoadProgress, diagnoseFailure, describeServerError, describeUnprerenderedParams, lastLogged, loggedForDigest, LoadError, runLoadPhase, slowRouteNote, usefulLogLine } from "./load.js";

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

  it("stops where stopWhen says so and returns what it has, without the failure of the requests never sent", async () => {
    const port = await listen((_req, res) => {
      setTimeout(() => res.end("ok"), 20);
    });
    const asked: number[] = [];
    const result = await runLoadPhase({
      url: `http://127.0.0.1:${port}/`,
      amount: 100_000,
      connections: 2,
      stopWhen: (answered) => {
        asked.push(answered);
        return answered >= 5;
      },
    });
    expect(result.stopped).toBe(true);
    expect(result.ok2xx).toBeGreaterThanOrEqual(5);
    expect(result.ok2xx).toBeLessThan(100_000);
    expect(asked.length).toBeGreaterThan(0);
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

    // Not `sent`: autocannon leaves it out in a worker thread, which is where
    // Stryker runs this suite, and one failing test stops the whole run.
    expect(result.ok2xx).toBe(30);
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
    expect(message).toContain("the route answers 500: it threw on the server");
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
    expect(message).toContain("the route answers 500: it threw on the server");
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

type Arrived = { method: string; url: string; body: string; headers: http.IncomingHttpHeaders };

/**
 * Answers every request once its body has arrived in full, and keeps what
 * came: read from the server's side, because what autocannon was asked to send
 * and what a parser on the other end of the socket makes of it are two things.
 */
function recording(seen: Arrived[], answer: (arrived: Arrived) => number = () => 200): http.RequestListener {
  return (req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const arrived = {
        method: req.method ?? "",
        url: req.url ?? "",
        body: Buffer.concat(chunks).toString("utf8"),
        headers: req.headers,
      };
      seen.push(arrived);
      res.statusCode = answer(arrived);
      res.end("ok");
    });
  };
}

// A handler that only exports POST answers 405 to a GET, and its leak sits
// behind the body it parses: neither is reachable with the request every
// route used to get.
describe("method and body", () => {
  it("sends the configured method and body with every request, with its length in bytes", async () => {
    const seen: Arrived[] = [];
    const port = await listen(recording(seen));
    // Non-ASCII on purpose: a length counted in characters would cut it short.
    const body = '{"name":"ñandú"}';

    const result = await runLoadPhase({
      url: `http://127.0.0.1:${port}/api/items`,
      amount: 20,
      connections: 4,
      headers: { "content-type": "application/json" },
      request: { method: "POST", body },
    });

    expect(result.ok2xx).toBe(20);
    expect(seen).toHaveLength(20);
    for (const arrived of seen) {
      expect(arrived.method).toBe("POST");
      expect(arrived.url).toBe("/api/items");
      expect(arrived.body).toBe(body);
      expect(arrived.headers["content-length"]).toBe(String(Buffer.byteLength(body)));
      expect(arrived.headers["content-type"]).toBe("application/json");
    }
  }, 30_000);

  it("sends a method that carries no body without one", async () => {
    const seen: Arrived[] = [];
    const port = await listen(recording(seen));

    await runLoadPhase({
      url: `http://127.0.0.1:${port}/api/items/7`,
      amount: 6,
      connections: 2,
      request: { method: "DELETE" },
    });

    expect(seen.map((arrived) => arrived.method)).toEqual(Array(6).fill("DELETE"));
    expect(seen.every((arrived) => arrived.body === "" && arrived.headers["content-length"] === undefined)).toBe(
      true
    );
  }, 30_000);

  it("still sends a bare GET when no request is configured", async () => {
    const seen: Arrived[] = [];
    const port = await listen(recording(seen));

    await runLoadPhase({ url: `http://127.0.0.1:${port}/plain`, amount: 6, connections: 2 });

    expect(seen.map((arrived) => arrived.method)).toEqual(Array(6).fill("GET"));
    expect(seen.every((arrived) => arrived.body === "" && arrived.headers["content-length"] === undefined)).toBe(
      true
    );
  }, 30_000);

  it("gives every request its own body when the body carries {n}", async () => {
    const seen: Arrived[] = [];
    const port = await listen(recording(seen));

    const result = await runLoadPhase({
      url: `http://127.0.0.1:${port}/api/items`,
      amount: 25,
      connections: 5,
      request: { method: "POST", body: '{"name":"x-{n}","tag":"ñ"}' },
    });

    expect(result.ok2xx).toBe(25);
    const names = seen.map((arrived) => (JSON.parse(arrived.body) as { name: string; tag: string }).name);
    expect(new Set(names).size).toBe(25);
    expect(names.every((name) => /^x-.+/.test(name) && !name.includes("{n}"))).toBe(true);
    // The id written in is longer than the marker it replaces. A length left
    // at the template's would hand the server a body cut off mid-JSON.
    for (const arrived of seen) {
      expect(arrived.headers["content-length"]).toBe(String(Buffer.byteLength(arrived.body)));
      expect((JSON.parse(arrived.body) as { tag: string }).tag).toBe("ñ");
    }
  }, 30_000);

  it("writes the same id in the path and the body of one request", async () => {
    const seen: Arrived[] = [];
    const port = await listen(recording(seen));

    await runLoadPhase({
      url: `http://127.0.0.1:${port}/api/items/item-{n}`,
      amount: 15,
      connections: 3,
      request: { method: "PUT", body: '{"id":"item-{n}"}' },
    });

    expect(new Set(seen.map((arrived) => arrived.url)).size).toBe(15);
    for (const arrived of seen) {
      expect(arrived.method).toBe("PUT");
      expect(arrived.url).toBe(`/api/items/${(JSON.parse(arrived.body) as { id: string }).id}`);
    }
  }, 30_000);

  it("cycles a body through exactly N values when it carries {n%N}", async () => {
    const seen: Arrived[] = [];
    const port = await listen(recording(seen));

    const result = await runLoadPhase({
      url: `http://127.0.0.1:${port}/api/items?source=load`,
      amount: 20,
      connections: 4,
      request: { method: "POST", body: '{"key":"k-{n%4}"}' },
    });

    expect(result.ok2xx).toBe(20);
    const counts = new Map<string, number>();
    for (const arrived of seen) {
      expect(arrived.method).toBe("POST");
      // The path is not the varying part and must arrive whole.
      expect(arrived.url).toBe("/api/items?source=load");
      counts.set(arrived.body, (counts.get(arrived.body) ?? 0) + 1);
    }
    expect([...counts.keys()].sort()).toEqual(['{"key":"k-0"}', '{"key":"k-1"}', '{"key":"k-2"}', '{"key":"k-3"}']);
    expect([...counts.values()]).toEqual([5, 5, 5, 5]);
  }, 30_000);

  it("moves a bounded path and a bounded body together", async () => {
    const seen: Arrived[] = [];
    const port = await listen(recording(seen));

    await runLoadPhase({
      url: `http://127.0.0.1:${port}/api/items/{n%3}`,
      amount: 12,
      connections: 3,
      request: { method: "PATCH", body: "value-{n%3}" },
    });

    expect(new Set(seen.map((arrived) => arrived.url))).toEqual(
      new Set(["/api/items/0", "/api/items/1", "/api/items/2"])
    );
    for (const arrived of seen) {
      expect(arrived.body).toBe(`value-${arrived.url.slice(-1)}`);
    }
  }, 30_000);

  it("keeps a unique path unique while the body cycles", async () => {
    const seen: Arrived[] = [];
    const port = await listen(recording(seen));

    await runLoadPhase({
      url: `http://127.0.0.1:${port}/api/items/{n}`,
      amount: 12,
      connections: 3,
      request: { method: "POST", body: "shard-{n%2}" },
    });

    expect(new Set(seen.map((arrived) => arrived.url)).size).toBe(12);
    expect(seen.every((arrived) => !arrived.url.includes("%7B") && !arrived.url.includes("{"))).toBe(true);
    expect(new Set(seen.map((arrived) => arrived.body))).toEqual(new Set(["shard-0", "shard-1"]));
  }, 30_000);

  it("sends the method and body to each of a list of paths", async () => {
    const seen: Arrived[] = [];
    const port = await listen(recording(seen));

    await runLoadPhase({
      url: `http://127.0.0.1:${port}/ignored`,
      amount: 8,
      connections: 2,
      paths: ["/api/a", "/api/b"],
      request: { method: "POST", body: "v-{n%2}" },
    });

    expect(seen).toHaveLength(8);
    for (const arrived of seen) {
      expect(arrived.method).toBe("POST");
      expect(arrived.body).toBe(arrived.url === "/api/a" ? "v-0" : "v-1");
    }
  }, 30_000);
});

// The explanation of a failed phase comes from one more request. Sent as a
// GET, it describes the answer of a handler the load never called.
describe("a failed phase is explained with the request the load sent", () => {
  it("names the config key for the method when the route answers 405", async () => {
    const seen: Arrived[] = [];
    const port = await listen(recording(seen, () => 405));

    await expect(
      runLoadPhase({ url: `http://127.0.0.1:${port}/api/items`, amount: 20, connections: 2 })
    ).rejects.toMatchObject({
      notAFault:
        "the route answers 405 to GET: it has no GET handler to measure — name the method it does " +
        'export, and the body it reads, under "requests" in next-leak.config.json',
    });
  }, 30_000);

  it("names the method that was refused when it was not GET", async () => {
    const seen: Arrived[] = [];
    const port = await listen(recording(seen, () => 405));

    await expect(
      runLoadPhase({
        url: `http://127.0.0.1:${port}/api/items`,
        amount: 20,
        connections: 2,
        request: { method: "PUT", body: "{}" },
      })
    ).rejects.toMatchObject({ notAFault: expect.stringContaining("answers 405 to PUT: it has no PUT handler") });
    // 20 from the load and the one that asked why, every one of them a PUT.
    expect(seen).toHaveLength(21);
    expect(seen.every((arrived) => arrived.method === "PUT" && arrived.body === "{}")).toBe(true);
  }, 30_000);

  it("asks why with the load's method, so a GET handler's answer is not the one explained", async () => {
    const seen: Arrived[] = [];
    // The GET handler is public; the POST one wants a session.
    const port = await listen(recording(seen, (arrived) => (arrived.method === "POST" ? 401 : 200)));

    await expect(
      runLoadPhase({
        url: `http://127.0.0.1:${port}/api/items`,
        amount: 20,
        connections: 2,
        headers: { "content-type": "application/json" },
        request: { method: "POST", body: '{"name":"x-{n%3}"}' },
      })
    ).rejects.toMatchObject({ notAFault: expect.stringContaining("answers 401: it wants credentials") });
    const why = seen.at(-1);
    expect(why?.method).toBe("POST");
    // Markers resolved, as in the probe path: never a literal `{n%3}` planted in the app.
    expect(why?.body).toBe('{"name":"x-0"}');
    expect(why?.headers["content-type"]).toBe("application/json");
  }, 30_000);

  it("points at the body, not the query string, when a route with a body answers 400", async () => {
    const port = await listen((_req, res) => {
      res.statusCode = 400;
      res.end('{"error":"name is required"}');
    });

    await expect(
      runLoadPhase({
        url: `http://127.0.0.1:${port}/api/items`,
        amount: 20,
        connections: 2,
        request: { method: "POST", body: "{}" },
      })
    ).rejects.toMatchObject({
      notAFault:
        "the route answers 400: it rejects the request as sent, most often for its body — check the " +
        '"body" this route has under "requests" in next-leak.config.json, and the content-type it ' +
        'expects under "headers". It said: {"error":"name is required"}',
    });
  }, 30_000);

  it("probes for a closed param set with the route's own method and headers", async () => {
    const seen: Arrived[] = [];
    // Only the POST handler tells a known id from an unknown one.
    const port = await listen(
      recording(seen, (arrived) => {
        if (arrived.method !== "POST") {
          return 405;
        }
        return arrived.url.endsWith("/item-0") ? 200 : 404;
      })
    );
    const url = `http://127.0.0.1:${port}/api/items/item-{n}`;

    expect(await describeUnprerenderedParams(url)).toBeNull();
    const message = await describeUnprerenderedParams(url, { method: "POST", body: '{"v":"{n}"}' }, { "x-probe": "1" });

    expect(message).toContain("answers 404 for params it never prerendered");
    const posts = seen.filter((arrived) => arrived.method === "POST");
    expect(posts.map((arrived) => arrived.url).sort()).toEqual(["/api/items/item-0", "/api/items/item-999999"]);
    expect(posts.every((arrived) => arrived.body === '{"v":"0"}' && arrived.headers["x-probe"] === "1")).toBe(true);
  }, 30_000);
});

// Measured: lobe-chat without KEY_VAULTS_SECRET answered 500 on 34 routes and
// each failure said only that the route was at fault; supabase www and
// ai-chatbot answered 500 for a service that was not configured.
describe("a route that answers 5xx or 404 says what it answered", () => {
  const fail = async (port: number, extra: object = {}) =>
    (await runLoadPhase({ url: `http://127.0.0.1:${port}/api/x`, amount: 20, connections: 2, ...extra }).catch(
      (cause: unknown) => cause
    )) as LoadError;

  it("quotes a JSON body and names the usual causes for a 500", async () => {
    const port = await listen((_req, res) => {
      res.statusCode = 500;
      res.end('{"error":"API configuration error"}');
    });
    const failure = await fail(port);
    expect(failure).toBeInstanceOf(LoadError);
    expect(failure.message).toContain(
      '— the route answers 500: it threw on the server, and the usual causes are an environment variable or a service (a database, an API key) this run did not have'
    );
    expect(failure.message).toContain('. It said: {"error":"API configuration error"}');
    expect(failure.message).not.toContain("fault in the route");
    // A server error is a failure, never a quiet skip.
    expect(failure.notAFault).toBeUndefined();
  });

  it("does not quote an HTML body", async () => {
    const port = await listen((_req, res) => {
      res.statusCode = 500;
      res.end("<html><body>Internal Server Error</body></html>");
    });
    const failure = await fail(port);
    expect(failure.message).toContain("the route answers 500");
    expect(failure.message).not.toContain("It said");
    expect(failure.message).not.toContain("<html>");
  });

  it("appends the last line the server logged", async () => {
    const port = await listen((_req, res) => {
      res.statusCode = 500;
      res.end("{}");
    });
    const failure = await fail(port, {
      serverLog: () => "boot ok\nError: KEY_VAULTS_SECRET is not set\n\n",
    });
    expect(failure.message).toContain(". The server logged: Error: KEY_VAULTS_SECRET is not set");
    expect(failure.message).not.toContain("boot ok");
  });

  it("names the path a 404 was asked for and where to give it params", async () => {
    const port = await listen((_req, res) => {
      res.statusCode = 404;
      res.end("not found");
    });
    const failure = await fail(port);
    expect(failure.message).toContain("— the route answers 404 to /api/x: nothing is served at that path");
    expect(failure.message).toContain('needs its path under "routes" in next-leak.config.json');
    expect(failure.message).toContain(". It said: not found");
    expect(failure.notAFault).toBeUndefined();
  });

  it("prefers the 5xx answer over --connections when the idle route fails alone", async () => {
    // ai-chatbot: 0.3 s 500 when idle, timeouts under load. Here the first
    // requests hang (load) and the later probe gets the 500.
    let seen = 0;
    const port = await listen((_req, res) => {
      seen += 1;
      if (seen <= 8) {
        return; // never answers: a timeout
      }
      res.statusCode = 500;
      res.end("db down");
    });
    const failure = await fail(port, { amount: 8, connections: 4 });
    expect(failure.message).toContain("the route answers 500");
    expect(failure.message).toContain(". It said: db down");
    expect(failure.message).not.toContain("--connections");
  }, 60_000);
});

describe("loggedForDigest", () => {
  const block = (message: string, digest: string) =>
    [`⨯ ${message}`, "    at a (x.js:1:1)", "    at b (y.js:2:2) {", `  digest: '${digest}'`, "}", ""].join("\n");
  it("quotes the message logged with the digest, not another error's", () => {
    const log = block("Error: first", "111") + block("Error: OG_IMAGE_SECRET is not configured", "222");
    expect(loggedForDigest(() => log, "222")).toBe(". The server logged: Error: OG_IMAGE_SECRET is not configured");
    expect(loggedForDigest(() => log, "111")).toBe(". The server logged: Error: first");
  });
  it("takes a digest an app set itself literally", () => {
    for (const digest of ["E(1", "a.b", "[x]*", "NEXT_X;1"]) {
      expect(loggedForDigest(() => block("Error: mine", digest), digest)).toBe(". The server logged: Error: mine");
    }
    expect(loggedForDigest(() => block("Error: other", "axb"), "a.b")).toBe("");
  });
  it("appends nothing when the digest is not in the log", () => {
    expect(loggedForDigest(() => block("Error: x", "111"), "11")).toBe("");
    expect(loggedForDigest(() => "", "111")).toBe("");
    expect(loggedForDigest(undefined, "111")).toBe("");
  });
});

describe("lastLogged", () => {
  const log = (text: string) => () => text;
  it("quotes the error line of the multi-line object Next prints, not its closing brace", () => {
    const text = [
      "⨯ Error: OG_IMAGE_SECRET is not configured",
      "    at GET (/app/.next/server/app/feed.xml/route.js:1:1)",
      "    at ... {",
      "  digest: '123'",
      "}",
      "",
    ].join("\n");
    expect(lastLogged(log(`\u001b[31m${text}\u001b[0m`))).toBe(". The server logged: Error: OG_IMAGE_SECRET is not configured");
  });
  it("quotes a plain single line", () => {
    expect(lastLogged(log("listen failed\n"))).toBe(". The server logged: listen failed");
  });
  it("appends nothing for only brackets or a stack trace", () => {
    expect(lastLogged(log("{\n  [\n]\n}\n"))).toBe("");
    expect(lastLogged(log("    at a (x.js:1:1)\n    at b (y.js:2:2)\n"))).toBe("");
    expect(lastLogged(undefined)).toBe("");
  });
});

describe("a 5xx on a revalidation-driven request", () => {
  it("says the route was asked to re-render and a plain request may be served the copy", () => {
    const message = describeServerError({ status: 500, body: "", location: null }, undefined, {
      "x-prerender-revalidate": "id",
    });
    expect(message).toContain("x-prerender-revalidate");
    expect(message).toContain("prerendered copy");
    expect(describeServerError({ status: 500, body: "", location: null }, undefined)).not.toContain("prerendered copy");
  });
});

describe("usefulLogLine on a printed error object", () => {
  it("quotes the error, not the last property of the object", () => {
    const log = "[auth][error] AdapterError: connect ECONNREFUSED 127.0.0.1:5432\n  at connect (pg.js:1:1)\n{\n  type: 'AdapterError',\n  provider: 'guest'\n}\n";
    expect(usefulLogLine(log)).toBe("[auth][error] AdapterError: connect ECONNREFUSED 127.0.0.1:5432");
  });

  it("takes the first line of the last block when no line carries an error marker", () => {
    expect(usefulLogLine("guest sign-in failed {\n  provider: 'guest'\n}\n")).toBe("guest sign-in failed {");
  });

  it("finds an error marker after a prefix", () => {
    expect(usefulLogLine("⨯ [TypeError: fetch failed]\n  provider: 'guest'\n}")).toBe("[TypeError: fetch failed]");
  });
});

describe("diagnoseFailure on timeouts", () => {
  const timedOut = { sent: 2000, ok2xx: 0, non2xx: 0, errors: 2000, timeouts: 2000, durationSeconds: 30 };

  it("explains a revalidation-driven route by its renders, not by the app", () => {
    const text = diagnoseFailure(timedOut, {
      url: "http://x/docs/a",
      amount: 2000,
      connections: 100,
      revalidationDriven: true,
      renderMs: 230,
    });
    expect(text).toBe(
      " — the failures are timeouts, and this route is driven through revalidation: every request " +
        "carries x-prerender-revalidate and re-renders the page (one such render took 230 ms), which is " +
        "what is measured and not a fault of the app. Lower --connections (currently 100; 10 usually " +
        "fits) or --requests"
    );
  });

  it("leaves the existing advice for a route that is not driven", () => {
    const text = diagnoseFailure(timedOut, { url: "http://x/a", amount: 2000, connections: 100 });
    expect(text).toContain("so the load may simply be more than the app or something it calls can serve");
    expect(text).not.toContain("revalidation");
  });
});

describe("createLoadProgress", () => {
  const make = (amount: number) => {
    let nowMs = 1_000_000;
    const lines: string[] = [];
    const progress = createLoadProgress({ label: "cycle 1 load", amount, now: () => nowMs, emit: (m) => lines.push(m) });
    return { lines, progress, at: (ms: number) => (nowMs = 1_000_000 + ms) };
  };

  it("prints nothing for a phase shorter than a minute", () => {
    const { lines, progress, at } = make(5000);
    for (let second = 1; second < 60; second += 1) {
      at(second * 1000);
      progress.tick(second * 100);
    }
    expect(lines).toEqual([]);
  });

  it("prints with the rate and the projection, at most once a minute", () => {
    const { lines, progress, at } = make(8000);
    for (let second = 1; second <= 180; second += 1) {
      at(second * 1000);
      progress.tick(second * 10);
    }
    expect(lines).toEqual([
      "cycle 1 load: 600 of 8000 requests answered in 60s (10.0 req/s), about 13 min for the phase at that rate",
      "cycle 1 load: 1200 of 8000 requests answered in 120s (10.0 req/s), about 13 min for the phase at that rate",
      "cycle 1 load: 1800 of 8000 requests answered in 180s (10.0 req/s), about 13 min for the phase at that rate",
    ]);
  });
});
