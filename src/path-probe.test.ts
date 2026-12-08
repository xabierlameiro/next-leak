import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { answeringPaths } from "./path-probe.js";

let server: http.Server | undefined;

afterEach(async () => {
  await new Promise((resolve) => (server === undefined ? resolve(null) : server.close(resolve)));
  server = undefined;
});

async function serve(statusFor: (url: string) => number): Promise<string> {
  server = http.createServer((request, response) => {
    const status = statusFor(request.url ?? "");
    response.writeHead(status, status === 307 ? { location: "/elsewhere" } : {});
    response.end();
  });
  const listening = server;
  await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
  const address = listening.address();
  if (address === null || typeof address === "string") {
    throw new Error("no port");
  }
  return `http://127.0.0.1:${address.port}`;
}

describe("answeringPaths", () => {
  it("drops the paths that redirect or fail and keeps the order of the rest", async () => {
    const origin = await serve((url) => (url === "/guides/laravel" ? 307 : url === "/guides/gone" ? 404 : 200));

    expect(
      await answeringPaths(origin, ["/guides/astro", "/guides/laravel", "/guides/gone", "/guides/vite"], undefined)
    ).toEqual(["/guides/astro", "/guides/vite"]);
  });

  it("returns the whole list when no path answers, so the load reports the failure", async () => {
    const origin = await serve(() => 404);

    expect(await answeringPaths(origin, ["/a", "/b"], undefined)).toEqual(["/a", "/b"]);
  });

  it("sends the route's headers with each probe", async () => {
    const seen: Array<string | undefined> = [];
    server = http.createServer((request, response) => {
      seen.push(request.headers["x-prerender-revalidate"] as string | undefined);
      response.end();
    });
    const listening = server;
    await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
    const address = listening.address();
    if (address === null || typeof address === "string") {
      throw new Error("no port");
    }

    await answeringPaths(`http://127.0.0.1:${address.port}`, ["/a"], { "x-prerender-revalidate": "id" });

    expect(seen).toEqual(["id"]);
  });
});

describe("answeringPaths with a method and body", () => {
  it("asks the way the load will, so a POST-only route is not dropped for answering a GET with 405", async () => {
    const bodies: string[] = [];
    server = http.createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        bodies.push(Buffer.concat(chunks).toString());
        response.writeHead(request.method === "POST" && request.headers["content-type"] === "application/json" ? 200 : 405);
        response.end();
      });
    });
    const listening = server;
    await new Promise<void>((resolve) => listening.listen(0, "127.0.0.1", resolve));
    const address = listening.address();
    if (address === null || typeof address === "string") throw new Error("no port");
    const origin = `http://127.0.0.1:${address.port}`;

    expect(await answeringPaths(origin, ["/a", "/b"], undefined, { method: "POST", body: '{"id":{n}}' })).toEqual([
      "/a",
      "/b",
    ]);
    // The marker is filled in for a probe, not sent literally.
    expect(bodies).toEqual(['{"id":0}', '{"id":0}']);
  });
});
