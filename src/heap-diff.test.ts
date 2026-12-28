import { mkdtemp, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertReadableSnapshot,
  parsedSectionBytes,
  SnapshotError,
  diffAgainstBaseline,
  diffSnapshotFiles,
  locationReader,
  retainerChain,
  summarizeBaseline,
  type HeapLike,
  type HeapNodeLike,
} from "./heap-diff.js";

const KB = 1024;

function makeNode(partial: Partial<HeapNodeLike> & { id: number }): HeapNodeLike {
  return {
    type: "object",
    name: "Object",
    self_size: 0,
    retainedSize: 0,
    referrers: [],
    ...partial,
  };
}

function link(from: HeapNodeLike, to: HeapNodeLike, name: string | number, type = "property"): void {
  to.referrers.push({ type, name_or_index: name, fromNode: from });
}

function makeHeap(nodes: HeapNodeLike[]): HeapLike {
  return { nodes: { forEach: (callback) => nodes.forEach(callback) } };
}

const OPTIONS = {
  minTypeDeltaBytes: 1 * KB,
  grownThresholdBytes: 100 * KB,
  newThresholdBytes: 1 * KB,
  bigRetainedFloorBytes: 50 * KB,
};

/**
 * Models the phase-0 leaky scenario: a module-context-owned Array whose
 * retained size grows across snapshots while new concatenated strings appear.
 */
function leakyScenario() {
  const baselineArray = makeNode({ id: 10, name: "Array", self_size: 64, retainedSize: 200 * KB });
  const baselineContext = makeNode({
    id: 1,
    name: "system / Context",
    self_size: 100,
    retainedSize: 300 * KB,
  });
  const baseline = makeHeap([baselineContext, baselineArray]);

  const afterContext = makeNode({
    id: 1,
    name: "system / Context",
    self_size: 100,
    retainedSize: 2000 * KB,
  });
  const afterClosure = makeNode({ id: 2, type: "closure", name: "e", self_size: 50 });
  const afterArray = makeNode({ id: 10, name: "Array", self_size: 64, retainedSize: 1850 * KB });
  link(afterContext, afterArray, "d");
  link(afterClosure, afterContext, "context");
  const strings = [3, 5, 7].map((id, index) =>
    makeNode({
      id: 100 + id,
      type: "concatenated string",
      name: `ua-${index}-zzz`,
      self_size: 2 * KB,
      retainedSize: (3 - index) * 2 * KB,
    })
  );
  for (const [index, stringNode] of strings.entries()) {
    link(afterArray, stringNode, 767 + index, "element");
  }
  const after = makeHeap([afterContext, afterClosure, afterArray, ...strings]);
  return { baseline, after };
}

describe("diffAgainstBaseline", () => {
  it("reports the grown container with its ownership chain (phase-0 shape)", () => {
    const { baseline, after } = leakyScenario();
    const diff = diffAgainstBaseline(summarizeBaseline(baseline, OPTIONS), after, OPTIONS);

    const array = diff.grownNodes.find((finding) => finding.name === "Array");
    expect(array).toBeDefined();
    expect(array?.retainedBytes).toBe(1650 * KB);
    expect(array?.retainerChain).toBe("system / Context#object[.d] <- e#closure[.context]");
    // The context grew too, and more, so it sorts first.
    expect(diff.grownNodes[0]?.name).toBe("system / Context");
  });

  it("reports new nodes above the threshold, sorted by retained size", () => {
    const { baseline, after } = leakyScenario();
    const diff = diffAgainstBaseline(summarizeBaseline(baseline, OPTIONS), after, OPTIONS);

    // The new closure has retained size 0, so the threshold filters it out.
    expect(diff.newNodes.map((finding) => finding.nodeType)).toEqual([
      "concatenated string",
      "concatenated string",
      "concatenated string",
    ]);
    const retained = diff.newNodes.map((finding) => finding.retainedBytes);
    expect(retained).toEqual([...retained].sort((a, b) => b - a));
  });

  it("computes per-type self-size deltas and drops small ones", () => {
    const { baseline, after } = leakyScenario();
    const diff = diffAgainstBaseline(summarizeBaseline(baseline, OPTIONS), after, OPTIONS);

    const concat = diff.typeDeltas.find((delta) => delta.type === "concatenated string");
    expect(concat?.deltaBytes).toBe(6 * KB);
    expect(diff.typeDeltas.find((delta) => delta.type === "object")).toBeUndefined();
  });

  it("does not track growth of nodes below the baseline retained floor (memory guard)", () => {
    const small = makeNode({ id: 20, name: "SmallCache", retainedSize: 10 * KB });
    const baseline = makeHeap([small]);
    const grownLater = makeNode({ id: 20, name: "SmallCache", retainedSize: 5000 * KB });
    const after = makeHeap([grownLater]);

    const diff = diffAgainstBaseline(summarizeBaseline(baseline, OPTIONS), after, OPTIONS);
    // Documented trade-off: it was too small to track in the baseline summary.
    expect(diff.grownNodes).toEqual([]);
    expect(diff.newNodes).toEqual([]);
  });
});

// A grown container's delta includes what it dominates. Shaped after the
// vercel/next.js#99335 run, where Next's server context, the fsChecker object
// and its LRU table were one store reported three times.
describe("containment between findings", () => {
  function nestedScenario() {
    const { baseline, after } = leakyScenario();
    const nodes: HeapNodeLike[] = [];
    after.nodes.forEach((node) => nodes.push(node));
    const byId = (id: number): HeapNodeLike => {
      const node = nodes.find((candidate) => candidate.id === id);
      if (node === undefined) throw new Error(`fixture lacks node ${id}`);
      return node;
    };
    const root = makeNode({ id: 0, type: "synthetic", name: "" });
    root.dominatorNode = root;
    const context = byId(1);
    const closure = byId(2);
    const array = byId(10);
    closure.dominatorNode = root;
    context.dominatorNode = closure;
    array.dominatorNode = context;
    for (const id of [103, 105, 107]) {
      byId(id).dominatorNode = array;
    }
    return { baseline, after, byId };
  }

  const contextLink = (after: ReturnType<typeof nestedScenario>["after"]) =>
    diffAgainstBaseline(
      summarizeBaseline(nestedScenario().baseline, OPTIONS),
      after,
      OPTIONS
    ).grownNodes.find((finding) => finding.nodeId === 1);

  it("never links a finding to itself through a malformed dominator cycle", () => {
    const { after, byId } = nestedScenario();
    byId(2).dominatorNode = byId(1);
    const context = contextLink(after);

    expect(context).toBeDefined();
    expect(context?.containedIn).toBeUndefined();
  });

  it("gives up on a dominator cycle that never reaches a finding", () => {
    const { after, byId } = nestedScenario();
    const hop = makeNode({ id: 50, name: "Map" });
    hop.dominatorNode = byId(2);
    byId(2).dominatorNode = hop;
    const context = contextLink(after);

    expect(context).toBeDefined();
    expect(context?.containedIn).toBeUndefined();
  });

  it("stops where a dominator chain ends without a root", () => {
    const { after, byId } = nestedScenario();
    byId(2).dominatorNode = null;
    const context = contextLink(after);

    expect(context).toBeDefined();
    expect(context?.containedIn).toBeUndefined();
  });

  it("links each finding to the nearest finding that dominates it", () => {
    const { baseline, after } = nestedScenario();
    const diff = diffAgainstBaseline(summarizeBaseline(baseline, OPTIONS), after, OPTIONS);
    const containerOf = (name: string) =>
      [...diff.grownNodes, ...diff.newNodes].find((finding) => finding.name === name)?.containedIn;

    expect(containerOf("system / Context")).toBeUndefined();
    expect(containerOf("Array")).toBe(1);
    expect(diff.newNodes.map((finding) => finding.containedIn)).toEqual([10, 10, 10]);
  });

  it("walks past dominators that are not findings themselves", () => {
    const { baseline, after } = nestedScenario();
    after.nodes.forEach((node) => {
      if (node.id === 10) {
        // The closure is not a finding; the context above it is.
        const hop = makeNode({ id: 9, name: "Map", dominatorNode: null });
        node.dominatorNode = hop;
        after.nodes.forEach((candidate) => {
          if (candidate.id === 1) hop.dominatorNode = candidate;
        });
      }
    });
    const diff = diffAgainstBaseline(summarizeBaseline(baseline, OPTIONS), after, OPTIONS);

    expect(diff.grownNodes.find((finding) => finding.name === "Array")?.containedIn).toBe(1);
  });

  it("records every finding's node id, so the links can be resolved", () => {
    const { baseline, after } = nestedScenario();
    const diff = diffAgainstBaseline(summarizeBaseline(baseline, OPTIONS), after, OPTIONS);

    expect(diff.grownNodes.map((finding) => finding.nodeId)).toEqual([1, 10]);
    expect(diff.newNodes.map((finding) => finding.nodeId)).toEqual([103, 105, 107]);
  });

  it("leaves findings unlinked when the heap carries no dominators", () => {
    const { baseline, after } = leakyScenario();
    const diff = diffAgainstBaseline(summarizeBaseline(baseline, OPTIONS), after, OPTIONS);

    for (const finding of [...diff.grownNodes, ...diff.newNodes]) {
      expect(finding.containedIn).toBeUndefined();
    }
  });

  it("stops at a self-dominated root without linking to it", () => {
    const { baseline, after } = nestedScenario();
    const diff = diffAgainstBaseline(summarizeBaseline(baseline, OPTIONS), after, OPTIONS);

    expect(diff.grownNodes[0]?.containedIn).toBeUndefined();
  });
});

// V8's roots aggregate everything below them, so the root's growth is simply
// the heap's growth. Reporting it as a finding put `grown [synthetic] 1755 MB`
// above the one named object on the vercel/next.js#94919 measurement.
describe("synthetic aggregates", () => {
  it("never reports a synthetic node as a finding", () => {
    const root = makeNode({ id: 1, type: "synthetic", name: "", retainedSize: 100 * KB });
    const grownRoot = makeNode({
      id: 1,
      type: "synthetic",
      name: "",
      self_size: 500 * KB,
      retainedSize: 9000 * KB,
    });
    const gcRoots = makeNode({
      id: 2,
      type: "synthetic",
      name: "(GC roots)",
      retainedSize: 8000 * KB,
    });
    const named = makeNode({ id: 3, name: "Array", self_size: 64, retainedSize: 100 * KB });
    const grownNamed = makeNode({ id: 3, name: "Array", self_size: 64, retainedSize: 900 * KB });

    const baseline = summarizeBaseline(makeHeap([root, named]), OPTIONS);
    const diff = diffAgainstBaseline(baseline, makeHeap([grownRoot, gcRoots, grownNamed]), OPTIONS);

    const reported = [...diff.grownNodes, ...diff.newNodes];
    expect(reported.every((finding) => finding.nodeType !== "synthetic")).toBe(true);
    // The named object next to it is still reported.
    expect(diff.grownNodes.map((finding) => finding.name)).toContain("Array");
  });

  it("still counts synthetic bytes in the per-type deltas", () => {
    const before = makeNode({ id: 1, type: "synthetic", name: "", self_size: 10 * KB });
    const after = makeNode({ id: 1, type: "synthetic", name: "", self_size: 90 * KB });

    const diff = diffAgainstBaseline(
      summarizeBaseline(makeHeap([before]), OPTIONS),
      makeHeap([after]),
      OPTIONS
    );

    const synthetic = diff.typeDeltas.find((delta) => delta.type === "synthetic");
    expect(synthetic?.deltaBytes).toBe(80 * KB);
  });
});

describe("module id harvesting", () => {
  it("collects ids from cache element edges of module instances on the chain", () => {
    const leaked = makeNode({ id: 1, name: "Leak", self_size: 4 * KB, retainedSize: 200 * KB });
    const namespace = makeNode({ id: 2, name: "Module", retainedSize: 300 * KB });
    const instance = makeNode({ id: 3, name: "Object" });
    instance.references = [{ name_or_index: "namespaceObject" }, { name_or_index: "exports" }];
    const cache = makeNode({ id: 4, name: "Object" });
    const backing = makeNode({ id: 5, type: "array", name: "(object elements)" });
    link(namespace, leaked, "leaked");
    link(instance, namespace, "namespaceObject");
    link(cache, instance, 35194, "element");
    link(backing, instance, 926, "internal");

    const diff = diffAgainstBaseline(
      summarizeBaseline(makeHeap([]), OPTIONS),
      makeHeap([leaked, namespace, instance, cache, backing]),
      OPTIONS
    );
    const found = diff.newNodes.find((entry) => entry.name === "Leak");
    // Only the element edge carries a real module id; the hash-slot internal
    // edge (926) must be ignored.
    expect(found?.moduleIds).toEqual([35194]);
  });
});

describe("retainerChain", () => {
  it("prefers strong edges from non-synthetic nodes", () => {
    const target = makeNode({ id: 1, name: "Leak" });
    const weakOwner = makeNode({ id: 2, name: "WeakMap" });
    const syntheticRoot = makeNode({ id: 3, type: "synthetic", name: "(GC roots)" });
    const realOwner = makeNode({ id: 4, name: "Registry" });
    link(weakOwner, target, "table", "weak");
    link(syntheticRoot, target, "root");
    link(realOwner, target, "entries");

    expect(retainerChain(target, 3)).toBe("Registry#object[.entries]");
  });

  it("stops on cycles instead of looping", () => {
    const a = makeNode({ id: 1, name: "A" });
    const b = makeNode({ id: 2, name: "B" });
    link(b, a, "up");
    link(a, b, "down");

    // The walk stops before revisiting A: no infinite loop, no repeated hop.
    expect(retainerChain(a, 10)).toBe("B#object[.up]");
  });
});

// Every suite above passes OPTIONS explicitly, so the shipped defaults — the
// only thresholds a real user ever runs with — were never exercised: mutating
// `20 * 1024` to `20 / 1024` survived. These pin each default at its exact
// boundary, one byte on either side.
describe("default thresholds", () => {
  it("keeps a new node at exactly the 2 KiB floor and drops the byte below it", () => {
    const atFloor = makeNode({ id: 1, name: "AtFloor", retainedSize: 2 * KB });
    const belowFloor = makeNode({ id: 2, name: "BelowFloor", retainedSize: 2 * KB - 1 });
    const diff = diffAgainstBaseline(summarizeBaseline(makeHeap([])), makeHeap([atFloor, belowFloor]));

    expect(diff.newNodes.map((finding) => finding.name)).toEqual(["AtFloor"]);
  });

  it("tracks a baseline node at exactly the 50 KiB retained floor, not the byte below", () => {
    const tracked = makeNode({ id: 1, name: "Tracked", retainedSize: 50 * KB });
    const untracked = makeNode({ id: 2, name: "Untracked", retainedSize: 50 * KB - 1 });
    const baseline = summarizeBaseline(makeHeap([tracked, untracked]));

    // Both grow hugely, but only the one summarized in the baseline can be compared.
    const diff = diffAgainstBaseline(baseline, makeHeap([
      makeNode({ id: 1, name: "Tracked", retainedSize: 50 * KB + 100 * KB }),
      makeNode({ id: 2, name: "Untracked", retainedSize: 5000 * KB }),
    ]));

    expect(diff.grownNodes.map((finding) => finding.name)).toEqual(["Tracked"]);
  });

  it("reports growth of exactly 100 KiB and ignores one byte less", () => {
    const baseline = summarizeBaseline(makeHeap([
      makeNode({ id: 1, name: "GrewEnough", retainedSize: 60 * KB }),
      makeNode({ id: 2, name: "GrewTooLittle", retainedSize: 60 * KB }),
    ]));
    const diff = diffAgainstBaseline(baseline, makeHeap([
      makeNode({ id: 1, name: "GrewEnough", retainedSize: 60 * KB + 100 * KB }),
      makeNode({ id: 2, name: "GrewTooLittle", retainedSize: 60 * KB + 100 * KB - 1 }),
    ]));

    expect(diff.grownNodes.map((finding) => finding.name)).toEqual(["GrewEnough"]);
  });

  it("keeps a type delta of exactly 20 KiB and drops the byte below it", () => {
    const baseline = summarizeBaseline(makeHeap([
      makeNode({ id: 1, type: "alpha", self_size: 0 }),
      makeNode({ id: 2, type: "beta", self_size: 0 }),
    ]));
    const diff = diffAgainstBaseline(baseline, makeHeap([
      makeNode({ id: 1, type: "alpha", self_size: 20 * KB }),
      makeNode({ id: 2, type: "beta", self_size: 20 * KB - 1 }),
    ]));

    expect(diff.typeDeltas.map((delta) => delta.type)).toEqual(["alpha"]);
  });
});

// A leak detector that calls shrinking memory a leak is worse than useless.
// Mutating `after - before` to `after + before` survived every existing test,
// because none of them ever measured something that got smaller.
describe("shrinking memory is not growth", () => {
  it("does not report a tracked node whose retained size fell", () => {
    const baseline = summarizeBaseline(makeHeap([
      makeNode({ id: 1, name: "Cache", retainedSize: 500 * KB }),
    ]));
    const diff = diffAgainstBaseline(baseline, makeHeap([
      makeNode({ id: 1, name: "Cache", retainedSize: 200 * KB }),
    ]));

    // A cache that drained is the opposite of a leak.
    expect(diff.grownNodes).toEqual([]);
  });

  it("reports a shrinking type as a negative delta", () => {
    const baseline = summarizeBaseline(makeHeap([
      makeNode({ id: 1, type: "gamma", self_size: 100 * KB }),
    ]));
    const diff = diffAgainstBaseline(baseline, makeHeap([
      makeNode({ id: 1, type: "gamma", self_size: 10 * KB }),
    ]));

    expect(diff.typeDeltas).toEqual([{ type: "gamma", deltaBytes: -90 * KB }]);
  });

  it("sums self sizes per type across nodes instead of cancelling them out", () => {
    const nodesOf = (size: number): HeapNodeLike[] => [
      makeNode({ id: 1, type: "delta", self_size: size }),
      makeNode({ id: 2, type: "delta", self_size: size }),
    ];
    const diff = diffAgainstBaseline(
      summarizeBaseline(makeHeap(nodesOf(50 * KB))),
      makeHeap(nodesOf(50 * KB))
    );

    // Same two nodes, same sizes: the type did not move at all.
    expect(diff.typeDeltas).toEqual([]);
  });
});

// The report leads with "the thing that grew most". If the ranking inverts,
// the tool accuses the wrong object — and the existing assertions compared
// the result against a re-sort of itself, which is true for any order.
describe("finding order", () => {
  it("ranks type deltas from most grown to most shrunk", () => {
    const baseline = summarizeBaseline(makeHeap([
      makeNode({ id: 1, type: "shrank", self_size: 120 * KB }),
      makeNode({ id: 2, type: "grew", self_size: 0 }),
    ]));
    const diff = diffAgainstBaseline(baseline, makeHeap([
      makeNode({ id: 1, type: "shrank", self_size: 20 * KB }),
      makeNode({ id: 2, type: "grew", self_size: 300 * KB }),
    ]));

    // Insertion order is shrank-then-grew, so only real sorting flips it.
    expect(diff.typeDeltas).toEqual([
      { type: "grew", deltaBytes: 300 * KB },
      { type: "shrank", deltaBytes: -100 * KB },
    ]);
  });

  it("ranks grown nodes by how much they grew, not by heap order", () => {
    const baseline = summarizeBaseline(makeHeap([
      makeNode({ id: 1, name: "Small", retainedSize: 100 * KB }),
      makeNode({ id: 2, name: "Big", retainedSize: 100 * KB }),
    ]));
    const diff = diffAgainstBaseline(baseline, makeHeap([
      makeNode({ id: 1, name: "Small", retainedSize: 250 * KB }),
      makeNode({ id: 2, name: "Big", retainedSize: 1000 * KB }),
    ]));

    expect(diff.grownNodes.map((finding) => finding.name)).toEqual(["Big", "Small"]);
  });

  it("ranks new nodes by retained size, not by heap order", () => {
    const diff = diffAgainstBaseline(summarizeBaseline(makeHeap([])), makeHeap([
      makeNode({ id: 1, name: "Small", retainedSize: 5 * KB }),
      makeNode({ id: 2, name: "Big", retainedSize: 500 * KB }),
    ]));

    expect(diff.newNodes.map((finding) => finding.name)).toEqual(["Big", "Small"]);
  });

  it("keeps only the top maxFindings of each list", () => {
    // Every size must clear the growth threshold, or the list is short enough
    // that dropping the slice changes nothing and the cap goes untested.
    const sizes = [150, 900, 200, 300, 700];
    const baseline = summarizeBaseline(
      makeHeap(sizes.map((_, index) => makeNode({ id: index + 1, retainedSize: 60 * KB })))
    );
    const grownHeap = makeHeap(
      sizes.map((size, index) => makeNode({ id: index + 1, retainedSize: 60 * KB + size * KB }))
    );
    const freshHeap = makeHeap(
      sizes.map((size, index) => makeNode({ id: index + 10, retainedSize: size * KB }))
    );

    expect(
      diffAgainstBaseline(baseline, freshHeap, { ...OPTIONS, maxFindings: 2 }).newNodes.map(
        (finding) => finding.retainedBytes
      )
    ).toEqual([900 * KB, 700 * KB]);
    expect(
      diffAgainstBaseline(baseline, grownHeap, { ...OPTIONS, maxFindings: 2 }).grownNodes.map(
        (finding) => finding.retainedBytes
      )
    ).toEqual([900 * KB, 700 * KB]);
  });

  it("labels findings as new or grown and joins their chain with arrows", () => {
    const owner = makeNode({ id: 9, name: "Registry" });
    const holder = makeNode({ id: 8, name: "Map" });
    const baseline = summarizeBaseline(
      makeHeap([makeNode({ id: 1, name: "Old", retainedSize: 200 * KB })])
    );
    const old = makeNode({ id: 1, name: "Old", retainedSize: 900 * KB });
    const born = makeNode({ id: 2, name: "New", retainedSize: 200 * KB });
    link(holder, old, "kept");
    link(holder, born, "kept");
    link(owner, holder, "store");
    const diff = diffAgainstBaseline(baseline, makeHeap([old, born]), OPTIONS);

    // Two hops, so the separator itself is under test.
    const chain = "Map#object[.kept] <- Registry#object[.store]";
    expect(diff.grownNodes[0]).toMatchObject({ kind: "grown", retainerChain: chain });
    expect(diff.newNodes[0]).toMatchObject({ kind: "new", retainerChain: chain });
  });
});

// vercel/next.js#99077: the growth was hundreds of objects of a fraction of a
// megabyte each, and the ten largest nodes were the ISR cache's.
describe("new nodes of one kind", () => {
  function scenario() {
    const root = makeNode({ id: 1, type: "synthetic", name: "(GC roots)" });
    const cache = makeNode({ id: 2, name: "Cache", retainedSize: 60 * KB });
    const list = makeNode({ id: 3, type: "array", name: "", retainedSize: 60 * KB });
    link(cache, list, "table");
    const entries = [30, 50, 40].map((size, index) => {
      const entry = makeNode({ id: 10 + index, name: "Entry", retainedSize: size * KB });
      entry.dominatorNode = root;
      link(list, entry, index, "element");
      return entry;
    });
    const single = makeNode({ id: 20, name: "Single", retainedSize: 100 * KB });
    single.dominatorNode = root;
    const baseline = summarizeBaseline(makeHeap([root, cache, list]), OPTIONS);
    return { root, cache, list, entries, single, baseline };
  }

  it("reports them once, with their count and their sum", () => {
    const { root, cache, list, entries, single, baseline } = scenario();
    const diff = diffAgainstBaseline(baseline, makeHeap([root, cache, list, ...entries, single]), OPTIONS);

    expect(diff.newNodes.map((finding) => finding.name)).toEqual(["Entry", "Single"]);
    expect(diff.newNodes[0]).toMatchObject({
      retainedBytes: 120 * KB,
      alike: { count: 3, largestBytes: 50 * KB },
      nodeId: 11,
    });
    expect(diff.newNodes[1]?.alike).toBeUndefined();
  });

  it("keeps apart the ones held a different way", () => {
    const { root, cache, list, entries, baseline } = scenario();
    const other = makeNode({ id: 30, name: "Entry", retainedSize: 20 * KB });
    other.dominatorNode = cache;
    link(cache, other, "last");
    const diff = diffAgainstBaseline(baseline, makeHeap([root, cache, list, ...entries, other]), OPTIONS);

    expect(diff.newNodes.map((finding) => finding.retainedBytes)).toEqual([120 * KB, 20 * KB]);
  });

  /** Stores whose entries look the same, each entry reachable only through its store. */
  function storesOf(sizes: number[][]) {
    const root = makeNode({ id: 1, type: "synthetic", name: "(GC roots)" });
    const stores = sizes.map((_, index) => makeNode({ id: 2 + index, name: "Store", retainedSize: 60 * KB }));
    const entries = stores.flatMap((store, at) =>
      (sizes[at] ?? []).map((size, index) => {
        const entry = makeNode({ id: 100 * (at + 1) + index, name: "Entry", retainedSize: size * KB });
        entry.dominatorNode = store;
        link(store, entry, index, "element");
        return entry;
      })
    );
    const baseline = summarizeBaseline(makeHeap([root, ...stores]), OPTIONS);
    return diffAgainstBaseline(baseline, makeHeap([root, ...stores, ...entries]), OPTIONS).newNodes;
  }

  it("keeps two stores apart when each holds enough to be reported", () => {
    // The larger entry sits in the smaller store: summed together, all of it
    // was credited there.
    expect(storesOf([[90, 30], [80, 80, 80]])).toMatchObject([
      { retainedBytes: 240 * KB, alike: { count: 3, largestBytes: 80 * KB }, nodeId: 200 },
      { retainedBytes: 120 * KB, alike: { count: 2, largestBytes: 90 * KB }, nodeId: 100 },
    ]);
  });

  it("folds many holders into one finding even when each is over the threshold", () => {
    expect(storesOf(Array.from({ length: 50 }, () => [110]))).toMatchObject([
      { retainedBytes: 5500 * KB, alike: { count: 50, largestBytes: 110 * KB } },
    ]);
  });

  it("still folds holders too small to stand alone", () => {
    expect(storesOf([[60], [50], [40]])).toMatchObject([
      { retainedBytes: 150 * KB, alike: { count: 3, largestBytes: 60 * KB } },
    ]);
  });

  it("does not sum a node into the new node that already holds it", () => {
    const { root, cache, list, entries, baseline } = scenario();
    const [outer, inner] = entries;
    if (outer === undefined || inner === undefined) throw new Error("fixture broken");
    inner.dominatorNode = outer;
    const diff = diffAgainstBaseline(baseline, makeHeap([root, cache, list, ...entries]), OPTIONS);

    expect(diff.newNodes.map((finding) => finding.retainedBytes)).toEqual([70 * KB, 50 * KB]);
    expect(diff.newNodes[0]?.alike).toEqual({ count: 2, largestBytes: 40 * KB });
  });

  it("counts the nodes of a linked list as one kind, however far along they sit", () => {
    const root = makeNode({ id: 1, type: "synthetic", name: "(GC roots)" });
    const head = makeNode({ id: 2, name: "List", retainedSize: 60 * KB });
    const nodes: HeapNodeLike[] = [];
    let previous = head;
    for (const [index, size] of [30, 20, 10].entries()) {
      const node = makeNode({ id: 10 + index, name: "LRUNode", retainedSize: size * KB });
      node.dominatorNode = head;
      link(previous, node, index === 0 ? "head" : "next");
      nodes.push(node);
      previous = node;
    }
    const baseline = summarizeBaseline(makeHeap([root, head]), OPTIONS);
    const diff = diffAgainstBaseline(baseline, makeHeap([root, head, ...nodes]), OPTIONS);

    // The first hangs from the list itself; the other two from a node before them.
    expect(diff.newNodes.map((finding) => finding.alike?.count)).toEqual([undefined, 2]);
    expect(diff.newNodes.map((finding) => finding.retainedBytes)).toEqual([30 * KB, 30 * KB]);
  });
});

describe("retainer chain depth", () => {
  it("stops at exactly the requested depth on a longer chain", () => {
    const nodes = Array.from({ length: 6 }, (_, index) =>
      makeNode({ id: index + 1, name: `N${index}` })
    );
    for (let index = 0; index < nodes.length - 1; index += 1) {
      link(nodes[index + 1] as HeapNodeLike, nodes[index] as HeapNodeLike, "owns");
    }

    expect(retainerChain(nodes[0] as HeapNodeLike, 2).split(" <- ")).toHaveLength(2);
  });
});

// Module attribution is the difference between "something leaks" and "this
// file leaks". Its guards were only ever driven down the happy path.
describe("module id harvesting guards", () => {
  const moduleNode = (id: number, references: { name_or_index: string }[]): HeapNodeLike => {
    const node = makeNode({ id, name: "Object" });
    node.references = references;
    return node;
  };

  it("recognizes a module instance by exports alone", () => {
    const leaked = makeNode({ id: 1, name: "Leak", retainedSize: 200 * KB });
    const instance = moduleNode(2, [{ name_or_index: "exports" }]);
    const cache = makeNode({ id: 3, name: "Object" });
    link(instance, leaked, "held");
    link(cache, instance, 771, "element");

    const diff = diffAgainstBaseline(
      summarizeBaseline(makeHeap([])),
      makeHeap([leaked, instance, cache]),
      OPTIONS
    );
    expect(diff.newNodes.find((entry) => entry.name === "Leak")?.moduleIds).toEqual([771]);
  });

  it("recognizes a module instance whose other references are unrelated", () => {
    const leaked = makeNode({ id: 1, name: "Leak", retainedSize: 200 * KB });
    const instance = moduleNode(2, [{ name_or_index: "id" }, { name_or_index: "namespaceObject" }]);
    const cache = makeNode({ id: 3, name: "Object" });
    link(instance, leaked, "held");
    link(cache, instance, 812, "element");

    const diff = diffAgainstBaseline(
      summarizeBaseline(makeHeap([])),
      makeHeap([leaked, instance, cache]),
      OPTIONS
    );
    expect(diff.newNodes.find((entry) => entry.name === "Leak")?.moduleIds).toEqual([812]);
  });

  it("ignores element edges of nodes that are not module instances", () => {
    const leaked = makeNode({ id: 1, name: "Leak", retainedSize: 200 * KB });
    const plain = moduleNode(2, [{ name_or_index: "length" }]);
    const owner = makeNode({ id: 3, name: "Array" });
    link(plain, leaked, "held");
    link(owner, plain, 999, "element");

    const diff = diffAgainstBaseline(
      summarizeBaseline(makeHeap([])),
      makeHeap([leaked, plain, owner]),
      OPTIONS
    );
    expect(diff.newNodes.find((entry) => entry.name === "Leak")?.moduleIds).toEqual([]);
  });

  it("attributes a leaking node that is itself the module instance", () => {
    // The chain starts at the finding, so the finding itself must be searched
    // for module markers — a module-level `const cache = []` leaks exactly here.
    const leaked = moduleNode(1, [{ name_or_index: "namespaceObject" }]);
    leaked.name = "Leak";
    leaked.retainedSize = 200 * KB;
    const cache = makeNode({ id: 2, name: "Object" });
    link(cache, leaked, 555, "element");

    const diff = diffAgainstBaseline(
      summarizeBaseline(makeHeap([])),
      makeHeap([leaked, cache]),
      OPTIONS
    );
    expect(diff.newNodes.find((entry) => entry.name === "Leak")?.moduleIds).toEqual([555]);
  });

  it("deduplicates repeated ids and rejects non-numeric edge names", () => {
    const leaked = makeNode({ id: 1, name: "Leak", retainedSize: 200 * KB });
    const instance = moduleNode(2, [{ name_or_index: "namespaceObject" }]);
    const cacheA = makeNode({ id: 3, name: "Object" });
    const cacheB = makeNode({ id: 4, name: "Object" });
    const named = makeNode({ id: 5, name: "Object" });
    link(instance, leaked, "held");
    link(cacheA, instance, 42, "element");
    link(cacheB, instance, 42, "element");
    link(named, instance, "notAnId", "element");

    const diff = diffAgainstBaseline(
      summarizeBaseline(makeHeap([])),
      makeHeap([leaked, instance, cacheA, cacheB, named]),
      OPTIONS
    );
    expect(diff.newNodes.find((entry) => entry.name === "Leak")?.moduleIds).toEqual([42]);
  });
});

describe("label truncation", () => {
  it("flattens newlines to spaces and caps the length at 60 characters", () => {
    const name = `${"a".repeat(30)}\n${"b".repeat(40)}`;
    const diff = diffAgainstBaseline(
      summarizeBaseline(makeHeap([])),
      makeHeap([makeNode({ id: 1, name, retainedSize: 200 * KB })]),
      OPTIONS
    );

    const found = diff.newNodes[0];
    expect(found?.name).toBe(`${"a".repeat(30)} ${"b".repeat(29)}`);
  });
});

describe("diffSnapshotFiles", () => {
  it("parses baseline and after strictly in sequence with the injected loader", async () => {
    const { baseline, after } = leakyScenario();
    const loads: string[] = [];
    const diff = await diffSnapshotFiles(
      "/snap/base.heapsnapshot",
      "/snap/after.heapsnapshot",
      OPTIONS,
      async (file) => {
        loads.push(file);
        return file.includes("base") ? baseline : after;
      }
    );
    expect(loads).toEqual(["/snap/base.heapsnapshot", "/snap/after.heapsnapshot"]);
    expect(diff.grownNodes.length).toBeGreaterThan(0);
  });
});

describe("assertReadableSnapshot", () => {
  const write = async (name: string, content: string): Promise<string> => {
    const { mkdtemp, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = await mkdtemp(path.join(tmpdir(), "next-leak-snap-"));
    const file = path.join(dir, name);
    await writeFile(file, content);
    return file;
  };

  // memlab calls process.exit(1) on malformed input — no try/catch can save
  // the run, so bad files must be rejected before it ever sees them.
  it("rejects a truncated snapshot naming the likely cause", async () => {
    const file = await write("t.heapsnapshot", '{"snapshot":{"meta":{}},"nodes":[1,2,3');
    await expect(assertReadableSnapshot(file)).rejects.toMatchObject({
      name: "SnapshotError",
    });
    await assertReadableSnapshot(file).catch((error: unknown) => {
      expect(String((error as Error).message)).toContain("truncated");
    });
  });

  it("rejects empty, absent and non-snapshot files", async () => {
    await expect(assertReadableSnapshot(await write("e.heapsnapshot", ""))).rejects.toThrow("empty");
    await expect(
      assertReadableSnapshot(await write("x.heapsnapshot", '{"hello":"world"}'))
    ).rejects.toThrow("not a V8 heap snapshot");
    // The path deliberately avoids the word "missing": Node's own ENOENT text
    // quotes the filename, so a path named missing.heapsnapshot made this
    // assertion pass even with the guard removed.
    await expect(assertReadableSnapshot("/nope/absent.heapsnapshot")).rejects.toMatchObject({
      name: "SnapshotError",
    });
  });

  it("accepts a well-formed snapshot envelope", async () => {
    const file = await write("ok.heapsnapshot", '{"snapshot":{"meta":{"node_fields":["type"]}},"nodes":[],"strings":[]}');
    await expect(assertReadableSnapshot(file)).resolves.toBeUndefined();
  });

  // v8.writeHeapSnapshot output is not guaranteed to be whitespace-tight, and
  // rejecting a valid snapshot aborts the whole run — a false negative here is
  // as expensive as a missed leak.
  it("accepts an envelope padded with surrounding whitespace", async () => {
    const body = '{"snapshot":{"meta":{"node_fields":["type"]}},"nodes":[],"strings":[]}';
    await expect(
      assertReadableSnapshot(await write("pad.heapsnapshot", `\n  ${body}\n`))
    ).resolves.toBeUndefined();
  });
});

// A snapshot is parsed by reading it into one string, and V8 caps a string at
// 512 MB. Measured 2026-08-18 on the vercel/next.js#97424 reproduction: the
// second pass wrote a 1.7 GB baseline, node:fs died with `RangeError: Invalid
// string length`, and a finished measurement went with it.
describe("snapshots too large to parse", () => {
  it("refuses a snapshot past the maximum string length, naming the size", async () => {
    const { constants } = await import("node:buffer");
    const dir = await mkdtemp(path.join(tmpdir(), "next-leak-huge-"));
    const file = path.join(dir, "baseline.heapsnapshot");
    // Sparse file: the size is what matters, not the bytes.
    const handle = await open(file, "w");
    await handle.write('{"snapshot":{', 0);
    await handle.truncate(constants.MAX_STRING_LENGTH + 1024);
    await handle.close();

    await expect(assertReadableSnapshot(file)).rejects.toThrow(SnapshotError);
    await expect(assertReadableSnapshot(file)).rejects.toThrow(/cannot be parsed/);
    await expect(assertReadableSnapshot(file)).rejects.toThrow(
      /measurement itself is unaffected/
    );
  });

  it("does not blame size for a file just under the limit", async () => {
    // Still rejected — it is a sparse file, so the truncation guard catches
    // it — but the size guard must not be the one to fire, or every large
    // healthy snapshot would be refused.
    const { constants } = await import("node:buffer");
    const dir = await mkdtemp(path.join(tmpdir(), "next-leak-big-"));
    const file = path.join(dir, "baseline.heapsnapshot");
    const handle = await open(file, "w");
    await handle.write('{"snapshot":{', 0);
    await handle.truncate(constants.MAX_STRING_LENGTH - 1024);
    await handle.close();

    await expect(assertReadableSnapshot(file)).rejects.not.toThrow(/cannot be parsed/);
  });
});

// memlab reads `nodes`, `edges` and `locations` as typed arrays in chunks and
// parses only what is left, so the ceiling sits on the rest of the file — not
// on the file. Measured 2026-08-27: a 1342.9 MB snapshot of a leaking route
// carried 1340.5 MB of nodes and edges and reached JSON.parse with 2.4 MB, and
// the old file-size check refused it.
describe("parsedSectionBytes", () => {
  const writeSnapshot = async (sections: Record<string, string>): Promise<string> => {
    const { mkdtemp, writeFile } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = await mkdtemp(path.join(tmpdir(), "next-leak-scan-"));
    const file = path.join(dir, "s.heapsnapshot");
    const body = Object.entries(sections)
      .map(([key, value]) => `"${key}":${value}`)
      .join(",");
    await writeFile(file, `{${body}}`);
    return file;
  };

  const sizeOf = async (file: string): Promise<number> => {
    const { stat } = await import("node:fs/promises");
    return (await stat(file)).size;
  };

  it("excludes the typed-array sections from what has to fit in a string", async () => {
    const nodes = `[${Array.from({ length: 4000 }, (_, i) => i).join(",")}]`;
    const edges = `[${Array.from({ length: 4000 }, (_, i) => i).join(",")}]`;
    const file = await writeSnapshot({
      snapshot: '{"meta":{}}',
      nodes,
      edges,
      trace_function_infos: "[]",
      trace_tree: "[]",
      samples: "[]",
      locations: "[1,2,3]",
      strings: '["a","b"]',
    });
    const size = await sizeOf(file);
    const parsed = await parsedSectionBytes(file, size);

    expect(parsed).not.toBeNull();
    // Everything outside nodes/edges/locations is a few dozen bytes here.
    expect(parsed ?? size).toBeLessThan(size / 10);
  });

  it("counts a strings-heavy snapshot as mostly parsed", async () => {
    const strings = `[${Array.from({ length: 2000 }, (_, i) => `"s${i}-${"x".repeat(40)}"`).join(",")}]`;
    const file = await writeSnapshot({
      snapshot: '{"meta":{}}',
      nodes: "[1,2,3]",
      edges: "[4,5,6]",
      trace_function_infos: "[]",
      trace_tree: "[]",
      samples: "[]",
      locations: "[]",
      strings,
    });
    const size = await sizeOf(file);
    const parsed = await parsedSectionBytes(file, size);

    expect(parsed).not.toBeNull();
    expect(parsed ?? 0).toBeGreaterThan(size * 0.9);
  });

  it("returns null when a typed section is missing, so the caller falls back", async () => {
    const file = await writeSnapshot({
      snapshot: '{"meta":{}}',
      nodes: "[1,2,3]",
      strings: '["a"]',
    });
    expect(await parsedSectionBytes(file, await sizeOf(file))).toBeNull();
  });

  it("returns null when the sections are not in V8's order", async () => {
    const file = await writeSnapshot({
      snapshot: '{"meta":{}}',
      strings: '["a"]',
      nodes: "[1,2,3]",
      edges: "[4,5,6]",
      locations: "[]",
    });
    expect(await parsedSectionBytes(file, await sizeOf(file))).toBeNull();
  });

  it("is not fooled by section names appearing inside strings", async () => {
    // The `strings` section holds arbitrary program text. V8 writes it last,
    // so the first occurrence of each key is always the real one.
    const file = await writeSnapshot({
      snapshot: '{"meta":{}}',
      nodes: `[${Array.from({ length: 2000 }, (_, i) => i).join(",")}]`,
      edges: `[${Array.from({ length: 2000 }, (_, i) => i).join(",")}]`,
      trace_function_infos: "[]",
      trace_tree: "[]",
      samples: "[]",
      locations: "[1]",
      strings: '["{\\"nodes\\":[999999]", "\\"edges\\":["]',
    });
    const size = await sizeOf(file);
    const parsed = await parsedSectionBytes(file, size);

    expect(parsed).not.toBeNull();
    expect(parsed ?? size).toBeLessThan(size / 5);
  });
});

// The scan reads in 8 MB chunks, and the first one has to be enough to decide
// the file is a snapshot at all. `edges` cannot be part of that decision: it
// comes after the whole nodes array, which is hundreds of MB on exactly the
// captures this scan exists for. Requiring it aborted every large scan, found
// on a real 769.9 MB capture that fell back to the file-size check and was
// refused over 2.3 MB of JSON.
describe("parsedSectionBytes on a snapshot larger than one chunk", () => {
  it("keeps scanning when edges lands beyond the first chunk", async () => {
    const { mkdtemp, open, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const nodePath = await import("node:path");

    const dir = await mkdtemp(nodePath.join(tmpdir(), "next-leak-bigscan-"));
    const file = nodePath.join(dir, "s.heapsnapshot");
    // 12 MB of node ids: past the 8 MB read granularity, so `edges` cannot
    // appear until the second chunk.
    const filler = `${Array.from({ length: 1_500_000 }, (_, i) => i % 10).join(",")}`;
    const handle = await open(file, "w");
    try {
      await handle.write(
        `{"snapshot":{"meta":{}},"nodes":[${filler}],"edges":[1,2,3],` +
          `"trace_function_infos":[],"trace_tree":[],"samples":[],` +
          `"locations":[],"strings":["a"]}`
      );
    } finally {
      await handle.close();
    }

    try {
      const { stat } = await import("node:fs/promises");
      const size = (await stat(file)).size;
      const parsed = await parsedSectionBytes(file, size);

      expect(parsed).not.toBeNull();
      // Everything outside the nodes array is a hundred bytes or so.
      expect(parsed ?? size).toBeLessThan(size / 100);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe("code locations", () => {
  /** A finding retained through closures, nearest first, each defined in a script. */
  function scenario(scripts: Array<{ name: string; sourceUrl?: string }>, located = true) {
    const leaked = makeNode({ id: 100, name: "Array", retainedSize: 500 * KB });
    const nodes: HeapNodeLike[] = [leaked];
    let below = leaked;
    for (const [index, script] of scripts.entries()) {
      const scriptNode = makeNode({
        id: 300 + index,
        type: "code",
        name: script.name,
        references:
          script.sourceUrl === undefined
            ? []
            : [
                { name_or_index: 1, toNode: makeNode({ id: 500 + index, type: "code", name: "(rsc)/./lib/store.ts" }) },
                { name_or_index: 4, toNode: makeNode({ id: 600 + index, type: "string", name: script.sourceUrl }) },
              ],
      });
      const shared = makeNode({ id: 400 + index, type: "code", name: "fn", references: [{ name_or_index: "script", toNode: scriptNode }] });
      const closure = makeNode({
        id: 200 + index,
        type: "closure",
        name: `fn${index}`,
        retainedSize: 600 * KB,
        references: [{ name_or_index: "shared", toNode: shared }],
      });
      link(closure, below, "context", "internal");
      nodes.push(closure);
      below = closure;
    }
    const heap: HeapLike = {
      ...makeHeap(nodes),
      ...(located && {
        locationOf: (node: HeapNodeLike) => (node.type === "closure" ? { line: node.id, column: 7 } : null),
      }),
    };
    const diff = diffAgainstBaseline(summarizeBaseline(makeHeap([]), OPTIONS), heap, OPTIONS);
    return diff.newNodes.find((finding) => finding.name === "Array");
  }

  it("records the functions of the chain, nearest first, at most three", () => {
    const finding = scenario([{ name: "/a.js" }, { name: "/b.js" }, { name: "/c.js" }, { name: "/d.js" }]);
    expect(finding?.codeLocations).toEqual([
      { script: "/a.js", line: 200, column: 7, scope: 0 },
      { script: "/b.js", line: 201, column: 7, scope: 1 },
      { script: "/c.js", line: 202, column: 7, scope: 2 },
    ]);
  });

  it("records every function created in the scope that holds the finding", () => {
    const closure = (id: number, script: string): HeapNodeLike =>
      makeNode({
        id,
        type: "closure",
        name: `fn${id}`,
        references: [
          {
            name_or_index: "shared",
            toNode: makeNode({
              id: id + 1000,
              type: "code",
              references: [{ name_or_index: "script", toNode: makeNode({ id: id + 2000, type: "code", name: script }) }],
            }),
          },
        ],
      });
    const leaked = makeNode({ id: 100, name: "Array", retainedSize: 500 * KB });
    const scope = makeNode({ id: 101, name: "system / Context", retainedSize: 600 * KB });
    link(scope, leaked, "seen", "context");
    // The chain passes through the framework's handler; the app's functions sit beside it.
    const handler = closure(201, "/next-handler.js");
    const proxy = closure(202, "/proxy.js");
    const remember = closure(203, "/proxy.js");
    for (const fn of [handler, proxy, remember]) {
      link(fn, scope, "context", "internal");
      fn.references?.push({ name_or_index: "context", toNode: scope });
    }
    link(makeNode({ id: 300, name: "Object" }), scope, "previous", "internal");
    const heap: HeapLike = {
      ...makeHeap([leaked, scope, handler, proxy, remember]),
      locationOf: (node) => (node.type === "closure" ? { line: 7, column: node.id } : null),
    };
    const diff = diffAgainstBaseline(summarizeBaseline(makeHeap([]), OPTIONS), heap, OPTIONS);
    const found = diff.newNodes.find((finding) => finding.name === "Array");
    expect(found?.codeLocations).toEqual([
      { script: "/next-handler.js", line: 7, column: 201, scope: 0 },
      { script: "/proxy.js", line: 7, column: 202, scope: 0 },
      { script: "/proxy.js", line: 7, column: 203, scope: 0 },
    ]);
    // The scope holds the finding under a name: the variable the script declares.
    expect(found?.scopeVariable).toEqual({ name: "seen", script: "/next-handler.js", lines: [7] });
  });

  it("names no scope variable when the finding hangs from a function, not a scope", () => {
    expect(scenario([{ name: "/a.js" }])?.scopeVariable).toBeUndefined();
  });

  it("names an evaluated script by its sourceURL, with or without a location", () => {
    const script = { name: "", sourceUrl: "webpack-internal:///(rsc)/./lib/store.ts" };
    expect(scenario([script])?.codeLocations).toEqual([{ script: script.sourceUrl, line: 200, column: 7, scope: 0 }]);
    expect(scenario([script], false)?.codeLocations).toEqual([{ script: script.sourceUrl, line: 0, column: 0, scope: 0 }]);
  });

  it("leaves out a function with no script name or no location", () => {
    expect(scenario([{ name: "" }])?.codeLocations).toBeUndefined();
    expect(scenario([{ name: "", sourceUrl: "evalmachine.<anonymous>" }])?.codeLocations).toBeUndefined();
    expect(scenario([{ name: "/a.js" }], false)?.codeLocations).toBeUndefined();
  });
});

describe("locationReader", () => {
  // V8 keys a location by the node's offset in the `nodes` array, not its index.
  const snapshot = {
    snapshot: { meta: { node_fields: ["type", "name", "id", "self_size", "edge_count", "trace_node_id", "detachedness"], location_fields: ["object_index", "script_id", "line", "column"] } },
    locations: [14, 613, 0, 346, 21, 613, 5, 13],
  };

  it("reads a node's location by its offset", () => {
    const read = locationReader({ snapshot });
    expect(read({ idx: 2 } as unknown as HeapNodeLike)).toEqual({ line: 0, column: 346 });
    expect(read({ idx: 3 } as unknown as HeapNodeLike)).toEqual({ line: 5, column: 13 });
    expect(read({ idx: 14 } as unknown as HeapNodeLike)).toBeNull();
    expect(read(makeNode({ id: 1 }))).toBeNull();
  });

  it("answers null when the snapshot does not carry what it needs", () => {
    const node = { idx: 2 } as unknown as HeapNodeLike;
    expect(locationReader({})(node)).toBeNull();
    expect(locationReader({ snapshot: { ...snapshot, locations: undefined } })(node)).toBeNull();
    expect(locationReader({ snapshot: { locations: snapshot.locations, snapshot: { meta: { node_fields: [], location_fields: [] } } } })(node)).toBeNull();
    expect(
      locationReader({ snapshot: { locations: snapshot.locations, snapshot: { meta: { node_fields: ["type"], location_fields: ["object_index", "line"] } } } })(node)
    ).toBeNull();
  });
});
