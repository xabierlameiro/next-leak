import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { corpusFigures, evaluateCase, formatCorpusReport, loadCorpus } from "./corpus.js";

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "__fixtures__");
const HOLDOUT_DIR = path.join(FIXTURES, "holdout");
const CORPUS_DIR = path.join(FIXTURES, "corpus");

// The corpus pins a verdict per case, so every threshold in the classifier has
// been adjusted with those cases in view. These are measured the same way and
// kept out of that loop: nothing here is pinned and no verdict fails the suite,
// so a classifier change cannot be fitted to them. `pnpm holdout` prints how
// today's code judges them.
describe("validation set", async () => {
  const cases = await loadCorpus(HOLDOUT_DIR);
  const results = cases.map(evaluateCase);

  if (process.env["HOLDOUT_REPORT"] === "1") {
    console.log(`\n${formatCorpusReport(results, corpusFigures(results))}\n`);
  }

  it("has cases", () => {
    expect(cases.length).toBeGreaterThan(0);
  });

  it("pins no verdicts", () => {
    expect(readdirSync(HOLDOUT_DIR).filter((file) => file.startsWith("_"))).toEqual([]);
  });

  it("shares no case with the calibration corpus", () => {
    const shared = cases.filter((kase) => existsSync(path.join(CORPUS_DIR, `${kase.id}.json`)));
    expect(shared.map((kase) => kase.id)).toEqual([]);
  });

  it("measures every arm more than once", () => {
    const runs = new Map<string, number>();
    for (const kase of cases) runs.set(kase.arm, (runs.get(kase.arm) ?? 0) + 1);
    expect([...runs].filter(([, count]) => count < 2).map(([arm]) => arm)).toEqual([]);
  });
});
