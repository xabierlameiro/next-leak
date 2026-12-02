import { locationKey, variableKey, type LocationSources } from "./code-locations.js";
import type { HeapDiff, NodeFinding } from "./heap-diff.js";
import type { ModuleRegistry } from "./module-registry.js";

export type Owner = "app" | "dependency" | "framework" | "unattributed";

export type FindingAttribution = {
  owner: Owner;
  /** Display path relative to the project (e.g. `src/app/leaky/page.tsx`). */
  source: string | null;
  packageName: string | null;
};

export type RouteAttribution = FindingAttribution & {
  /** Share of attributed retained bytes held by the winning owner+source. */
  dominance: number;
};

const UNATTRIBUTED: FindingAttribution = { owner: "unattributed", source: null, packageName: null };

/**
 * Classifies one bundler source path. Handles both real-world dialects seen
 * in Turbopack builds: `[project]/…` prefixes (Next 16.0) and URL-encoded
 * relative paths like `../../../node_modules/.pnpm/%40scope%2Bpkg@1/…`
 * (Next 16.2 sectioned maps). Exported for direct unit testing.
 */
/**
 * webpack's dialects, reduced to a path relative to the project:
 * `webpack://<name>/./lib/store.ts` in a build's sourcemaps and
 * `webpack-internal:///(rsc)/./lib/store.ts` as a dev script name. An
 * `external …` entry is a `require` of something outside the bundle, which in
 * a Next server build is the framework's own runtime.
 */
function fromWebpack(rawSource: string): string | null {
  const match = /^webpack(?:-internal)?:\/\/[^/]*\/(?:\([^)]*\)\/)?(.*)$/.exec(rawSource);
  if (match?.[1] === undefined) {
    return null;
  }
  const rest = match[1];
  if (rest.startsWith("./")) {
    return rest.startsWith("./node_modules/") ? `/${rest.slice(2)}` : `[project]/${rest.slice(2)}`;
  }
  return rest.startsWith("external ") ? "[externals]/webpack" : rest;
}

export function classifySource(rawSource: string): FindingAttribution {
  let source = fromWebpack(rawSource) ?? rawSource.replace(/^turbopack:\/+(?=\[)/, "");
  try {
    source = decodeURIComponent(source);
  } catch {
    // Keep the raw form; classification below still works on it.
  }
  const nodeModulesSplit = source.split("/node_modules/");
  if (nodeModulesSplit.length > 1) {
    const tail = nodeModulesSplit.at(-1) ?? "";
    const segments = tail.split("/");
    const packageName = (
      segments[0]?.startsWith("@") ? segments.slice(0, 2).join("/") : segments[0]
    ) ?? null;
    if (packageName === "next" || packageName === "react" || packageName === "react-dom") {
      return { owner: "framework", source: null, packageName };
    }
    return { owner: "dependency", source: null, packageName };
  }
  if (source.startsWith("[project]/")) {
    return { owner: "app", source: source.slice("[project]/".length), packageName: null };
  }
  const relative = source.replace(/^(\.\.\/)+/, "");
  if (relative !== source && !relative.startsWith("[")) {
    return { owner: "app", source: relative, packageName: null };
  }
  // [turbopack]/, [root-of-the-server]/, [externals]/, [next]/ — bundler and
  // framework runtime territory.
  return { owner: "framework", source: null, packageName: null };
}

const OWNER_PRIORITY: Record<Owner, number> = {
  app: 0,
  dependency: 1,
  framework: 2,
  unattributed: 3,
};

/**
 * Internals whose names appear in retainer chains even when no bundler module
 * id resolves (they live in the server runtime, not in an app chunk). Without
 * this, confirming vercel/next.js#94890 produced `unattributed` for a chain
 * that plainly ran through Next's route filesystem checker.
 *
 * Names are specific enough not to collide with user code; the component name
 * is reported so the finding says *which* internal, not just "framework".
 */
const FRAMEWORK_CHAIN_MARKERS: ReadonlyArray<readonly [marker: string, component: string]> = [
  ["fsChecker", "route filesystem checker"],
  ["getDynamicRoutes", "dynamic route matcher"],
  ["NextNodeServer", "Next server"],
  ["AppPageRouteModule", "App Router page module"],
  ["AppRouteRouteModule", "App Router route handler module"],
  // Ahead of the incremental cache, which holds it: a chain reaching through
  // both should name the store that grows. On the vercel/next.js#99335
  // reproduction its unbounded Map was the largest finding (19.84 MB over
  // 240,000 requests) and, unnamed, lost the route to the bounded fsChecker
  // LRU at 9.31 MB with a reported dominance of 1.
  ["SharedCacheControls", "shared cache controls"],
  // The default `use cache` handler keeps its LRU in a closure variable named
  // `memoryCache`, and so does the incremental cache's memory-cache module:
  // the variable alone cannot tell them apart. The closures retaining the
  // context can. These are the handler's own (its methods and the anonymous
  // size function); `get` is left out because both modules define one. On the
  // vercel/next.js#99848 reproduction (next@16.4.0, Node 24.18) this LRU held
  // 389 MB and, unnamed, left the route without a culprit.
  ...["", "set", "refreshTags", "getExpiration", "updateTags"].map(
    (closure) =>
      [`Context#object[.memoryCache] <- ${closure}#closure[`, "default use cache handler"] as const
  ),
  ["incrementalCache", "incremental cache"],
  ["IncrementalCache", "incremental cache"],
  ["ReactServer", "React Server Components renderer"],
  ["loadManifests", "manifest loader"],
  ["renderToHTML", "HTML renderer"],
];

/** Best-effort owner for chains the module registry cannot resolve. */
function classifyByChain(retainerChain: string): FindingAttribution | null {
  for (const [marker, component] of FRAMEWORK_CHAIN_MARKERS) {
    if (retainerChain.includes(marker)) {
      return { owner: "framework", source: null, packageName: `next (${component})` };
    }
  }
  return null;
}

/**
 * Resolves a finding's harvested module ids against the registry. When a
 * chain crosses several modules (e.g. Next's page-template wrapper retaining
 * the user's page module), the most user-actionable owner wins: app over
 * dependency over framework. Ties keep chain order (closest to the leak).
 */
/**
 * The owner among the functions of the nearest scope a sourcemap resolved.
 * Only the nearest scope: further up a chain every leak is reachable from
 * someone's route handler. Within it the most actionable owner wins, as with
 * module ids, because one scope can hold the app's functions and the
 * framework wrapper a bundler hoisted in beside them.
 */
function classifyByLocation(
  finding: Pick<NodeFinding, "codeLocations" | "scopeVariable">,
  sources: LocationSources
): FindingAttribution | null {
  // The file that declares the variable the finding hangs from is the most
  // precise thing a snapshot offers: it holds even when the scope around it
  // mixes modules of several owners.
  const declaredIn = finding.scopeVariable === undefined ? undefined : sources.get(variableKey(finding.scopeVariable));
  if (declaredIn !== undefined) {
    return classifySource(declaredIn);
  }
  let best: FindingAttribution | null = null;
  let scope: number | null = null;
  for (const location of finding.codeLocations ?? []) {
    const source = sources.get(locationKey(location));
    if (source === undefined || (scope !== null && (location.scope ?? 0) !== scope)) {
      continue;
    }
    scope = location.scope ?? 0;
    const candidate = classifySource(source);
    if (best === null || OWNER_PRIORITY[candidate.owner] < OWNER_PRIORITY[best.owner]) {
      best = candidate;
    }
  }
  return best;
}

const NO_SOURCES: LocationSources = new Map();

export function attributeFinding(
  finding: Pick<NodeFinding, "moduleIds" | "retainerChain" | "codeLocations" | "scopeVariable">,
  registry: ModuleRegistry,
  sources: LocationSources = NO_SOURCES
): FindingAttribution {
  let best: FindingAttribution = UNATTRIBUTED;
  for (const id of finding.moduleIds) {
    const source = registry.get(id);
    if (source === undefined) {
      continue;
    }
    const candidate = classifySource(source);
    if (OWNER_PRIORITY[candidate.owner] < OWNER_PRIORITY[best.owner]) {
      best = candidate;
    }
  }
  // Module ids win — they name a file. Only fall back to chain markers when
  // nothing resolved, so a real source path is never overridden by a guess.
  if (best.owner !== "unattributed") {
    return best;
  }
  // A function in app or dependency code names a file; one in the framework
  // names only "next", where a chain marker names the component.
  const located = classifyByLocation(finding, sources);
  if (located !== null && located.owner !== "framework") {
    return located;
  }
  return classifyByChain(finding.retainerChain ?? "") ?? located ?? UNATTRIBUTED;
}

export type AttributedDiff = {
  /** Aligned with `[...diff.grownNodes, ...diff.newNodes]`. */
  findings: FindingAttribution[];
  route: RouteAttribution;
};

/**
 * Index of the nearest enclosing finding, from the dominator links `heap-diff`
 * records. Undefined for a finding nothing else contains, and for every
 * finding of a run.json written before the links existed.
 */
function enclosingIndexes(all: readonly NodeFinding[]): Array<number | undefined> {
  const indexById = new Map<number, number>();
  for (const [index, finding] of all.entries()) {
    if (finding.nodeId !== undefined) {
      indexById.set(finding.nodeId, index);
    }
  }
  return all.map((finding) =>
    finding.containedIn === undefined ? undefined : indexById.get(finding.containedIn)
  );
}

/**
 * A finding no chain resolved takes the owner of the nearest finding that
 * dominates it: it is reachable only through that one. On the
 * vercel/next.js#99335 reproduction the fsChecker LRU's table came out
 * unattributed on the long run because its 7-hop chain stopped short of
 * `fsChecker`, while the object that dominates it was named.
 */
function inheritOwners(
  own: readonly FindingAttribution[],
  enclosing: ReadonlyArray<number | undefined>
): FindingAttribution[] {
  return own.map((attribution, index) => {
    let current = enclosing[index];
    // Bounded by the number of findings, so a malformed cycle cannot spin.
    for (let hops = 0; attribution.owner === "unattributed" && hops < own.length; hops += 1) {
      if (current === undefined) {
        break;
      }
      const ancestor = own[current];
      if (ancestor !== undefined && ancestor.owner !== "unattributed") {
        return ancestor;
      }
      current = enclosing[current];
    }
    return attribution;
  });
}

/**
 * Bytes each finding holds that no other finding already reports.
 *
 * A grown container's delta includes everything it dominates, so summing raw
 * figures counts one store once per level. Measured on the
 * vercel/next.js#99335 reproduction: 3.32 MB of server context, 3.32 MB of
 * fsChecker object and 0.92 MB of its LRU table were the same memory.
 */
function exclusiveBytes(
  all: readonly NodeFinding[],
  enclosing: ReadonlyArray<number | undefined>
): number[] {
  const bytes = all.map((finding) => finding.retainedBytes);
  for (const [index, parent] of enclosing.entries()) {
    if (parent !== undefined) {
      bytes[parent] = (bytes[parent] ?? 0) - (all[index]?.retainedBytes ?? 0);
    }
  }
  return bytes.map((value) => Math.max(0, value));
}

/**
 * Attributes every finding and derives the route-level verdict: the
 * owner+source group holding the most exclusive retained bytes wins.
 *
 * What nothing could attribute competes as a group of its own. When it is the
 * largest, the route stays `unattributed`: naming a smaller store as the
 * culprit misleads, and an `app` or `dependency` culprit is what tells the
 * issue draft not to file upstream. On the vercel/next.js#99335 long run the
 * unnamed 19.84 MB map lost to a 9.31 MB fsChecker LRU reported at a
 * dominance of 1, because unattributed bytes were left out of the share.
 */
export function attributeDiff(
  diff: HeapDiff,
  registry: ModuleRegistry,
  sources: LocationSources = NO_SOURCES
): AttributedDiff {
  const all = [...diff.grownNodes, ...diff.newNodes];
  const enclosing = enclosingIndexes(all);
  const findings = inheritOwners(
    all.map((finding) => attributeFinding(finding, registry, sources)),
    enclosing
  );
  const exclusive = exclusiveBytes(all, enclosing);

  const byGroup = new Map<string, { attribution: FindingAttribution; bytes: number }>();
  let unattributedBytes = 0;
  let totalBytes = 0;
  for (const [index, attribution] of findings.entries()) {
    const bytes = exclusive[index] ?? 0;
    totalBytes += bytes;
    if (attribution.owner === "unattributed") {
      unattributedBytes += bytes;
      continue;
    }
    const key = `${attribution.owner}|${attribution.source ?? ""}|${attribution.packageName ?? ""}`;
    const group = byGroup.get(key) ?? { attribution, bytes: 0 };
    group.bytes += bytes;
    byGroup.set(key, group);
  }

  let winner: { attribution: FindingAttribution; bytes: number } | null = null;
  for (const group of byGroup.values()) {
    if (winner === null || group.bytes > winner.bytes) {
      winner = group;
    }
  }

  const route: RouteAttribution =
    winner === null || winner.bytes === 0 || unattributedBytes > winner.bytes
      ? { ...UNATTRIBUTED, dominance: 0 }
      : { ...winner.attribution, dominance: winner.bytes / totalBytes };
  return { findings, route };
}
