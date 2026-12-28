import { describe, expect, it } from "vitest";
import { bisect, measurementsFor, type Judgement } from "./bisect.js";

/** A judge reading from a table, recording what it was asked in order. */
function table(verdicts: Record<string, Judgement>) {
  const asked: string[] = [];
  return {
    asked,
    judge: async (version: string) => {
      asked.push(version);
      return { judgement: verdicts[version] ?? "skip" };
    },
  };
}

const CANDIDATES = ["1.1", "1.2", "1.3", "1.4", "1.5", "1.6", "1.7"];

describe("bisect", () => {
  // vercel/next.js#100064 by hand: 16.4.2 good, 16.4.3 bad, nothing between.
  it("finds an adjacent regression with only the ends measured", async () => {
    const { judge, asked } = table({ "16.4.2": "good", "16.4.3": "bad" });
    const outcome = await bisect("16.4.2", ["16.4.3"], judge);
    expect(outcome).toMatchObject({ kind: "found", lastGood: "16.4.2", firstBad: "16.4.3" });
    expect(asked).toEqual(["16.4.2", "16.4.3"]);
  });

  it("halves the range until the first bad version", async () => {
    // Bad from 1.5 on.
    const verdicts: Record<string, Judgement> = { "1.0": "good" };
    for (const [i, version] of CANDIDATES.entries()) verdicts[version] = i >= 4 ? "bad" : "good";
    const { judge, asked } = table(verdicts);
    const outcome = await bisect("1.0", CANDIDATES, judge);

    expect(outcome).toMatchObject({ kind: "found", lastGood: "1.4", firstBad: "1.5" });
    // Ends, then the middle of 1.1–1.6 (1.3), then 1.4–1.6 (1.5), then 1.4.
    expect(asked).toEqual(["1.0", "1.7", "1.3", "1.5", "1.4"]);
    expect(asked.length).toBeLessThanOrEqual(measurementsFor(CANDIDATES.length));
  });

  it("finds a regression in the first candidate", async () => {
    const verdicts: Record<string, Judgement> = { "1.0": "good" };
    for (const version of CANDIDATES) verdicts[version] = "bad";
    const outcome = await bisect("1.0", CANDIDATES, table(verdicts).judge);
    expect(outcome).toMatchObject({ kind: "found", lastGood: "1.0", firstBad: "1.1" });
  });

  it("skips a version it cannot judge and asks its neighbour", async () => {
    const verdicts: Record<string, Judgement> = { "1.0": "good", "1.7": "bad", "1.3": "skip" };
    for (const [i, version] of CANDIDATES.entries()) {
      if (version !== "1.3" && version !== "1.7") verdicts[version] = i >= 4 ? "bad" : "good";
    }
    const { judge, asked } = table(verdicts);
    const outcome = await bisect("1.0", CANDIDATES, judge);
    expect(outcome).toMatchObject({ kind: "found", lastGood: "1.4", firstBad: "1.5" });
    expect(asked[2]).toBe("1.3");
    expect(outcome.steps.find((step) => step.version === "1.3")?.judgement).toBe("skip");
  });

  it("answers with the range when only skipped versions separate good from bad", async () => {
    const { judge } = table({ "1.0": "good", "1.1": "good", "1.2": "skip", "1.3": "skip", "1.4": "bad" });
    const outcome = await bisect("1.0", ["1.1", "1.2", "1.3", "1.4"], judge);
    expect(outcome).toMatchObject({
      kind: "ambiguous",
      lastGood: "1.1",
      firstBad: "1.4",
      skipped: ["1.2", "1.3"],
    });
  });

  it("does not count a skip outside the final range", async () => {
    // Asked 1.3 (bad), then 1.1 (skipped), then 1.2 (good): the answer is
    // exact, and 1.1 lies before it.
    const { judge, asked } = table({
      "1.0": "good",
      "1.1": "skip",
      "1.2": "good",
      "1.3": "bad",
      "1.4": "bad",
      "1.5": "bad",
      "1.6": "bad",
    });
    const outcome = await bisect("1.0", ["1.1", "1.2", "1.3", "1.4", "1.5", "1.6"], judge);
    expect(asked).toEqual(["1.0", "1.6", "1.3", "1.1", "1.2"]);
    expect(outcome).toMatchObject({ kind: "found", lastGood: "1.2", firstBad: "1.3" });
  });

  it("does not count a skip after the first bad version", async () => {
    // 1.3 skipped, then 1.2 bad and 1.1 good: the skip lies after the answer.
    const { judge, asked } = table({
      "1.0": "good",
      "1.1": "good",
      "1.2": "bad",
      "1.3": "skip",
      "1.4": "bad",
      "1.5": "bad",
      "1.6": "bad",
    });
    const outcome = await bisect("1.0", ["1.1", "1.2", "1.3", "1.4", "1.5", "1.6"], judge);
    expect(asked).toEqual(["1.0", "1.6", "1.3", "1.2", "1.1"]);
    expect(outcome).toMatchObject({ kind: "found", lastGood: "1.1", firstBad: "1.2" });
  });

  it("stops when the good end leaks or the bad end does not", async () => {
    const leakingGood = await bisect("1.0", CANDIDATES, table({ "1.0": "bad", "1.7": "bad" }).judge);
    expect(leakingGood).toMatchObject({ kind: "ends-disagree" });
    expect(leakingGood.steps).toHaveLength(2);

    const quietBad = await bisect("1.0", CANDIDATES, table({ "1.0": "good", "1.7": "good" }).judge);
    expect(quietBad).toMatchObject({ kind: "ends-disagree" });
  });

  it("stops when an end cannot be judged", async () => {
    const goodUnjudged = await bisect("1.0", CANDIDATES, table({ "1.7": "bad" }).judge);
    expect(goodUnjudged).toMatchObject({ kind: "end-unjudged", end: { version: "1.0" } });
    expect(goodUnjudged.steps).toHaveLength(1);

    const badUnjudged = await bisect("1.0", CANDIDATES, table({ "1.0": "good" }).judge);
    expect(badUnjudged).toMatchObject({ kind: "end-unjudged", end: { version: "1.7" } });
  });

  it("stops between measurements when asked to", async () => {
    let calls = 0;
    const outcome = await bisect(
      "1.0",
      CANDIDATES,
      async () => {
        calls += 1;
        return { judgement: calls === 1 ? "good" : "bad" };
      },
      () => calls >= 2
    );
    expect(outcome).toMatchObject({ kind: "interrupted" });
    expect(calls).toBe(2);

    let first = 0;
    const early = await bisect("1.0", CANDIDATES, async () => {
      first += 1;
      return { judgement: "good" };
    }, () => first >= 1);
    expect(early).toMatchObject({ kind: "interrupted" });
    expect(first).toBe(1);
  });

  it("keeps the judge's detail on each step", async () => {
    const outcome = await bisect("1.0", ["1.1"], async (version) => ({
      judgement: version === "1.0" ? "good" : "bad",
      detail: `verdict for ${version}`,
    }));
    expect(outcome.steps.map((step) => step.detail)).toEqual(["verdict for 1.0", "verdict for 1.1"]);
  });

  it("needs the bad end", async () => {
    await expect(bisect("1.0", [], table({}).judge)).rejects.toThrow("at least the bad end");
  });
});

describe("measurementsFor", () => {
  it("is the two ends plus log2 of the candidates", () => {
    expect(measurementsFor(0)).toBe(2);
    expect(measurementsFor(1)).toBe(2);
    expect(measurementsFor(2)).toBe(3);
    expect(measurementsFor(7)).toBe(5);
    expect(measurementsFor(62)).toBe(8);
  });
});

describe("a bisect stopped while a version is being measured", () => {
  const VERSIONS = ["1", "2", "3", "4"];
  /** Judges like the real one: the version being measured when the stop comes is a skip. */
  const stopAt = (cut: string, judgement: "skip" | "good" | "bad" = "skip") => {
    let stopped = false;
    return bisect(
      "0",
      VERSIONS,
      async (version) => {
        if (version === cut) {
          stopped = true;
          return { judgement, detail: "skipped: interrupted" };
        }
        return { judgement: version === "4" ? "bad" : "good" };
      },
      () => stopped
    );
  };

  it.each([
    ["the good end", "0", []],
    ["the bad end", "4", ["0"]],
    ["the middle", "2", ["0", "4"]],
  ])("says so at %s, without listing the version it cut short", async (_, cut, measured) => {
    const outcome = await stopAt(cut);
    expect(outcome.kind).toBe("interrupted");
    expect(outcome.steps.map((step) => step.version)).toEqual(measured);
  });

  it("keeps a measurement that finished as the stop came", async () => {
    const outcome = await stopAt("2", "good");
    expect(outcome.kind).toBe("interrupted");
    expect(outcome.steps.map((step) => step.version)).toEqual(["0", "4", "2"]);
  });
});
