// Negative: a mark at module top level runs once per process.
performance.mark("boot");
export const booted = true;
