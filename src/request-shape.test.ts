import { describe, expect, it } from "vitest";
import {
  bodyIsPerRequest,
  expandBody,
  fetchInitFor,
  headersFor,
  probeBody,
  type RequestShape,
} from "./request-shape.js";

const post = (body?: string): RequestShape => ({ method: "POST", ...(body !== undefined && { body }) });

describe("expandBody", () => {
  it("turns {n} into the request number and {n%N} into a bounded cycle of it", () => {
    expect(expandBody('{"id":{n},"slot":{n%3}}', 7)).toBe('{"id":7,"slot":1}');
    expect([0, 1, 2, 3, 4].map((n) => expandBody("k{n%3}", n))).toEqual(["k0", "k1", "k2", "k0", "k1"]);
  });

  it("expands every occurrence, each {n%N} against its own bound", () => {
    expect(expandBody("{n}-{n}-{n%2}-{n%5}", 9)).toBe("9-9-1-4");
  });

  it("leaves a body without markers alone", () => {
    expect(expandBody('{"a":1}', 5)).toBe('{"a":1}');
  });
});

describe("bodyIsPerRequest", () => {
  it("is true only for a body that carries a marker", () => {
    expect(bodyIsPerRequest("x-{n}")).toBe(true);
    expect(bodyIsPerRequest("x-{n%4}")).toBe(true);
    expect(bodyIsPerRequest('{"a":1}')).toBe(false);
    expect(bodyIsPerRequest(undefined)).toBe(false);
  });
});

describe("probeBody", () => {
  it("fills markers with 0, the value the load sequence visits anyway", () => {
    expect(probeBody("a-{n}-{n%9}")).toBe("a-0-0");
  });
});

describe("headersFor", () => {
  it("returns the configured headers untouched when there is no body", () => {
    const headers = { cookie: "s=1" };
    expect(headersFor(undefined, headers)).toBe(headers);
    expect(headersFor(post(), headers)).toBe(headers);
    expect(headersFor(undefined, undefined)).toBeUndefined();
  });

  it("defaults to application/json for a JSON body, even when the marker is a bare number", () => {
    expect(headersFor(post('{"name":"x"}'), undefined)).toEqual({ "content-type": "application/json" });
    expect(headersFor(post('{"id":{n}}'), undefined)).toEqual({ "content-type": "application/json" });
  });

  it("defaults to text/plain for a body that is not JSON", () => {
    expect(headersFor(post("name=x&id={n}"), undefined)).toEqual({ "content-type": "text/plain" });
  });

  it("keeps the other configured headers next to the default", () => {
    expect(headersFor(post("{}"), { cookie: "s=1" })).toEqual({
      cookie: "s=1",
      "content-type": "application/json",
    });
  });

  it("lets a configured Content-Type win, whatever its capitalisation", () => {
    const headers = { "Content-Type": "application/x-www-form-urlencoded" };
    expect(headersFor(post("a=1"), headers)).toBe(headers);
  });
});

describe("fetchInitFor", () => {
  it("is empty for a plain GET without headers, so a probe is exactly what it was", () => {
    expect(fetchInitFor(undefined, undefined)).toEqual({});
  });

  it("carries the method, a probe body and the content type", () => {
    expect(fetchInitFor({ method: "PUT", body: '{"n":{n}}' }, { cookie: "s=1" })).toEqual({
      method: "PUT",
      body: '{"n":0}',
      headers: { cookie: "s=1", "content-type": "application/json" },
    });
  });

  it("sends a method without a body as just the method", () => {
    expect(fetchInitFor({ method: "DELETE" }, undefined)).toEqual({ method: "DELETE" });
  });
});
