import { config as memlabConfig } from "@memlab/core";
import { getFullHeapFromFile } from "@memlab/heap-analysis";

/**
 * Minimal structural view of a parsed heap snapshot. `@memlab`'s
 * IHeapSnapshot satisfies it; tests use small hand-built graphs.
 */
export type HeapEdgeLike = {
  type: string;
  name_or_index: string | number;
  fromNode: HeapNodeLike;
};

export type HeapNodeLike = {
  id: number;
  type: string;
  name: string;
  self_size: number;
  retainedSize: number;
  referrers: HeapEdgeLike[];
  /** Outgoing edges; optional because test fixtures rarely need them. */
  references?: Array<{ name_or_index: string | number; toNode?: HeapNodeLike }>;
  /** Immediate dominator, as memlab computes it; absent in most fixtures. */
  dominatorNode?: HeapNodeLike | null;
};

export type HeapLike = {
  nodes: { forEach(callback: (node: HeapNodeLike) => void): void };
  /** Where a function was defined in its script, when the snapshot says. */
  locationOf?: (node: HeapNodeLike) => { line: number; column: number } | null;
};

/**
 * A variable of a scope, as the running script names it, with the script and
 * the generated lines where that scope's functions are defined.
 */
export type ScopeVariable = { name: string; script: string; lines: number[] };

/** A function in a retainer chain: its script and, zero-based, where it starts. */
export type CodeLocation = {
  script: string;
  line: number;
  column: number;
  /**
   * Functions with the same number were created in the same scope; 0, or
   * none, is the scope nearest the finding.
   */
  scope?: number;
};

export type DiffOptions = {
  /** Type-level deltas smaller than this are dropped. Default 20 KiB. */
  minTypeDeltaBytes?: number;
  /** Retained-size growth for an existing node to be reported. Default 100 KiB. */
  grownThresholdBytes?: number;
  /** Retained size for a new node to be considered. Default 2 KiB. */
  newThresholdBytes?: number;
  /**
   * Baseline nodes with retained size below this floor are not tracked for
   * growth — the memory guard that keeps the baseline summary small.
   * Default 50 KiB.
   */
  bigRetainedFloorBytes?: number;
  maxFindings?: number;
  chainDepth?: number;
};

type ResolvedOptions = Required<DiffOptions>;

const DEFAULTS: ResolvedOptions = {
  minTypeDeltaBytes: 20 * 1024,
  grownThresholdBytes: 100 * 1024,
  newThresholdBytes: 2 * 1024,
  bigRetainedFloorBytes: 50 * 1024,
  maxFindings: 10,
  chainDepth: 7,
};

export type TypeDelta = { type: string; deltaBytes: number };

export type NodeFinding = {
  kind: "grown" | "new";
  nodeType: string;
  name: string;
  /**
   * Retained-size delta for grown nodes; absolute retained size for new ones,
   * summed over the nodes in `alike` when there are any.
   */
  retainedBytes: number;
  /**
   * Set on a new node that stands for several of the same kind, held the same
   * way: how many there are, and the retained size of the largest.
   */
  alike?: { count: number; largestBytes: number };
  retainerChain: string;
  /** Bundler module ids seen along the chain (needs `resolveNumeric`). */
  moduleIds: number[];
  /**
   * The functions that share a scope with the chain, nearest scope first. A
   * sourcemap turns each into a source file, which names an owner where no
   * module id does: webpack builds and dev servers.
   */
  codeLocations?: CodeLocation[];
  /** The scope variable the finding hangs from, when the chain shows one. */
  scopeVariable?: ScopeVariable;
  /** Snapshot node id. Absent in run.json files written before it existed. */
  nodeId?: number;
  /**
   * `nodeId` of the nearest other finding that dominates this one, when there
   * is one. A grown container's delta already includes everything it
   * dominates, so without this the same bytes are counted once per level —
   * see `attributeDiff`.
   */
  containedIn?: number;
};

export type HeapDiff = {
  typeDeltas: TypeDelta[];
  grownNodes: NodeFinding[];
  newNodes: NodeFinding[];
};

/**
 * Compact summary of a baseline heap. This is all that stays resident after
 * the baseline snapshot is parsed — never the heap itself.
 */
export type BaselineSummary = {
  nodeIds: Set<number>;
  bigRetained: Map<number, number>;
  typeSelfSizes: Map<string, number>;
};

export function summarizeBaseline(
  heap: HeapLike,
  options: DiffOptions = {}
): BaselineSummary {
  const resolved = { ...DEFAULTS, ...options };
  const summary: BaselineSummary = {
    nodeIds: new Set(),
    bigRetained: new Map(),
    typeSelfSizes: new Map(),
  };
  heap.nodes.forEach((node) => {
    summary.nodeIds.add(node.id);
    if (node.retainedSize >= resolved.bigRetainedFloorBytes) {
      summary.bigRetained.set(node.id, node.retainedSize);
    }
    summary.typeSelfSizes.set(
      node.type,
      (summary.typeSelfSizes.get(node.type) ?? 0) + node.self_size
    );
  });
  return summary;
}

function truncateLabel(value: string, max = 60): string {
  return value.replaceAll("\n", " ").slice(0, max);
}

/** `edges[i]` is the reference from `nodes[i + 1]` to `nodes[i]`. */
type Chain = { parts: string[]; nodes: HeapNodeLike[]; edges: HeapEdgeLike[] };

function walkChain(
  node: HeapNodeLike,
  depth: number
): Chain {
  const parts: string[] = [];
  const nodes: HeapNodeLike[] = [node];
  const edges: HeapEdgeLike[] = [];
  let current = node;
  const seen = new Set<number>([node.id]);
  for (let i = 0; i < depth; i += 1) {
    const referrers = current.referrers;
    if (referrers.length === 0) {
      break;
    }
    const edge =
      referrers.find(
        (candidate) =>
          !seen.has(candidate.fromNode.id) &&
          candidate.fromNode.type !== "synthetic" &&
          candidate.type !== "weak"
      ) ?? referrers[0];
    if (edge === undefined || seen.has(edge.fromNode.id)) {
      break;
    }
    current = edge.fromNode;
    seen.add(current.id);
    nodes.push(current);
    edges.push(edge);
    parts.push(
      `${truncateLabel(current.name)}#${current.type}[.${truncateLabel(
        String(edge.name_or_index),
        40
      )}]`
    );
  }
  return { parts, nodes, edges };
}

/**
 * Walks referrers upward preferring strong, non-synthetic edges and refusing
 * to revisit nodes, producing a single human-readable ownership chain.
 */
export function retainerChain(node: HeapNodeLike, depth: number): string {
  return walkChain(node, depth).parts.join(" <- ");
}

/**
 * Harvests bundler module ids from the chain. A Turbopack module instance is
 * recognizable by its `namespaceObject`/`exports` properties, and the module
 * cache retains each instance through an element edge **named with the real
 * module id** (the hash-slot edge from the cache's backing store carries a
 * meaningless index — verified empirically in phase 2's spike).
 */
function collectModuleIds(chainNodes: HeapNodeLike[]): number[] {
  const ids: number[] = [];
  for (const node of chainNodes) {
    const isModuleInstance = (node.references ?? []).some(
      (edge) => edge.name_or_index === "namespaceObject" || edge.name_or_index === "exports"
    );
    if (!isModuleInstance) {
      continue;
    }
    for (const edge of node.referrers) {
      if (edge.type !== "element") {
        continue;
      }
      const id = Number(edge.name_or_index);
      if (Number.isInteger(id) && !ids.includes(id)) {
        ids.push(id);
      }
    }
  }
  return ids;
}

/** Scopes read per chain, and functions kept from each. */
const MAX_SCOPES = 3;
const MAX_FUNCTIONS_PER_SCOPE = 16;

/** webpack's dev server evaluates each module as a script named after it. */
const MODULE_NAMED_SCRIPT = /^webpack-internal:\/\//;

const referenceTo = (node: HeapNodeLike | undefined, name: string): HeapNodeLike | undefined =>
  node?.references?.find((edge) => edge.name_or_index === name)?.toNode;

/**
 * A script's name, or the `//# sourceURL=` it was evaluated with: webpack's
 * dev server evaluates every module that way, and V8 leaves the script
 * unnamed with that URL in an unlabelled field next to it.
 */
function scriptNameOf(script: HeapNodeLike | undefined): string {
  if (script === undefined || script.name !== "") {
    return script?.name ?? "";
  }
  const named = script.references?.find((edge) => MODULE_NAMED_SCRIPT.test(edge.toNode?.name ?? ""));
  return named?.toNode?.name ?? "";
}

const isContext = (node: HeapNodeLike | undefined): boolean => node?.name === "system / Context";

function locate(closure: HeapNodeLike, heap: HeapLike, scope: number): CodeLocation | null {
  const script = scriptNameOf(referenceTo(referenceTo(closure, "shared"), "script"));
  const location = heap.locationOf?.(closure) ?? (script.startsWith("webpack-internal://") ? { line: 0, column: 0 } : null);
  return script === "" || location === null ? null : { script, line: location.line, column: location.column, scope };
}

/** The closures created in a scope: the ones that can reach its variables. */
function closuresOf(context: HeapNodeLike): HeapNodeLike[] {
  return context.referrers
    .filter((edge) => edge.name_or_index === "context" && edge.fromNode.type === "closure")
    .map((edge) => edge.fromNode);
}

/** The scope a chain node stands for: its own, or the one a function was created in. */
function scopeAt(node: HeapNodeLike): { id: number; closures: HeapNodeLike[] } | null {
  if (isContext(node)) {
    return { id: node.id, closures: closuresOf(node) };
  }
  if (node.type !== "closure") {
    return null;
  }
  const context = referenceTo(node, "context");
  const siblings = context !== undefined && isContext(context) ? closuresOf(context) : [];
  return { id: context?.id ?? node.id, closures: [node, ...siblings] };
}

function locateAll(closures: HeapNodeLike[], heap: HeapLike, scope: number): CodeLocation[] {
  const located = new Map<string, CodeLocation>();
  for (const closure of closures) {
    const location = locate(closure, heap, scope);
    if (location !== null && located.size < MAX_FUNCTIONS_PER_SCOPE) {
      located.set(`${location.script}:${location.line}:${location.column}`, location);
    }
  }
  return [...located.values()];
}

/**
 * The functions that share a scope with the chain, scope by scope from the
 * finding outwards. A leak held in a module-level variable is retained through
 * that module's scope, and every function defined there holds the scope.
 *
 * All of them, not the one the chain happens to pass through: a bundler that
 * hoists modules into one scope puts the app's functions and the framework's
 * wrapper side by side. On a leaking `proxy.ts` (next 16.5, Turbopack) the
 * chain went through Next's handler and the app's own two functions sat in the
 * same scope unread.
 */
function collectCodeLocations(chainNodes: HeapNodeLike[], heap: HeapLike): CodeLocation[] {
  const found: CodeLocation[] = [];
  const scopes = new Set<number>();
  for (const node of chainNodes) {
    if (scopes.size >= MAX_SCOPES) {
      break;
    }
    const scope = scopeAt(node);
    if (scope === null || scopes.has(scope.id)) {
      continue;
    }
    const located = locateAll(scope.closures, heap, scopes.size);
    if (located.length > 0) {
      scopes.add(scope.id);
      found.push(...located);
    }
  }
  return found;
}

/**
 * The variable of the nearest scope the chain hangs from: `let seen = []` at
 * module level shows as a reference named `seen` from that module's scope.
 * Minified it is `r_`, but still the one name the script declares it under.
 */
function scopeVariableOf(chain: Chain, locations: readonly CodeLocation[]): ScopeVariable | null {
  const at = chain.nodes.findIndex((node, index) => index > 0 && isContext(node));
  const edge = chain.edges[at - 1];
  const inScope = locations.filter((location) => (location.scope ?? 0) === 0);
  const script = inScope[0]?.script;
  // Only when that scope is the nearest one with functions: otherwise the
  // locations of scope 0 belong to another scope further out.
  const nearest = chain.nodes.findIndex((node) => isContext(node) || node.type === "closure");
  if (edge?.type !== "context" || typeof edge.name_or_index !== "string" || script === undefined || nearest !== at) {
    return null;
  }
  return { name: edge.name_or_index, script, lines: [...new Set(inScope.map((location) => location.line))] };
}

function chainFields(
  chain: Chain,
  heap: HeapLike
): Pick<NodeFinding, "retainerChain" | "moduleIds" | "codeLocations" | "scopeVariable"> {
  const codeLocations = collectCodeLocations(chain.nodes, heap);
  const scopeVariable = scopeVariableOf(chain, codeLocations);
  return {
    retainerChain: chain.parts.join(" <- "),
    moduleIds: collectModuleIds(chain.nodes),
    ...(codeLocations.length > 0 && { codeLocations }),
    ...(scopeVariable !== null && { scopeVariable }),
  };
}

export function diffAgainstBaseline(
  baseline: BaselineSummary,
  after: HeapLike,
  options: DiffOptions = {}
): HeapDiff {
  const resolved = { ...DEFAULTS, ...options };

  const afterTypeSelfSizes = new Map<string, number>();
  const grown: Candidate[] = [];
  const fresh: Candidate[] = [];

  after.nodes.forEach((node) => {
    afterTypeSelfSizes.set(
      node.type,
      (afterTypeSelfSizes.get(node.type) ?? 0) + node.self_size
    );

    // Synthetic nodes are V8's scaffolding — the unnamed root, (GC roots),
    // (Global handles). They name nothing and their retained size counts
    // everything below them, so the root's delta is simply the heap's growth
    // and it outranks every real object. Measuring vercel/next.js#94919 put
    // `grown [synthetic] 1755.4 MB` at the top of a route whose heap grew
    // 39 → 162 MB, with the one named object third. The chain walker already
    // steps around these; findings must too.
    if (node.type === "synthetic") {
      return;
    }

    if (!baseline.nodeIds.has(node.id)) {
      if (node.retainedSize >= resolved.newThresholdBytes) {
        const chain = walkChain(node, resolved.chainDepth);
        fresh.push({
          node,
          finding: {
            kind: "new",
            nodeType: node.type,
            name: truncateLabel(node.name),
            retainedBytes: node.retainedSize,
            ...chainFields(chain, after),
            nodeId: node.id,
          },
        });
      }
      return;
    }

    const before = baseline.bigRetained.get(node.id);
    if (before !== undefined && node.retainedSize - before >= resolved.grownThresholdBytes) {
      const chain = walkChain(node, resolved.chainDepth);
      grown.push({
        node,
        finding: {
          kind: "grown",
          nodeType: node.type,
          name: truncateLabel(node.name),
          retainedBytes: node.retainedSize - before,
          ...chainFields(chain, after),
          nodeId: node.id,
        },
      });
    }
  });

  const typeDeltas: TypeDelta[] = [];
  const allTypes = new Set([...baseline.typeSelfSizes.keys(), ...afterTypeSelfSizes.keys()]);
  for (const type of allTypes) {
    const delta = (afterTypeSelfSizes.get(type) ?? 0) - (baseline.typeSelfSizes.get(type) ?? 0);
    if (Math.abs(delta) >= resolved.minTypeDeltaBytes) {
      typeDeltas.push({ type, deltaBytes: delta });
    }
  }
  typeDeltas.sort((a, b) => b.deltaBytes - a.deltaBytes);
  const bySize = (a: Candidate, b: Candidate): number =>
    b.finding.retainedBytes - a.finding.retainedBytes;
  const keptGrown = grown.sort(bySize).slice(0, resolved.maxFindings);
  const keptFresh = groupAlike(fresh, baseline.nodeIds, resolved.grownThresholdBytes).sort(bySize).slice(0, resolved.maxFindings);
  linkContainment([...keptGrown, ...keptFresh]);

  return {
    typeDeltas,
    grownNodes: keptGrown.map((candidate) => candidate.finding),
    newNodes: keptFresh.map((candidate) => candidate.finding),
  };
}

type Candidate = { node: HeapNodeLike; finding: NodeFinding };

/** How many of a chain's nearest retainers say how a node is held. */
const HELD_BY_HOPS = 3;

/**
 * The nearest retainers of a chain, without the positions that tell one
 * sibling from the next: array indices, object ids, and how far along a linked
 * list the node sits.
 */
function heldBy(chain: string): string {
  const hops: string[] = [];
  for (const hop of chain.replaceAll(/\d+/g, "#").split(" <- ")) {
    if (hops.at(-1) !== hop) {
      hops.push(hop);
    }
  }
  return hops.slice(0, HELD_BY_HOPS).join(" <- ");
}

const retainedOf = (group: readonly Candidate[]): number =>
  group.reduce((sum, member) => sum + member.finding.retainedBytes, 0);

/**
 * The share of alike nodes one holder needs to be reported apart. Fifty holders
 * with 110 KB each are one leak spread out: apart, ten of them would fill the
 * findings and hide the other forty.
 */
const STORE_SHARE = 0.1;

/** Each group that stands alone as a store, and the rest folded into one. */
function splitStores(groups: Candidate[][], storeBytes: number): Candidate[][] {
  const least = Math.max(storeBytes, retainedOf(groups.flat()) * STORE_SHARE);
  const stores = groups.filter((group) => retainedOf(group) >= least);
  const rest = groups.filter((group) => retainedOf(group) < least).flat();
  return rest.length === 0 ? stores : [...stores, rest];
}

/**
 * Folds new nodes of one kind, held the same way, into the largest of them.
 *
 * A leak made of many small objects never had one big enough to be named. On
 * vercel/next.js#99077 (16.5.1, 40 requests) the heap grew 116.4 MB in 491
 * objects of up to 0.21 MB, 178 of up to 0.63 MB and so on, and the ten
 * findings went to the 1.2 MB nodes of the ISR cache's LRU, 23.5 MB in all,
 * which the report then named as the culprit.
 *
 * Only the top of each new subtree is counted (a node whose dominator was
 * already there, or is V8's root), so no byte is summed twice.
 *
 * Two stores can hold entries that look the same, and the sum of both would be
 * reported as one of them. So entries under one dominator that add up to
 * `storeBytes`, what it takes to report a grown node, and to `STORE_SHARE` of
 * all that look alike, stay a group of their own; the rest is folded across
 * dominators.
 */
function groupAlike(fresh: Candidate[], before: ReadonlySet<number>, storeBytes: number): Candidate[] {
  const groups = new Map<string, Map<number, Candidate[]>>();
  const kept: Candidate[] = [];
  for (const candidate of fresh) {
    const dominator = candidate.node.dominatorNode;
    const top =
      dominator !== undefined &&
      dominator !== null &&
      (before.has(dominator.id) || dominator.type === "synthetic" || dominator.id === candidate.node.id);
    if (!top) {
      kept.push(candidate);
      continue;
    }
    const { nodeType, name, retainerChain: chain } = candidate.finding;
    const key = `${nodeType}\0${name}\0${heldBy(chain)}`;
    const byHolder = groups.get(key) ?? new Map<number, Candidate[]>();
    byHolder.set(dominator.id, [...(byHolder.get(dominator.id) ?? []), candidate]);
    groups.set(key, byHolder);
  }
  for (const group of [...groups.values()].flatMap((byHolder) => splitStores([...byHolder.values()], storeBytes))) {
    const [largest, ...rest] = group.toSorted((a, b) => b.finding.retainedBytes - a.finding.retainedBytes);
    if (largest === undefined) {
      continue;
    }
    if (rest.length > 0) {
      largest.finding.alike = { count: group.length, largestBytes: largest.finding.retainedBytes };
      largest.finding.retainedBytes = retainedOf(group);
    }
    kept.push(largest);
  }
  return kept;
}

/**
 * Bounds the dominator walk. The tree is shallow in practice (the
 * vercel/next.js#99335 fsChecker LRU sits six levels under the root); the cap
 * only guards against a malformed graph.
 */
const MAX_DOMINATOR_DEPTH = 10_000;

/**
 * Marks each kept finding with the nearest other kept finding that dominates
 * it. Measured on the vercel/next.js#99335 reproduction: Next's server
 * context (3.32 MB grown) dominates the fsChecker object (3.32 MB grown), which
 * dominates its LRU's table (0.92 MB new) — one store, reported three times.
 */
function linkContainment(kept: Candidate[]): void {
  const keptIds = new Set(kept.map((candidate) => candidate.node.id));
  for (const candidate of kept) {
    let current = candidate.node.dominatorNode;
    for (let depth = 0; depth < MAX_DOMINATOR_DEPTH && current; depth += 1) {
      if (current.id === candidate.node.id) {
        break;
      }
      if (keptIds.has(current.id)) {
        candidate.finding.containedIn = current.id;
        break;
      }
      // memlab makes the root its own dominator; stop there.
      if (current.dominatorNode?.id === current.id) {
        break;
      }
      current = current.dominatorNode;
    }
  }
}

export class SnapshotError extends Error {
  /**
   * Bytes that had to fit in one string, when that is why the snapshot was
   * refused. Carried on the error so the caller — which knows the load that
   * produced it — can work out what would have fit.
   */
  readonly parsedBytes?: number;
  /**
   * The snapshot that was refused for its size. The baseline is written after
   * warm-up and before any cycle, so which of the two it was decides what
   * would have made it fit.
   */
  readonly file?: string;

  constructor(message: string, parsedBytes?: number, file?: string) {
    super(message);
    this.name = "SnapshotError";
    if (parsedBytes !== undefined) {
      this.parsedBytes = parsedBytes;
    }
    if (file !== undefined) {
      this.file = file;
    }
  }
}

const SNAPSHOT_HEAD = '{"snapshot"';
const PROBE_BYTES = 512;

/**
 * Top-level keys of a V8 heap snapshot, in the order V8 writes them.
 *
 * The order is what makes scanning for them safe. `strings` holds arbitrary
 * program text that can imitate any of these keys, and it comes last, so the
 * first occurrence of each one is always the real key. `snapshot.meta` carries
 * `node_fields` and `edge_types`, never `"nodes":` or `"edges":`.
 */
const SNAPSHOT_SECTIONS = [
  "snapshot",
  "nodes",
  "edges",
  "trace_function_infos",
  "trace_tree",
  "samples",
  "locations",
  "strings",
] as const;

/**
 * Sections memlab pulls out as typed arrays rather than parsing as JSON.
 *
 * `HeapParser.parseFile` reads these three through `StringLoader` in chunks
 * and calls `JSON.parse` only on what is left, so their bytes never have to
 * fit in a string however many of them there are.
 */
const TYPED_ARRAY_SECTIONS: ReadonlySet<string> = new Set(["nodes", "edges", "locations"]);

/** Reading granularity for the section scan. */
const SCAN_CHUNK_BYTES = 8 * 1024 * 1024;

const mb = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(0);

/**
 * How many bytes of a snapshot memlab actually has to hold in one string.
 *
 * Null when the file does not look like the layout above, in which case the
 * caller falls back to judging it by its total size — what this tool did for
 * every snapshot before it was measured that the two are wildly different: on
 * a 1342.9 MB snapshot of a leaking route, 1340.5 MB were `nodes` and `edges`
 * and 2.4 MB reached `JSON.parse`. Refusing that one cost the attribution on
 * the worst leak in the run.
 */
export async function parsedSectionBytes(file: string, fileSize: number): Promise<number | null> {
  const { createReadStream } = await import("node:fs");

  const offsets = new Map<string, number>();
  let scanned = 0;
  let carry = "";
  const longestKey = Math.max(...SNAPSHOT_SECTIONS.map((key) => key.length)) + 3;

  const stream = createReadStream(file, {
    encoding: "latin1",
    highWaterMark: SCAN_CHUNK_BYTES,
  });
  try {
    for await (const chunk of stream) {
      const text = carry + (chunk as string);
      const base = scanned - carry.length;
      for (const key of SNAPSHOT_SECTIONS) {
        if (offsets.has(key)) {
          continue;
        }
        const at = text.indexOf(`"${key}":`);
        if (at !== -1) {
          offsets.set(key, base + at);
        }
      }
      scanned += (chunk as string).length;
      // `strings` is last, so everything is located once it is found.
      if (offsets.has("strings")) {
        break;
      }
      // `nodes` is the second key V8 writes, after a `meta` block of a few
      // hundred bytes, so it is in the first chunk of any real snapshot.
      // Absent, this is not the layout the scan assumes, and reading the rest
      // of a multi-gigabyte file to confirm that helps nobody.
      //
      // Only `nodes`. `edges` comes after the whole nodes array — hundreds of
      // MB on the snapshots this matters for — so requiring it here aborted
      // the scan on every large file, which is exactly the case the scan
      // exists for. Caught on a real 769.9 MB capture that fell back to the
      // file-size check and was refused.
      if (!offsets.has("nodes")) {
        return null;
      }
      carry = text.slice(-longestKey);
    }
  } finally {
    stream.destroy();
  }

  const located = SNAPSHOT_SECTIONS.filter((key) => offsets.has(key)).map((key) => ({
    key,
    at: offsets.get(key) ?? 0,
  }));
  const typedFound = located.filter((section) => TYPED_ARRAY_SECTIONS.has(section.key));
  const ascending = located.every(
    (section, index) => index === 0 || section.at > (located[index - 1]?.at ?? 0)
  );
  if (typedFound.length !== TYPED_ARRAY_SECTIONS.size || !ascending) {
    return null;
  }

  let typedBytes = 0;
  for (const [index, section] of located.entries()) {
    if (!TYPED_ARRAY_SECTIONS.has(section.key)) {
      continue;
    }
    const end = located[index + 1]?.at ?? fileSize;
    typedBytes += end - section.at;
  }
  return fileSize - typedBytes;
}

/**
 * Cheap structural check before handing a file to memlab.
 *
 * memlab does not throw on malformed input — it calls `process.exit(1)`,
 * which no try/catch can intercept. Without this guard a truncated snapshot
 * (disk full, process killed mid-write) killed the CLI outright and took a
 * multi-hour run's results with it. Reads O(1) bytes, not the whole file.
 */
export async function assertReadableSnapshot(file: string): Promise<void> {
  const { open, stat } = await import("node:fs/promises");
  const { constants } = await import("node:buffer");
  let size: number;
  try {
    size = (await stat(file)).size;
  } catch {
    throw new SnapshotError(`heap snapshot is missing: ${file}`);
  }
  if (size === 0) {
    throw new SnapshotError(`heap snapshot is empty: ${file}`);
  }
  // Part of a snapshot is parsed by reading it into one string, and V8 caps a
  // string at 512 MB. Past that the read dies with `RangeError: Invalid string
  // length` from inside node:fs, which no amount of care in this file
  // prevents — so refuse before the attempt and say what happened. Measured
  // 2026-08-18 on the vercel/next.js#97424 reproduction: the second pass wrote
  // a 1.7 GB baseline and the whole run died at the diff, taking a completed
  // measurement with it.
  //
  // Which part matters. memlab reads `nodes`, `edges` and `locations` as typed
  // arrays in chunks and parses only the rest, and on a leaking snapshot the
  // rest is almost nothing: 2.4 MB of 1342.9 MB, measured 2026-08-27. Judging
  // the file refused diffs memlab would have completed, and it refused them
  // hardest on the biggest leaks — the runs where naming the retainer is worth
  // the most. When the scan cannot make sense of the layout it returns null
  // and the file size decides, which is where this started.
  // Only worth scanning when the file alone would be refused: below the
  // ceiling every section is below it too, and the scan would be a sequential
  // read bought for nothing.
  const parsedBytes =
    size > constants.MAX_STRING_LENGTH ? await parsedSectionBytes(file, size) : size;
  const judged = parsedBytes ?? size;
  if (judged > constants.MAX_STRING_LENGTH) {
    const scope =
      parsedBytes === null
        ? `heap snapshot is ${mb(size)} MB`
        : `heap snapshot parses ${mb(parsedBytes)} MB of its ${mb(size)} MB`;
    throw new SnapshotError(
      `${scope}, past the ${mb(constants.MAX_STRING_LENGTH)} MB a single string can ` +
        `hold, so it cannot be parsed: ${file}. The measurement itself is unaffected — ` +
        `only the snapshot diff, which names the retaining object, is unavailable`,
      judged,
      file
    );
  }

  const handle = await open(file, "r");
  try {
    const head = Buffer.alloc(Math.min(PROBE_BYTES, size));
    await handle.read(head, 0, head.length, 0);
    if (!head.toString("utf8").trimStart().startsWith(SNAPSHOT_HEAD)) {
      throw new SnapshotError(
        `not a V8 heap snapshot (missing "snapshot" header): ${file}`
      );
    }
    const tail = Buffer.alloc(Math.min(PROBE_BYTES, size));
    await handle.read(tail, 0, tail.length, size - tail.length);
    if (!tail.toString("utf8").trimEnd().endsWith("}")) {
      throw new SnapshotError(
        `heap snapshot looks truncated (JSON does not close): ${file} — ` +
          `the measured process may have been killed while writing it`
      );
    }
  } finally {
    await handle.close();
  }
}

export type HeapLoader = (file: string) => Promise<HeapLike>;

const defaultLoader: HeapLoader = async (file) => {
  // Guard before memlab sees the file: it exits the process on malformed
  // input instead of throwing (see assertReadableSnapshot).
  await assertReadableSnapshot(file);
  // memlab prints parser progress to stderr; keep tool output clean.
  memlabConfig.muteConsole = true;
  const heap = await getFullHeapFromFile(file);
  return Object.assign(heap, { locationOf: locationReader(heap) });
};

type RawSnapshot = {
  locations?: ArrayLike<number>;
  snapshot?: { meta?: { location_fields?: string[]; node_fields?: string[] } };
};

/**
 * Function locations, read from the snapshot's own `locations` section.
 *
 * memlab offers `node.location`, but indexes the section by node number where
 * V8 writes the node's offset in the `nodes` array, so it answers for 408 of
 * the 20,012 closures that have one (measured on a next@16.5 route handler
 * snapshot). This reads the section as V8 wrote it. It leans on two memlab
 * internals, the raw snapshot and a node's index; without either it answers
 * null and findings simply carry no locations.
 */
export function locationReader(heap: unknown): NonNullable<HeapLike["locationOf"]> {
  const raw = (heap as { snapshot?: RawSnapshot }).snapshot;
  const fields = raw?.snapshot?.meta?.location_fields ?? [];
  const nodeFields = raw?.snapshot?.meta?.node_fields?.length ?? 0;
  const locations = raw?.locations;
  const [object, line, column] = ["object_index", "line", "column"].map((field) => fields.indexOf(field));
  if (locations === undefined || nodeFields === 0 || object === undefined || line === undefined || column === undefined || object < 0 || line < 0 || column < 0) {
    return () => null;
  }
  let byOffset: Map<number, number> | null = null;
  return (node) => {
    const index = (node as { idx?: unknown }).idx;
    if (typeof index !== "number") {
      return null;
    }
    if (byOffset === null) {
      byOffset = new Map();
      for (let at = 0; at + fields.length <= locations.length; at += fields.length) {
        byOffset.set(locations[at + object] ?? -1, at);
      }
    }
    const at = byOffset.get(index * nodeFields);
    return at === undefined ? null : { line: locations[at + line] ?? 0, column: locations[at + column] ?? 0 };
  };
}

/**
 * Diffs two snapshot files parsing them strictly sequentially: the baseline
 * heap is reduced to its compact summary and released before the after heap
 * is parsed, so at most one full heap graph is resident at any time.
 */
export async function diffSnapshotFiles(
  baselineFile: string,
  afterFile: string,
  options: DiffOptions = {},
  loadHeap: HeapLoader = defaultLoader
): Promise<HeapDiff> {
  const summary = summarizeBaseline(await loadHeap(baselineFile), options);
  const after = await loadHeap(afterFile);
  return diffAgainstBaseline(summary, after, options);
}
