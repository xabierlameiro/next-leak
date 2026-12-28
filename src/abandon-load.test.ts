import http from "node:http";
import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { runAbandonPhase } from "./abandon-load.js";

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

// autocannon cannot express this: its timeout is in whole seconds, so a route
// answering in milliseconds is never abandoned. Real leaks live on that path
// (vercel/next.js#89091: ServerResponse retained after an early disconnect).
describe("runAbandonPhase", () => {
  it("hangs up on a route that starts streaming and never finishes", async () => {
    let started = 0;
    const port = await listen((_req, res) => {
      started += 1;
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("chunk");
      setTimeout(() => res.end("late"), 30_000).unref();
    });

    const result = await runAbandonPhase({
      url: `http://127.0.0.1:${port}/slow`,
      amount: 10,
      connections: 5,
      abandonAfterMs: 30,
    });

    expect(result.sent).toBe(10);
    expect(result.abandoned).toBe(10);
    expect(result.completed).toBe(0);
    // The client hangs up as soon as it has written, so on a loaded runner the
    // server can still be parsing the last requests when the phase resolves.
    // Waiting for the count removes that race instead of weakening the check:
    // if the requests genuinely never arrive, this still fails.
    const deadline = Date.now() + 10_000;
    while (started < 10 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(started).toBe(10);
  }, 30_000);

  it("counts responses that beat the abandon window as completed", async () => {
    const port = await listen((req, res) => res.end("fast"));
    const result = await runAbandonPhase({
      url: `http://127.0.0.1:${port}/fast`,
      amount: 10,
      connections: 5,
      abandonAfterMs: 2000,
    });
    expect(result.completed).toBe(10);
    expect(result.abandoned).toBe(0);
  }, 30_000);

  it("sends configured headers on the abandoned requests", async () => {
    const seen: Array<string | undefined> = [];
    const port = await listen((req, res) => {
      seen.push(req.headers["accept-encoding"] as string | undefined);
      res.write("chunk");
      setTimeout(() => res.end(), 30_000).unref();
    });
    await runAbandonPhase({
      url: `http://127.0.0.1:${port}/x`,
      amount: 4,
      connections: 2,
      abandonAfterMs: 30,
      headers: { "accept-encoding": "gzip" },
    });
    expect(seen).toHaveLength(4);
    expect(seen.every((value) => value === "gzip")).toBe(true);
  }, 30_000);
});

// Caught by the run.json audit trail: the abandon timer used to start when
// the socket was created, so under concurrency most "abandoned" requests were
// never actually sent — the server never saw them and the experiment proved
// nothing.
describe("abandonment accounting", () => {
  it("only counts requests that actually reached the server", async () => {
    let received = 0;
    const port = await listen((_req, res) => {
      received += 1;
      res.write("chunk");
      setTimeout(() => res.end(), 30_000).unref();
    });

    const result = await runAbandonPhase({
      url: `http://127.0.0.1:${port}/x`,
      amount: 200,
      connections: 100,
      abandonAfterMs: 20,
    });

    expect(result.sent).toBe(200);
    expect(result.abandoned).toBe(200);
    // The client hangs up as soon as it has written, so the server may still
    // be parsing the last requests when runAbandonPhase resolves. Waiting for
    // the count removes that race instead of loosening the assertion: if the
    // requests genuinely never arrive, this still fails.
    const deadline = Date.now() + 10_000;
    while (received < 200 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(received).toBe(200);
    // Never more abandonments than requests actually sent.
    expect(result.abandoned).toBeLessThanOrEqual(result.sent);
  }, 60_000);
});

// Mutation survivors that mattered: a wrong header join corrupts the request,
// an unhandled connect error hangs the phase, and losing the concurrency cap
// silently turns `--connections 24` into 1500 sockets.
describe("request shape and limits", () => {
  it("sends every configured header on its own line", async () => {
    const seen: Array<Record<string, string | string[] | undefined>> = [];
    const port = await listen((req, res) => {
      seen.push(req.headers);
      res.write("chunk");
      setTimeout(() => res.end(), 30_000).unref();
    });

    await runAbandonPhase({
      url: `http://127.0.0.1:${port}/x`,
      amount: 2,
      connections: 1,
      abandonAfterMs: 20,
      headers: { "accept-encoding": "gzip", "x-probe": "yes" },
    });

    expect(seen).toHaveLength(2);
    expect(seen[0]?.["accept-encoding"]).toBe("gzip");
    expect(seen[0]?.["x-probe"]).toBe("yes");
  }, 30_000);

  it("counts connect errors instead of hanging the phase", async () => {
    const port = await listen(() => undefined);
    await new Promise<void>((resolve) => server?.close(() => resolve()));
    server = undefined;

    const result = await runAbandonPhase({
      url: `http://127.0.0.1:${port}/x`,
      amount: 4,
      connections: 2,
      abandonAfterMs: 10,
    });

    expect(result.errors).toBe(4);
    expect(result.sent).toBe(0);
    expect(result.completed).toBe(0);
  }, 30_000);

  it("never opens more sockets at once than the configured connections", async () => {
    let open = 0;
    let peak = 0;
    const port = await listen((_req, res) => {
      res.write("chunk");
      setTimeout(() => res.end(), 30_000).unref();
    });
    server?.on("connection", (socket) => {
      open += 1;
      peak = Math.max(peak, open);
      socket.once("close", () => {
        open -= 1;
      });
    });

    await runAbandonPhase({
      url: `http://127.0.0.1:${port}/x`,
      amount: 40,
      connections: 4,
      abandonAfterMs: 15,
    });

    // Sockets the client already destroyed linger until their `close` event
    // reaches the server, so the observed peak can exceed the cap by however
    // many teardowns are in flight — a timing artefact, not extra concurrency.
    // The failure this guards against is the cap being ignored altogether
    // (all 40 at once), so the bound only needs to sit well below that.
    expect(peak).toBeLessThan(10);
  }, 60_000);
});

// vercel/next.js#94919 retains the RSC stream's tee branch when a client
// reads part of a response and disappears. Closing on the first byte made
// that scenario impossible to reproduce: the run only ever tested clients
// that left before the server said anything.
describe("mid-stream abandonment", () => {
  it("counts an abandonment that happened after the response started", async () => {
    const port = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("first chunk");
      // Never ends: the client must be the one to give up.
      setTimeout(() => res.end(), 30_000).unref();
    });

    const result = await runAbandonPhase({
      url: `http://127.0.0.1:${port}/x`,
      amount: 20,
      connections: 5,
      abandonAfterMs: 300,
    });

    expect(result.sent).toBe(20);
    expect(result.abandoned).toBe(20);
    expect(result.abandonedMidStream).toBe(20);
    expect(result.completed).toBe(0);
  }, 60_000);

  // The fix for the connect-relative deadline: under load a server's first
  // byte arrives long after any sane `abandonAfterMs`. Measured against the
  // #94919 repro, the old timing produced 2 mid-stream cuts out of ~1500.
  it("waits for the first byte however late it is, then cuts mid-stream", async () => {
    const port = await listen((_req, res) => {
      // First byte far beyond the abandon window, exactly like a saturated
      // route: the deadline must start here, not when the request was sent.
      setTimeout(() => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("first chunk");
      }, 400).unref();
      setTimeout(() => res.end(), 30_000).unref();
    });

    const result = await runAbandonPhase({
      url: `http://127.0.0.1:${port}/x`,
      amount: 10,
      connections: 5,
      abandonAfterMs: 20,
    });

    expect(result.abandoned).toBe(10);
    expect(result.abandonedMidStream).toBe(10);
    expect(result.abandonedBeforeResponse).toBe(0);
  }, 60_000);

  // Caught by mutation testing: without the early return in the data handler,
  // every chunk re-arms the timer and the cut lands `abandonAfterMs` after the
  // LAST byte instead of the first — on a stream that keeps sending, that is
  // never. The deadline must be relative to the start of the response.
  it("cuts relative to the first byte, not the last, on a chunked stream", async () => {
    const port = await listen((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.write("first");
      // Keeps sending well past the abandon window; a last-byte-relative
      // deadline would never fire while this runs.
      const chunker = setInterval(() => res.write("more"), 20);
      chunker.unref();
      setTimeout(() => {
        clearInterval(chunker);
        res.end();
      }, 30_000).unref();
    });

    const started = Date.now();
    const result = await runAbandonPhase({
      url: `http://127.0.0.1:${port}/x`,
      amount: 6,
      connections: 3,
      abandonAfterMs: 30,
    });

    expect(result.abandonedMidStream).toBe(6);
    expect(result.completed).toBe(0);
    // Two rounds of ~30ms cuts, not two rounds of "whenever the stream stops".
    expect(Date.now() - started).toBeLessThan(5000);
  }, 60_000);

  // Also from mutation testing: an unhandled socket error left the request
  // promise pending forever, which would hang a load phase rather than fail it.
  // What a hang-up looks like to the client is platform-dependent — macOS
  // reports an error where Linux sees a clean close — so the invariant worth
  // asserting is that the phase ends and every request is accounted for.
  it("finishes the phase when the server hangs up on every connection", async () => {
    const port = await listen(() => {
      // Never responds; the socket is destroyed from the server side below.
    });
    server?.on("connection", (socket) => {
      socket.destroy(new Error("boom"));
    });

    const result = await runAbandonPhase({
      url: `http://127.0.0.1:${port}/x`,
      amount: 4,
      connections: 2,
      abandonAfterMs: 10,
    });

    expect(result.errors + result.abandoned + result.completed).toBe(4);
  }, 30_000);

  it("gives up on a route that never sends a byte, counting it pre-response", async () => {
    const port = await listen(() => {
      // Never responds at all: only the first-byte budget can end this.
      });

    const result = await runAbandonPhase({
      url: `http://127.0.0.1:${port}/x`,
      amount: 4,
      connections: 4,
      abandonAfterMs: 10,
    });

    expect(result.abandoned).toBe(4);
    expect(result.abandonedMidStream).toBe(0);
    expect(result.abandonedBeforeResponse).toBe(4);
  }, 60_000);

  it("counts a response that finished in time as completed, not abandoned", async () => {
    const port = await listen((_req, res) => res.end("done"));

    const result = await runAbandonPhase({
      url: `http://127.0.0.1:${port}/x`,
      amount: 20,
      connections: 5,
      abandonAfterMs: 3000,
    });

    expect(result.completed).toBe(20);
    expect(result.abandoned).toBe(0);
  }, 60_000);

  // The pair below is the whole point of the request origin: same server, same
  // deadline, opposite outcomes. Modelled on the vercel/next.js#84648 repro,
  // whose upstream answers well after the window its own load generator uses.
  describe("abandonFrom: request", () => {
    const slowFirstByte: http.RequestListener = (_req, res) => {
      setTimeout(() => res.end("late"), 2000).unref();
    };

    it("cuts before the first byte on a route that has not started answering", async () => {
      const port = await listen(slowFirstByte);

      const result = await runAbandonPhase({
        url: `http://127.0.0.1:${port}/slow`,
        amount: 6,
        connections: 3,
        abandonAfterMs: 40,
        abandonFrom: "request",
      });

      expect(result.abandoned).toBe(6);
      expect(result.abandonedBeforeResponse).toBe(6);
      expect(result.abandonedMidStream).toBe(0);
      expect(result.completed).toBe(0);
    }, 60_000);

    it("leaves that same route untouched under the default origin", async () => {
      const port = await listen(slowFirstByte);

      const result = await runAbandonPhase({
        url: `http://127.0.0.1:${port}/slow`,
        amount: 6,
        connections: 3,
        abandonAfterMs: 40,
      });

      // The deadline never arms: the first byte arrives at 2s, inside the
      // first-byte budget, and the response completes immediately after.
      expect(result.abandoned).toBe(0);
      expect(result.completed).toBe(6);
    }, 60_000);

    it("still counts a cut as mid-stream when bytes had arrived", async () => {
      const port = await listen((_req, res) => {
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("chunk");
        setTimeout(() => res.end("late"), 30_000).unref();
      });

      const result = await runAbandonPhase({
        url: `http://127.0.0.1:${port}/streaming`,
        amount: 6,
        connections: 3,
        abandonAfterMs: 60,
        abandonFrom: "request",
      });

      expect(result.abandoned).toBe(6);
      expect(result.abandonedMidStream).toBe(6);
      expect(result.abandonedBeforeResponse).toBe(0);
    }, 60_000);

    it("does not restart the deadline when the first byte arrives", async () => {
      // Answers at 60ms with a body it never finishes. Under the first-byte
      // origin the cut would land 400ms after that byte; under this one it
      // must land 100ms after the request, so ~40ms after the byte.
      const port = await listen((_req, res) => {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "text/plain" });
          res.write("chunk");
        }, 60).unref();
        setTimeout(() => res.end("late"), 30_000).unref();
      });

      const started = Date.now();
      const result = await runAbandonPhase({
        url: `http://127.0.0.1:${port}/streaming`,
        amount: 3,
        connections: 3,
        abandonAfterMs: 100,
        abandonFrom: "request",
      });

      expect(result.abandoned).toBe(3);
      expect(Date.now() - started).toBeLessThan(400);
    }, 60_000);
  });
});

/**
 * A TCP server that keeps every byte each connection wrote, answers once and
 * hangs up. Deliberately not an HTTP server: this phase writes its requests by
 * hand, and a parser between the socket and the assertion would forgive what a
 * stricter one refuses — a missing blank line, a length that is off by one.
 */
async function capturingBytes(): Promise<{ port: number; requests: string[]; close: () => Promise<void> }> {
  const requests: string[] = [];
  const raw = net.createServer((socket) => {
    const chunks: Buffer[] = [];
    let answered = false;
    socket.on("data", (chunk: Buffer) => {
      chunks.push(chunk);
      if (!answered) {
        answered = true;
        // Answered a beat later, so a body written after the head would still
        // have arrived by the time the client sees the response and leaves.
        setTimeout(() => socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok"), 20);
      }
    });
    socket.on("error", () => {});
    socket.on("close", () => requests.push(Buffer.concat(chunks).toString("utf8")));
  });
  await new Promise<void>((resolve) => raw.listen(0, "127.0.0.1", resolve));
  const address = raw.address();
  if (address === null || typeof address === "string") {
    throw new Error("no port");
  }
  return {
    port: address.port,
    requests,
    close: () => new Promise((resolve) => raw.close(() => resolve())),
  };
}

/** The client can resolve before the server has seen every socket close. */
async function allArrived(requests: readonly string[], amount: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (requests.length < amount && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// The abandon phase writes `GET <path> HTTP/1.1` on a raw socket. A route
// measured with POST needs the method on that line, the body after the blank
// line and its length declared, or the server reads an empty body and the
// phase measures a handler parsing nothing.
describe("the bytes of an abandoned request", () => {
  it("writes a GET with no body exactly as it always has", async () => {
    const server = await capturingBytes();
    try {
      await runAbandonPhase({
        url: `http://127.0.0.1:${server.port}/api/items?page=2`,
        amount: 2,
        connections: 1,
        abandonAfterMs: 2000,
        headers: { "x-probe": "yes" },
      });
      await allArrived(server.requests, 2);

      const expected =
        `GET /api/items?page=2 HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${server.port}\r\n` +
        `x-probe: yes\r\n` +
        `Connection: close\r\n\r\n`;
      expect(server.requests).toEqual([expected, expected]);
    } finally {
      await server.close();
    }
  }, 30_000);

  it("writes the method, the length in bytes and the body", async () => {
    const server = await capturingBytes();
    try {
      // 16 characters, 18 bytes: a length counted in characters loses the end.
      const body = '{"name":"ñandú"}';
      expect(body).toHaveLength(16);
      expect(Buffer.byteLength(body)).toBe(18);

      await runAbandonPhase({
        url: `http://127.0.0.1:${server.port}/api/items`,
        amount: 2,
        connections: 1,
        abandonAfterMs: 2000,
        headers: { "content-type": "application/json" },
        request: { method: "POST", body },
      });
      await allArrived(server.requests, 2);

      const expected =
        `POST /api/items HTTP/1.1\r\n` +
        `Host: 127.0.0.1:${server.port}\r\n` +
        `content-type: application/json\r\n` +
        `Content-Length: 18\r\n` +
        `Connection: close\r\n\r\n` +
        body;
      expect(server.requests).toEqual([expected, expected]);
    } finally {
      await server.close();
    }
  }, 30_000);

  it("writes a method without a body as a request without a length", async () => {
    const server = await capturingBytes();
    try {
      await runAbandonPhase({
        url: `http://127.0.0.1:${server.port}/api/items/7`,
        amount: 1,
        connections: 1,
        abandonAfterMs: 2000,
        request: { method: "DELETE" },
      });
      await allArrived(server.requests, 1);

      expect(server.requests).toEqual([
        `DELETE /api/items/7 HTTP/1.1\r\nHost: 127.0.0.1:${server.port}\r\nConnection: close\r\n\r\n`,
      ]);
    } finally {
      await server.close();
    }
  }, 30_000);

  it("cycles the body through N values in the order the requests are written", async () => {
    const server = await capturingBytes();
    try {
      await runAbandonPhase({
        url: `http://127.0.0.1:${server.port}/api/items`,
        amount: 7,
        // One connection, so the order on the wire is the order of the counter.
        connections: 1,
        abandonAfterMs: 2000,
        request: { method: "POST", body: "key-{n%3}" },
      });
      await allArrived(server.requests, 7);

      expect(server.requests.map((request) => request.split("\r\n\r\n")[1])).toEqual([
        "key-0",
        "key-1",
        "key-2",
        "key-0",
        "key-1",
        "key-2",
        "key-0",
      ]);
    } finally {
      await server.close();
    }
  }, 30_000);

  it("gives every request its own body when it carries {n}, with the length of what it wrote", async () => {
    const server = await capturingBytes();
    try {
      await runAbandonPhase({
        url: `http://127.0.0.1:${server.port}/api/items`,
        amount: 12,
        connections: 4,
        abandonAfterMs: 2000,
        request: { method: "POST", body: '{"name":"x-{n}"}' },
      });
      await allArrived(server.requests, 12);

      const bodies = server.requests.map((request) => request.split("\r\n\r\n")[1] ?? "");
      expect(new Set(bodies).size).toBe(12);
      for (const [index, body] of bodies.entries()) {
        expect((JSON.parse(body) as { name: string }).name).toMatch(/^x-[0-9a-f-]{36}$/);
        expect(server.requests[index]).toContain(`\r\nContent-Length: ${Buffer.byteLength(body)}\r\n`);
      }
    } finally {
      await server.close();
    }
  }, 30_000);

  const pathOf = (request: string): string => request.split(" ")[1] ?? "";

  it("gives every request its own URL when the path carries {n}", async () => {
    const server = await capturingBytes();
    try {
      await runAbandonPhase({
        url: `http://127.0.0.1:${server.port}/blog/post-{n}?ref={n}`,
        amount: 12,
        connections: 4,
        abandonAfterMs: 2000,
      });
      await allArrived(server.requests, 12);

      const paths = server.requests.map(pathOf);
      expect(new Set(paths).size).toBe(12);
      for (const path of paths) {
        expect(path).toMatch(/^\/blog\/post-([0-9a-f-]{36})\?ref=\1$/);
      }
    } finally {
      await server.close();
    }
  }, 30_000);

  it("cycles the path through N values in the order the requests are written", async () => {
    const server = await capturingBytes();
    try {
      await runAbandonPhase({
        url: `http://127.0.0.1:${server.port}/blog/{n%3}`,
        amount: 5,
        connections: 1,
        abandonAfterMs: 2000,
      });
      await allArrived(server.requests, 5);

      expect(server.requests.map(pathOf)).toEqual(["/blog/0", "/blog/1", "/blog/2", "/blog/0", "/blog/1"]);
    } finally {
      await server.close();
    }
  }, 30_000);

  it("gives a request the same value in its path and its body", async () => {
    const server = await capturingBytes();
    try {
      const phase = { amount: 4, connections: 1, abandonAfterMs: 2000 };
      const origin = `http://127.0.0.1:${server.port}`;
      await runAbandonPhase({
        ...phase,
        url: `${origin}/api/items/{n}`,
        request: { method: "PUT", body: "{n}" },
      });
      await runAbandonPhase({
        ...phase,
        url: `${origin}/api/items/{n%2}`,
        request: { method: "PUT", body: "{n%2}" },
      });
      await allArrived(server.requests, 8);

      expect(server.requests).toHaveLength(8);
      for (const request of server.requests) {
        expect(pathOf(request)).toBe(`/api/items/${request.split("\r\n\r\n")[1]}`);
      }
    } finally {
      await server.close();
    }
  }, 30_000);

  it("requests each listed path in turn instead of the one in the url", async () => {
    const server = await capturingBytes();
    try {
      await runAbandonPhase({
        url: `http://127.0.0.1:${server.port}/blog/a`,
        amount: 5,
        connections: 1,
        abandonAfterMs: 2000,
        paths: ["/blog/a", "/blog/ñ?page=2", "/blog/c"],
        request: { method: "POST", body: "key-{n%2}" },
      });
      await allArrived(server.requests, 5);

      expect(server.requests.map((request) => [pathOf(request), request.split("\r\n\r\n")[1]])).toEqual([
        ["/blog/a", "key-0"],
        ["/blog/%C3%B1?page=2", "key-1"],
        ["/blog/c", "key-0"],
        ["/blog/a", "key-1"],
        ["/blog/%C3%B1?page=2", "key-0"],
      ]);
    } finally {
      await server.close();
    }
  }, 30_000);

  it("falls back to the url when the list of paths is empty", async () => {
    const server = await capturingBytes();
    try {
      await runAbandonPhase({
        url: `http://127.0.0.1:${server.port}/blog/a`,
        amount: 2,
        connections: 1,
        abandonAfterMs: 2000,
        paths: [],
      });
      await allArrived(server.requests, 2);

      expect(server.requests.map(pathOf)).toEqual(["/blog/a", "/blog/a"]);
    } finally {
      await server.close();
    }
  }, 30_000);

  it("is a request a real HTTP server parses, body included, before the client hangs up", async () => {
    const seen: Array<{ method: string | undefined; body: string }> = [];
    const port = await listen((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        seen.push({ method: req.method, body: Buffer.concat(chunks).toString("utf8") });
        // Starts answering and never finishes: every request is abandoned.
        res.write("chunk");
        setTimeout(() => res.end(), 30_000).unref();
      });
    });

    const result = await runAbandonPhase({
      url: `http://127.0.0.1:${port}/api/items`,
      amount: 6,
      connections: 3,
      abandonAfterMs: 20,
      request: { method: "PUT", body: '{"key":"k-{n%2}"}' },
    });

    expect(result.abandonedMidStream).toBe(6);
    expect(seen.map((entry) => entry.method)).toEqual(Array(6).fill("PUT"));
    expect(seen.map((entry) => entry.body).sort()).toEqual([
      ...Array(3).fill('{"key":"k-0"}'),
      ...Array(3).fill('{"key":"k-1"}'),
    ]);
  }, 30_000);
});
