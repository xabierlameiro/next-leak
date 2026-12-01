import { describe, expect, it } from "vitest";
import { noiseSentence, robustSpread } from "./harness-noise.js";

const KB = 1024;

describe("robustSpread", () => {
  it("is 1.4826 times the median absolute deviation", () => {
    // Median 3; deviations 2, 1, 0, 1, 2 → median 1.
    expect(robustSpread([1, 2, 3, 4, 5])).toBeCloseTo(1.4826, 6);
    // Even count: median 2.5; deviations 1.5, 0.5, 0.5, 1.5 → median 1.
    expect(robustSpread([1, 2, 3, 4])).toBeCloseTo(1.4826, 6);
  });

  it("takes the middle value of an odd count, not an average of two", () => {
    // Median 3; deviations 2, 1, 0, 7, 17 → median 2.
    expect(robustSpread([1, 2, 3, 10, 20])).toBeCloseTo(2 * 1.4826, 6);
  });

  it("averages the two middle values of an even count", () => {
    // Median 3; deviations 2, 1, 1, 7 → median 1.5.
    expect(robustSpread([1, 2, 4, 10])).toBeCloseTo(1.5 * 1.4826, 6);
  });

  it("is not moved by one wild value", () => {
    expect(robustSpread([10, 10, 10, 10, 1000])).toBe(0);
  });

  it("is zero for no values", () => {
    expect(robustSpread([])).toBe(0);
  });
});

describe("noiseSentence", () => {
  it("states the noise against the gate when there is room", () => {
    expect(noiseSentence(20 * KB, 256 * KB)).toBe("Harness noise 20 KB/cycle against a 256 KB gate.");
  });

  it("warns once three times the noise reaches the gate", () => {
    const warned = (noise: number) => noiseSentence(noise, 300 * KB).includes("too close");
    expect(warned(100 * KB)).toBe(true);
    expect(warned(100 * KB - 1)).toBe(false);
    expect(noiseSentence(100 * KB, 256 * KB)).toBe(
      "Harness noise 100 KB/cycle against a 256 KB gate: too close for verdicts near the gate to be trusted here — raise --requests so growth outgrows the noise"
    );
  });
});
