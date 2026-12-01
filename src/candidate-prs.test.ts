import { describe, expect, it } from "vitest";
import { candidatePullRequests, pullRequestOf, pullRequestsFrom } from "./candidate-prs.js";

// Real subjects between v16.4.2 and v16.4.3 (git log, 2026-12-01).
const V16_4_3 = [
  "[lts-active] Avoid loading standalone React in server bootstrap (#100610)",
  "[lts-active] Keep OpenTelemetry request traces together (#100349, #100294, #100324, #100350, #100552, #100583) (#100542)",
  "[lts-active][cd] Move release un-draft to a follow-up job in bot-autonomous (#100572)",
  "[lts-active] test: Pin react-virtualized (#100545)",
  "[lts-active][cd] Gate release bot credentials behind GitHub environments (#100123)",
  '[lts-active] Revert "Turbopack: loader change invalidation (#95732)" (#100438)',
  "[lts-active] Don't load the app-page runtime in proxy.ts (#100423)",
  "[lts-active] Fix extensionless Google font URLs in both bundlers (#100277)",
  "v16.4.3",
];

describe("pullRequestOf", () => {
  it("takes the number a squashed subject ends in, not one it quotes", () => {
    expect(pullRequestOf(V16_4_3[5] ?? "")).toEqual({
      number: 100438,
      title: '[lts-active] Revert "Turbopack: loader change invalidation (#95732)"',
    });
    expect(pullRequestOf(V16_4_3[1] ?? "")?.number).toBe(100542);
  });

  it("reads a merge commit, and nothing from a version bump", () => {
    expect(pullRequestOf("Merge pull request #123 from someone/branch")).toEqual({
      number: 123,
      title: "Merge pull request #123 from someone/branch",
    });
    expect(pullRequestOf("v16.4.3")).toBeNull();
    expect(pullRequestOf("fix (#12) in the middle")).toBeNull();
    expect(pullRequestOf("no number (#)")).toBeNull();
    expect(pullRequestOf("not a number (#12a)")).toBeNull();
    expect(pullRequestOf("trailing space (#12)  ")).toEqual({ number: 12, title: "trailing space" });
    expect(pullRequestOf("(#7)")).toEqual({ number: 7, title: "" });
    expect(pullRequestOf("not a number (#a12)")).toBeNull();
    expect(pullRequestOf("(5)")).toBeNull();
    expect(pullRequestOf("Revert Merge pull request #1 from someone/branch")).toBeNull();
  });
});

describe("pullRequestsFrom", () => {
  it("lists each pull request once, linked, in commit order", () => {
    const prs = pullRequestsFrom([...V16_4_3, V16_4_3[0] ?? ""]);
    expect(prs.map((pr) => pr.number)).toEqual([100610, 100542, 100572, 100545, 100123, 100438, 100423, 100277]);
    expect(prs[0]?.url).toBe("https://github.com/vercel/next.js/pull/100610");
  });
});

describe("candidatePullRequests", () => {
  const compareBody = {
    total_commits: 9,
    commits: V16_4_3.map((subject) => ({ commit: { message: `${subject}\n\nbody text` } })),
  };

  it("asks GitHub's compare API for the two release tags", async () => {
    let seen: { url: string; headers: Record<string, string> } | undefined;
    const list = await candidatePullRequests(
      "16.4.2",
      "16.4.3",
      async (url, init) => {
        seen = { url, headers: init.headers as Record<string, string> };
        return new Response(JSON.stringify(compareBody));
      },
      ""
    );
    expect(seen).toEqual({
      url: "https://api.github.com/repos/vercel/next.js/compare/v16.4.2...v16.4.3",
      headers: { accept: "application/vnd.github+json" },
    });
    expect(list).toMatchObject({ ok: true, totalCommits: 9, listedCommits: 9 });
    if (!list.ok) throw new Error("expected a list");
    expect(list.prs).toHaveLength(8);
  });

  it("sends a token when one is set", async () => {
    let authorization: string | undefined;
    await candidatePullRequests(
      "1.0.0",
      "1.0.1",
      async (_url, init) => {
        authorization = (init.headers as Record<string, string>)["authorization"];
        return new Response(JSON.stringify({ commits: [] }));
      },
      "ghp_x"
    );
    expect(authorization).toBe("Bearer ghp_x");
  });

  it("reports why there is no list instead of failing", async () => {
    expect(await candidatePullRequests("1.0.0", "1.0.1", async () => new Response("", { status: 403 }), "")).toEqual({
      ok: false,
      reason: "GitHub refused the request (403), likely its rate limit — set GITHUB_TOKEN to lift it",
    });
    expect(await candidatePullRequests("1.0.0", "1.0.1", async () => new Response("", { status: 404 }), "")).toEqual({
      ok: false,
      reason: "GitHub answered 404 for v1.0.0...v1.0.1",
    });
    expect(
      await candidatePullRequests(
        "1.0.0",
        "1.0.1",
        async () => {
          throw new Error("getaddrinfo ENOTFOUND api.github.com");
        },
        ""
      )
    ).toEqual({ ok: false, reason: "could not reach GitHub: getaddrinfo ENOTFOUND api.github.com" });
  });

  it("counts commits when GitHub gives no total", async () => {
    const list = await candidatePullRequests(
      "1.0.0",
      "1.0.1",
      async () => new Response(JSON.stringify({ commits: [{ commit: { message: "a (#1)" } }, {}] })),
      ""
    );
    expect(list).toMatchObject({ ok: true, totalCommits: 2, listedCommits: 2 });
  });
});
