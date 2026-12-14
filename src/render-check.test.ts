import { describe, expect, it } from "vitest";
import { inspectRender, redirectTarget, RenderRedirect, renderErrorDigest } from "./render-check.js";

// The tail of a real page: vercel/next.js#92287's reproduction on 16.4.6, run
// without the environment variable its data fetch needs. Status 200.
const ERRORED = String.raw`<script>self.__next_f.push([1,"19:E{\"digest\":\"3227098399\"}\n"])</script><script>$RX=function(b,c,d,e,f){var a=document.getElementById(b);a&&(b=a.previousSibling,b.data="$!",a=a.dataset,null!=c&&(a.dgst=c),d&&(a.msg=d),e&&(a.stck=e),f&&(a.cstck=f),b._reactRetry&&b._reactRetry())};;$RX("B:0","3227098399")</script></body></html>`;

const HEALTHY = `<!DOCTYPE html><html><body><main><h1>Synthetic page</h1></main><script>self.__next_f.push([1,"1:\\"$Sreact.fragment\\"\\n"])</script></body></html>`;

describe("renderErrorDigest", () => {
  it("reads the digest React streams for a failed boundary", () => {
    expect(renderErrorDigest(ERRORED)).toBe("3227098399");
  });

  it("reads it from the Flight row when the boundary call is absent", () => {
    expect(renderErrorDigest(String.raw`self.__next_f.push([1,"19:E{\"digest\":\"42\"}\n"])`)).toBe("42");
  });

  it("does not read a client-side bailout as an error, and finds a real error after one", () => {
    const bailout = ERRORED.split("3227098399").join("BAILOUT_TO_CLIENT_SIDE_RENDERING");
    expect(renderErrorDigest(bailout)).toBeNull();
    expect(renderErrorDigest(`${bailout}<script>$RX("B:1","77")</script>`)).toBe("77");
    expect(renderErrorDigest(`${bailout}<script>self.__next_f.push([1,"1a:E{\\"digest\\":\\"88\\"}\\n"])</script>`)).toBe("88");
  });

  it("finds nothing in a page that rendered, or in $RX's own definition", () => {
    expect(renderErrorDigest(HEALTHY)).toBeNull();
    expect(renderErrorDigest('<script>$RX=function(b,c,d,e,f){}</script>')).toBeNull();
  });
});

describe("inspectRender", () => {
  const html = (body: string, status = 200) =>
    async () => new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8" } });

  it("explains a render that failed behind a 200, naming the digest", async () => {
    const message = await inspectRender("http://127.0.0.1:1/x", undefined, html(ERRORED));
    expect(message).toContain("answers 200 but its render failed");
    expect(message).toContain("React digest 3227098399");
  });

  it("quotes the error the server logged with the digest", async () => {
    const log = "⨯ Error: OG_IMAGE_SECRET is not configured\n    at a (x.js:1:1) {\n  digest: '3227098399'\n}\n";
    const message = await inspectRender("http://127.0.0.1:1/x", undefined, html(ERRORED), undefined, () => log);
    expect(message).toContain("(React digest 3227098399). The server logged: Error: OG_IMAGE_SECRET is not configured. Measuring");
    expect(await inspectRender("http://127.0.0.1:1/x", undefined, html(ERRORED), undefined, () => "")).toContain(
      "(React digest 3227098399). Measuring"
    );
  });

  it("names the call behind a not-found, forbidden or unauthorized page served with a 200", async () => {
    const page = (digest: string): string => ERRORED.split("3227098399").join(digest);
    const at = (digest: string) => inspectRender("http://127.0.0.1:1/x", undefined, html(page(digest)));
    expect(await at("NEXT_HTTP_ERROR_FALLBACK;404")).toContain("renders Next's 404 page: the app reaches notFound()");
    expect(await at("NEXT_HTTP_ERROR_FALLBACK;403")).toContain("403 page: the app reaches forbidden()");
    expect(await at("NEXT_HTTP_ERROR_FALLBACK;401")).toContain("401 page: the app reaches unauthorized()");
    expect(await at("NEXT_HTTP_ERROR_FALLBACK;418")).toContain("418 page: the app reaches an HTTP fallback");
    expect(await at("NEXT_HTTP_ERROR_FALLBACK;404")).not.toContain("render failed");
  });

  it("reads a redirect() behind a 200 as a redirect, not as a render that threw", async () => {
    // cal.com without a session: the digest its pages stream.
    const digest = "NEXT_REDIRECT;replace;/auth/login;307;";
    const answer = await inspectRender(
      "http://127.0.0.1:1/x",
      undefined,
      html(ERRORED.split("3227098399").join(digest))
    );
    expect(answer).toBeInstanceOf(RenderRedirect);
    expect((answer as RenderRedirect).location).toBe("/auth/login");
    expect((answer as RenderRedirect).message).toContain('redirects to "/auth/login" while it renders');
    expect((answer as RenderRedirect).message).toContain('"headers"');
    expect(redirectTarget("NEXT_REDIRECT;push;/a;b?x=1;307;")).toBe("/a;b?x=1");
    expect(redirectTarget("3227098399")).toBeNull();
  });

  it("passes the configured headers and stays quiet on a healthy page", async () => {
    let seen: RequestInit | undefined;
    const message = await inspectRender("http://127.0.0.1:1/x", { cookie: "a=b" }, async (_url, init) => {
      seen = init;
      return html(HEALTHY)();
    });
    expect(message).toBeNull();
    expect(seen?.headers).toEqual({ cookie: "a=b" });
    // A plain GET stays one: no method or body is added to the request.
    expect(seen).toEqual({ redirect: "manual", headers: { cookie: "a=b" } });
  });

  it("asks with the route's method and body, markers resolved, when it has them", async () => {
    let seen: RequestInit | undefined;
    await inspectRender(
      "http://127.0.0.1:1/api/items",
      { "content-type": "application/json" },
      async (_url, init) => {
        seen = init;
        return html(HEALTHY)();
      },
      { method: "POST", body: '{"name":"x-{n%5}"}' }
    );
    expect(seen).toEqual({
      redirect: "manual",
      method: "POST",
      body: '{"name":"x-0"}',
      headers: { "content-type": "application/json" },
    });
  });

  it("leaves JSON and unreachable servers to the load", async () => {
    const json = async () => new Response('{"digest":"1"}', { headers: { "content-type": "application/json" } });
    expect(await inspectRender("http://127.0.0.1:1/api", undefined, json)).toBeNull();
    expect(
      await inspectRender("http://127.0.0.1:1/x", undefined, async () => {
        throw new Error("ECONNREFUSED");
      })
    ).toBeNull();
  });
});
