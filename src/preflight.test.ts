import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { LaunchedApp } from "./launcher.js";
import {
  describeGroups,
  groupByCause,
  judgeAnswers,
  noRouteServes,
  runPreflight,
  summarize,
  type PreflightAnswer,
} from "./preflight.js";

function answer(route: string, status: number | null, extra: Partial<PreflightAnswer["probe"] & object> = {}, logged = ""): PreflightAnswer {
  return {
    route,
    requestPath: route,
    url: `http://127.0.0.1:3000${route}`,
    request: undefined,
    probe: status === null ? null : { status, body: "", location: null, ...extra },
    logged,
  };
}

describe("judgeAnswers", () => {
  it("settles non-2xx answers the way a pass would, and leaves 2xx and unanswered routes alone", () => {
    const verdicts = judgeAnswers([
      answer("/ok", 200),
      answer("/gone", null),
      answer("/boom", 500, { body: "nope" }, "KEY_VAULTS_SECRET missing"),
      answer("/login", 401),
      answer("/missing", 404),
      answer("/teapot", 418),
    ]);
    expect(verdicts.map((v) => [v.route, v.status])).toEqual([
      ["/boom", "failed"],
      ["/login", "skipped"],
      ["/missing", "failed"],
    ]);
    expect(verdicts[0]?.reason).toContain("the route answers 500: it threw on the server");
    expect(verdicts[0]?.reason).toContain("It said: nope. The server logged: KEY_VAULTS_SECRET missing");
  });

  it("skips an optional catch-all answering 404 at its bare prefix, and still fails one given a path", () => {
    const at = (route: string, requestPath: string): PreflightAnswer => ({
      ...answer(route, 404),
      requestPath,
      url: `http://127.0.0.1:3000${requestPath}`,
    });
    const verdicts = judgeAnswers([
      at("/docs/[[...slug]]", "/docs"),
      at("/[[...slug]]", "/"),
      at("/docs/[[...slug]]", "/docs/intro"),
      at("/docs/[...slug]", "/docs"),
    ]);
    expect(verdicts.map((v) => v.status)).toEqual(["skipped", "skipped", "failed", "failed"]);
    expect(verdicts[0]?.reason).toContain("needs a path");
    expect(verdicts[0]?.reason).toContain("sample params");
  });

  it("fails a bare prefix that breaks instead of answering 404", () => {
    expect(judgeAnswers([{ ...answer("/docs/[[...slug]]", 500), requestPath: "/docs" }]).map((v) => v.status)).toEqual(["failed"]);
  });

  it("knows the bare prefix under a base path and with a param in it", () => {
    const at = (route: string, requestPath: string): PreflightAnswer => ({ ...answer(route, 404), requestPath });
    const statuses = (basePath: string, answers: PreflightAnswer[]) => judgeAnswers(answers, basePath).map((v) => v.status);
    expect(
      statuses("/docs", [at("/[[...slug]]", "/docs"), at("/[[...slug]]", "/docs/?q=1"), at("/[[...slug]]", "/docs/intro")])
    ).toEqual(["skipped", "skipped", "failed"]);
    expect(
      statuses("", [
        at("/[lang]/docs/[[...slug]]", "/en/docs"),
        at("/[lang]/docs/[[...slug]]", "/en/docs/intro"),
        at("/[lang]/docs/[[...slug]]", "/en/blog"),
      ])
    ).toEqual(["skipped", "failed", "failed"]);
  });

  it("says a route redirecting to its own path redirects to itself, without advice to measure it", () => {
    const [verdict] = judgeAnswers([answer("/icon.png", 307, { location: "/icon.png" }), answer("/", 200)]);
    expect(verdict?.status).toBe("skipped");
    expect(verdict?.reason).toContain("redirects (307) to itself");
    expect(verdict?.reason).toContain("Accept or Host");
    expect(verdict?.reason).not.toContain("measure that route instead");
  });

  it("advises measuring the target only when it answered 2xx or was not asked", () => {
    const verdicts = judgeAnswers([
      answer("/a", 307, { location: "/b" }),
      answer("/b", 200),
      answer("/c", 307, { location: "/d" }),
      answer("/d", 500),
      answer("/e", 307, { location: "/elsewhere" }),
    ]);
    const byRoute = Object.fromEntries(verdicts.map((v) => [v.route, v.reason]));
    expect(byRoute["/a"]).toContain("measure that route instead");
    expect(byRoute["/c"]).toContain("which answers 500 itself");
    expect(byRoute["/c"]).not.toContain("measure that route instead");
    expect(byRoute["/e"]).toContain("measure that route instead");
  });
});

describe("groupByCause", () => {
  it("groups by status, body and last log line, most common first, with three examples", () => {
    const answers = [
      ...["/a", "/b", "/c", "/d"].map((route) => answer(route, 500, {}, "no secret")),
      answer("/e", 500, {}, "no database"),
      answer("/f", 500, {}, "no database"),
    ];
    const groups = groupByCause(judgeAnswers(answers));
    expect(groups.map((g) => [g.count, g.examples])).toEqual([
      [4, ["/a", "/b", "/c"]],
      [2, ["/e", "/f"]],
    ]);
    const lines = describeGroups(groups, 6);
    expect(lines[0]).toContain("4 of 6 routes (/a, /b, /c, …)");
    expect(lines[0]).toContain("The server logged: no secret");
  });

  it("prints the headers block once when every route redirects to the same place", () => {
    const answers = ["/a", "/b", "/c"].map((route) => answer(route, 307, { location: "/api/auth/guest" }));
    const verdicts = judgeAnswers(answers);
    expect(noRouteServes(answers, verdicts)).toBe(true);
    const lines = describeGroups(groupByCause(verdicts), 3);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('every one of the 3 routes: the route redirects (307) to "/api/auth/guest"');
    expect(lines[1]).toContain('"headers"');
  });
});

describe("noRouteServes", () => {
  it("is false when a route serves, when one did not answer, or when one was left to measure", () => {
    const failing = [answer("/a", 500), answer("/b", 500)];
    expect(noRouteServes(failing, judgeAnswers(failing))).toBe(true);
    const served = [answer("/a", 500), answer("/b", 200)];
    expect(noRouteServes(served, judgeAnswers(served))).toBe(false);
    const silent = [answer("/a", 500), answer("/b", null)];
    expect(noRouteServes(silent, judgeAnswers(silent))).toBe(false);
    const unclassified = [answer("/a", 500), answer("/b", 418)];
    expect(noRouteServes(unclassified, judgeAnswers(unclassified))).toBe(false);
  });
});

describe("summarize", () => {
  it("counts the 2xx answers over the routes asked", () => {
    expect(summarize([answer("/a", 200), answer("/b", 500), answer("/c", null)])).toBe(
      "preflight: 1 of 3 routes answer 2xx"
    );
  });
});

describe("runPreflight", () => {
  const servers: http.Server[] = [];
  afterEach(() => {
    for (const server of servers.splice(0)) {
      server.close();
    }
  });

  async function serve(handler: http.RequestListener): Promise<number> {
    const server = http.createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return (server.address() as AddressInfo).port;
  }

  it("asks every route once as the load would, markers resolved, redirects not followed, then stops the server", async () => {
    const seen: string[] = [];
    const port = await serve((req, res) => {
      seen.push(`${req.method} ${req.url} ${String(req.headers["x-test"])}`);
      if (req.url === "/moved") {
        res.writeHead(307, { location: "/elsewhere" }).end();
        return;
      }
      res.writeHead(req.url === "/boom" ? 500 : 200).end("x");
    });
    let closed = false;
    let readyPath = "";
    const app = { stderr: () => "line one\nlast line\n", close: async () => void (closed = true) } as unknown as LaunchedApp;
    const answers = await runPreflight(
      {
        appPort: port,
        launch: { serverPath: "s.js", workDir: "w", bootstrapPath: "b.js" },
        routes: [
          { route: "/a", requestPath: "/a", headers: { "x-test": "1" }, request: undefined },
          { route: "/posts/[id]", requestPath: "/posts/post-{n%5}", headers: undefined, request: { method: "POST", body: "{}" } },
          { route: "/moved", requestPath: "/moved", headers: undefined, request: undefined },
          { route: "/boom", requestPath: "/boom", headers: undefined, request: undefined },
        ],
      },
      async (options) => {
        readyPath = options.readyPath ?? "";
        return app;
      }
    );
    expect(readyPath).toBe("/a");
    expect(closed).toBe(true);
    expect(seen.sort()).toEqual(["GET /a 1", "GET /boom undefined", "GET /moved undefined", "POST /posts/post-0 undefined"]);
    expect(answers?.map((a) => [a.route, a.probe?.status])).toEqual([
      ["/a", 200],
      ["/posts/[id]", 200],
      ["/moved", 307],
      ["/boom", 500],
    ]);
    expect(answers?.[2]?.probe?.location).toBe("/elsewhere");
    expect(answers?.[3]?.logged).toBe("line one\nlast line\n");
  });

  it("settles a route on several paths only when none answers 2xx: /[lang] lists /cn (200) and /en (307)", async () => {
    const seen: string[] = [];
    const port = await serve((req, res) => {
      seen.push(req.url ?? "");
      if (req.url === "/cn") {
        res.writeHead(200).end("x");
      } else if (req.url === "/en") {
        res.writeHead(307, { location: "/" }).end();
      } else if (req.url === "/a" || req.url === "/b") {
        res.writeHead(404).end();
      } else {
        res.writeHead(200).end("x");
      }
    });
    const app = { stderr: () => "", close: async () => {} } as unknown as LaunchedApp;
    const answers = await runPreflight(
      {
        appPort: port,
        launch: { serverPath: "s.js", workDir: "w", bootstrapPath: "b.js" },
        routes: [
          { route: "/[lang]", requestPath: "/en", paths: ["/en", "/cn"], headers: undefined, request: undefined },
          { route: "/[x]", requestPath: "/a", paths: ["/a", "/b"], headers: undefined, request: undefined },
        ],
      },
      async () => app
    );
    expect(answers?.[0]?.probe?.status).toBe(200);
    expect(answers?.[0]?.requestPath).toBe("/cn");
    expect(answers?.[1]?.probe?.status).toBe(404);
    expect(answers?.[1]?.requestPath).toBe("/a");
    const verdicts = judgeAnswers(answers ?? []);
    expect(verdicts.map((v) => v.route)).toEqual(["/[x]"]);
    expect(seen.filter((p) => p === "/a" || p === "/b").sort()).toEqual(["/a", "/b"]);
  });

  describe("looking for paths when no planned route answers 2xx", () => {
    async function discover(status: number, location?: string) {
      const seen: string[] = [];
      const port = await serve((req, res) => {
        seen.push(req.url ?? "");
        if (req.url === "/") {
          res.writeHead(status, location === undefined ? {} : { location }).end();
        } else {
          res.writeHead(req.url === "/en" ? 200 : 404).end("x");
        }
      });
      const found = new Map();
      const answers = await runPreflight(
        {
          appPort: port,
          launch: { serverPath: "s.js", workDir: "w", bootstrapPath: "b.js" },
          routes: [{ route: "/", requestPath: "/", headers: undefined, request: undefined }],
          found,
          discover: {
            routes: [{ route: "/[locale]", headers: undefined, request: undefined }],
            routesManifest: { version: 3, basePath: "", staticRoutes: [], dynamicRoutes: [{ page: "/[locale]", regex: "^/([^/]+?)(?:/)?$" }] },
            prerenderManifest: undefined,
            headers: undefined,
            serve: (path: string) => path,
          },
        },
        async () => ({ stderr: () => "", close: async () => {} }) as unknown as LaunchedApp
      );
      return { found, answers, seen };
    }

    it("follows a redirect within the app: / answers 307 to /en", async () => {
      const { found, answers } = await discover(307, "/en");
      expect(answers?.map((entry) => entry.probe?.status)).toEqual([307]);
      expect([...found]).toEqual([["/[locale]", { paths: ["/en"], note: "redirect from /" }]]);
    });

    it("asks for nothing more when the redirect leaves the app", async () => {
      const { found, seen } = await discover(307, "https://login.example.com/en");
      expect(found.size).toBe(0);
      expect(seen).toEqual(["/"]);
    });

    it("asks for nothing more when the app only answers errors", async () => {
      const { seen } = await discover(500);
      expect(seen).toEqual(["/"]);
    });
  });

  it("keeps a route that did not answer as null, and returns null when the server does not start", async () => {
    const port = await serve(() => {});
    const dead = await runPreflight({
      appPort: port,
      launch: { serverPath: "s.js", workDir: "w", bootstrapPath: "b.js" },
      routes: [{ route: "/a", requestPath: "/a", headers: undefined, request: undefined }],
    }, async () => {
      throw new Error("no server");
    });
    expect(dead).toBeNull();
  });
});

describe("redirects to one destination (ai-chatbot)", () => {
  const guest = (route: string) =>
    answer(route, 307, { location: `/api/auth/guest?redirectUrl=${encodeURIComponent(route)}` });
  const answers = [
    guest("/api/chat"),
    guest("/api/history"),
    guest("/api/vote"),
    guest("/api/files"),
    answer("/api/auth/guest", 500, {}, "Error: connect ECONNREFUSED\n  provider: 'guest'\n}"),
  ];

  it("groups redirects whose Location differs only in its query into one cause, showing the path", () => {
    const groups = groupByCause(judgeAnswers(answers));
    expect(groups.map((g) => g.count)).toEqual([4, 1]);
    const lines = describeGroups(groups, 5);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain("4 of 5 routes (/api/chat, /api/history, /api/vote, …)");
    expect(lines[0]).toContain('to "/api/auth/guest"');
    expect(lines[0]).not.toContain("redirectUrl");
  });

  it("does not say to measure a destination that was probed and answered 500; says what it answered", () => {
    const [line] = describeGroups(groupByCause(judgeAnswers(answers)), 5);
    expect(line).not.toContain("measure that route instead");
    expect(line).toContain("every one of them redirects (307)");
    expect(line).toContain("which answers 500 itself");
    for (const verdict of judgeAnswers(answers).filter((v) => v.status3xxLocation !== null)) {
      expect(verdict.reason).toContain("which answers 500 itself");
    }
  });

  it("keeps today's advice when the destination was not probed", () => {
    const lines = describeGroups(groupByCause(judgeAnswers([guest("/a"), guest("/b"), answer("/c", 200)])), 3);
    expect(lines[0]).toContain('2 of 3 routes (/a, /b): the route redirects (307) to "/api/auth/guest" — measure that route instead');
  });

  it("names a single route without a count, and several with a capped list", () => {
    const one = describeGroups(groupByCause(judgeAnswers(answers)), 5)[1];
    expect(one?.startsWith("/api/auth/guest: the route answers 500")).toBe(true);
    expect(one).toContain("The server logged: Error: connect ECONNREFUSED");
  });
});
