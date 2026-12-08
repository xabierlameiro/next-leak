import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * docs/accuracy.md prints how the calibration corpus is judged. A table like that
 * goes stale the first time a case is added, so it is checked against the
 * corpus itself.
 */
const SRC = path.dirname(fileURLToPath(import.meta.url));
const CORPUS = path.join(SRC, "__fixtures__", "corpus");
const ACCURACY = readFileSync(path.join(SRC, "..", "docs", "accuracy.md"), "utf8");

const ROWS: ReadonlyArray<[truth: string, label: string]> = [
  ["leak", "Leaks"],
  ["bounded", "Fills a store that has a ceiling"],
  ["healthy", "Neither"],
];
const COLUMNS = ["leak", "saturating", "pressure", "stable"];

describe("the corpus table in docs/accuracy.md", () => {
  const verdicts = JSON.parse(readFileSync(path.join(CORPUS, "_verdicts.json"), "utf8")) as Record<string, string>;
  const cases = readdirSync(CORPUS)
    .filter((file) => file.endsWith(".json") && !file.startsWith("_"))
    .map((file) => {
      const { truth } = JSON.parse(readFileSync(path.join(CORPUS, file), "utf8")) as { truth: string };
      return { truth, verdict: verdicts[file.replace(/\.json$/, "")] };
    });

  it.each(ROWS)("counts the %s cases as the corpus does", (truth, label) => {
    const mine = cases.filter((entry) => entry.truth === truth);
    const counts = COLUMNS.map((verdict) => mine.filter((entry) => entry.verdict === verdict).length);
    expect(counts.reduce((sum, count) => sum + count, 0)).toBe(mine.length);
    expect(ACCURACY).toContain(`| ${label} | ${mine.length} | ${counts.join(" | ")} |`);
  });

  it("states the size of the corpus", () => {
    expect(ACCURACY).toContain(`${cases.length} recorded measurements`);
  });
});
