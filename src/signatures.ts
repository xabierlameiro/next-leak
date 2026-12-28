import { readFile } from "node:fs/promises";
import path from "node:path";
import semver from "semver";
import * as z from "zod/mini";
import "./zod-messages.js";
import type { HeapDiff } from "./heap-diff.js";
import type { Parser } from "./parser.js";

const nonEmpty = z.string().check(z.minLength(1));

export type Signature = {
  id: string;
  title: string;
  nextRange: string;
  cause: string;
  issue: string;
  historical: boolean;
  /** What the app must use or do for the cause to apply. */
  trigger: string;
  /** The server the cause lives in: the production server or `next dev`. */
  mode: "server" | "dev";
  /** The release that fixed it, or null while it is open upstream. */
  fixedIn: string | null;
  match: {
    chainIncludes?: string | string[] | undefined;
    typeDeltaAbove?: { type: string; bytes: number } | undefined;
  };
};

/** A catalog entry as written: `mode` defaults to the server, `fixedIn` comes from the range. */
type RawSignature = Omit<Signature, "mode" | "fixedIn"> & { mode?: "server" | "dev" | undefined };

const signatureSchema: Parser<RawSignature> = z.strictObject({
  id: nonEmpty,
  title: nonEmpty,
  nextRange: z.string().check(
    z.refine((range) => semver.validRange(range) !== null, { message: "invalid semver range" })
  ),
  cause: nonEmpty,
  issue: z.url(),
  /** True when the leak is already fixed upstream — still valuable for old deployments. */
  historical: z.boolean(),
  trigger: nonEmpty,
  mode: z.optional(z.enum(["server", "dev"])),
  match: z
    .object({
      /** One substring, or several when the same cycle is reached from either end: any of them matches. */
      chainIncludes: z.optional(z.union([nonEmpty, z.array(nonEmpty).check(z.minLength(1))])),
      typeDeltaAbove: z.optional(z.object({ type: z.string(), bytes: z.number() })),
    })
    .check(
      z.refine((match) => match.chainIncludes !== undefined || match.typeDeltaAbove !== undefined, {
        message: "a signature needs at least one match rule",
      })
    ),
});

/**
 * Known-cause catalog. Data only, validated at load time, and deliberately
 * conservative: patterns are documented best-effort from the source issues
 * and matching is always additionally gated by the app's Next.js version.
 */
const RAW_SIGNATURES: unknown[] = [
  {
    id: "standalone-fetch-undici-retention",
    title: "fetch() response retention in standalone output",
    nextRange: ">=15.0.0 <16.1.0",
    cause:
      "Server-side fetch under load retained response memory (undici/external " +
      "buffers) in output: standalone deployments. Fixed upstream via " +
      "Node/undici updates.",
    issue: "https://github.com/vercel/next.js/issues/90433",
    historical: true,
    trigger:
      "server-side fetch under load in an output: standalone deployment",
    // The issue's symptom is retained response buffers. V8 writes a buffer's
    // bytes as a `native` node (64 MB of new ArrayBuffers in a real snapshot:
    // `native` +64 MB, and no type called ArrayBuffer). Both rules: "undici" in
    // a chain alone is any standalone app under keep-alive load (observed in
    // the 5.2 gate run), and native memory alone is any store of buffers.
    match: { chainIncludes: "undici", typeDeltaAbove: { type: "native", bytes: 2 * 1024 * 1024 } },
  },
  {
    id: "rsc-render-tree-per-request",
    title: "RSC render tree retained per request",
    nextRange: ">=15.0.0 <16.3.0",
    cause:
      "App Router RSC render trees retained per request leading to OOM in " +
      "non-standalone deployments. Fixed in 16.3.0.",
    issue: "https://github.com/vercel/next.js/issues/94919",
    historical: true,
    trigger:
      "an App Router app on a non-standalone deployment, under many requests",
    match: { chainIncludes: "ReactServer" },
  },
  {
    id: "use-cache-default-handler-slab",
    title: "default `use cache` handler keeps a 64 KB Buffer-pool slab per small entry",
    // Measured on 16.4.1, 16.4.6 and 16.5.0-canary.61; no release with a fix yet.
    nextRange: ">=16.4.0 <16.6.0",
    cause:
      "Small cache entries are views into Node's 64 KB Buffer pool, so each one " +
      "pins a whole slab while cacheMaxMemorySize counts only its own bytes. " +
      "The cache holds several times its budget (337 MB against 50 MB on 16.4.6). " +
      "A handler that copies entries to exact-size buffers avoids it.",
    issue: "https://github.com/vercel/next.js/issues/100492",
    historical: false,
    trigger:
      "a route with `use cache` on the default handler, past its memory budget with many distinct URLs",
    // Both rules: the handler's LRU in the chain is every app that uses the
    // cache; the native memory beside it is what the slabs add. On the
    // reproduction, 8,000 requests grew `native` by 62.5 MB.
    match: {
      chainIncludes: "Context#object[.memoryCache]",
      typeDeltaAbove: { type: "native", bytes: 8 * 1024 * 1024 },
    },
  },
  {
    id: "use-cache-abort-signal-composites",
    title: "`use cache` leaves an AbortSignal.any composite alive per render",
    // Measured on 16.3.0, 16.3.3 and 16.3.4; flat from 16.3.5 on Node 24.
    nextRange: ">=16.3.0 <16.3.5",
    cause:
      "With cacheComponents, each cached scope's prerender builds an " +
      "AbortSignal.any composite that React listens on and never aborts, so " +
      "Node keeps it, and the render it closes over, in its set of signals " +
      "with listeners. Fixed in 16.3.5.",
    issue: "https://github.com/vercel/next.js/issues/97938",
    historical: true,
    trigger:
      "`cacheComponents` with `use cache`: each cached scope's prerender",
    // Node's own set, so app code that leaves listeners on composites lands
    // here too: the version range is what ties it to this cause. On the
    // reproduction (16.3.4, Node 22.23) the set held 40 MB after 180 requests.
    match: { chainIncludes: "Context#object[.gcPersistentSignals]" },
  },
  {
    id: "dev-react-debug-channels",
    title: "next dev keeps a React debug channel per HTML request",
    // Measured on 16.4.0, 16.4.6 and 16.5.0-canary.17; no release with a fix yet.
    nextRange: ">=16.4.0 <16.6.0",
    cause:
      "The dev server stores each page render's debug channel in a Map keyed " +
      "by request id and does not remove it, so every render stays in memory, " +
      "almost all of it outside the JS heap (+24.7 MB per 1,000 renders of a " +
      "small page on 16.5.0-canary.17). Development only.",
    issue: "https://github.com/vercel/next.js/issues/99983",
    historical: false,
    trigger:
      "`next dev` rendering App Router pages: every HTML request",
    mode: "dev",
    // The Map only exists in the dev server, so the chain alone is specific.
    match: { chainIncludes: "Context#object[.reactDebugChannelsByHtmlRequestId]" },
  },
  {
    id: "middleware-sandbox-timeout-ids",
    title: "middleware `setTimeout` ids kept by the edge sandbox",
    // Flat after the fix in 16.3.0; the release that introduced it was not bisected.
    nextRange: "<16.3.0",
    cause:
      "Every setTimeout a middleware calls registers its id in the sandbox's " +
      "TimeoutsManager, and nothing removes it when the timer fires, so the " +
      "list grows with each request (112.5 MB on the reproduction). Fixed in 16.3.0.",
    issue: "https://github.com/vercel/next.js/issues/95094",
    historical: true,
    trigger:
      "a middleware that calls setTimeout, on every request",
    // The manager only exists in the edge sandbox, so the chain alone is specific.
    match: { chainIncludes: "TimeoutsManager#object[.resources]" },
  },
  {
    id: "proxy-fetch-abort-listener-cycle",
    title: "a fetch with an AbortSignal from proxy/middleware keeps its abort listener",
    // Reported from 15.4; measured on 16.3.5, 16.4.0-canary.29 and 16.5.3.
    // Fixed on undici main (nodejs/undici#6260), not in a release yet, so no Node version has it.
    nextRange: ">=15.4.0 <16.6.0",
    cause:
      "undici registers an abort listener for each Request and releases it through a " +
      "FinalizationRegistry. When Turbopack's scope hoisting inlines axios's " +
      "composeSignals into the proxy, the listener and the registry entry hold each " +
      "other, so neither is collected (+17 MB per 1,000 requests on 16.3.5). " +
      "`experimental.turbopackScopeHoisting: false` avoids it.",
    issue: "https://github.com/vercel/next.js/issues/84884",
    historical: false,
    trigger:
      "a fetch with an AbortSignal from proxy/middleware (axios's composeSignals) built with Turbopack scope hoisting",
    // The two ends of the cycle: two runs of one build reached the retained
    // context through the signal's listener and through the registry's held
    // value. undici's own listener, so app code that reuses one long-lived
    // signal for every fetch lands here too.
    match: {
      chainIncludes: [
        "abort#closure[.context] <- Listener#object[.callback]",
        "abort#closure[.context] <- Object#object[.abort] <- system / WeakCell",
      ],
    },
  },
  {
    id: "after-unsettled-promise",
    title: "a promise given to `after()` that never settles keeps its request",
    // Measured on 16.4.0-canary.26, 16.5.1 and 16.6.0-canary.6. No release with a fix yet.
    nextRange: ">=16.4.0 <16.7.0",
    cause:
      "The server's awaiter keeps every promise passed to after() until it settles, " +
      "and the handler it attaches captures the async context of the call. One that " +
      "never settles holds its request for the life of the process: exactly the 1 MiB " +
      "each request put in its context on the reproduction.",
    issue: "https://github.com/vercel/next.js/issues/98561",
    historical: false,
    trigger:
      "a promise given to `after()` that never settles",
    // The awaiter's set is the only thing that holds these promises.
    match: { chainIncludes: "AwaiterMulti#object[.promises]" },
  },
  {
    id: "isr-shared-cache-controls",
    title: "every ISR path leaves its cache control in a process-wide map",
    // Measured on 16.4.0-canary.50; reported in production on 16.3.3 and 16.4.1.
    // No release with a fix yet.
    nextRange: ">=16.3.0 <16.6.0",
    cause:
      "SharedCacheControls keeps one entry per concrete path the incremental " +
      "cache has written and never evicts it, so a route with an open set of " +
      "paths grows for as long as new ones arrive (about 2.2 MB per 20,000 new " +
      "paths on 16.4.0-canary.50). A fixed set of paths fills it once and stops.",
    issue: "https://github.com/vercel/next.js/issues/99335",
    historical: false,
    trigger:
      "an ISR route with an open set of paths, as new ones keep arriving",
    // The store only shows up in a diff while it is growing.
    match: { chainIncludes: "SharedCacheControls#closure[.properties]" },
  },
  {
    id: "perf-hooks-entries-never-cleared",
    title: "performance.mark()/measure() entries are never cleared",
    // Not a Next.js bug: Node keeps every mark and measure in the process-wide
    // timeline until the code that made them clears them.
    nextRange: ">=13.0.0",
    cause:
      "Node keeps every performance.mark() and performance.measure() entry in a " +
      "global buffer until clearMarks()/clearMeasures() is called, and a " +
      "PerformanceObserver does not drain it. Code that marks and measures each " +
      "request without clearing grows by those entries for the life of the " +
      "process: on cal.com (Next 16.4.3, Node 22) two marks and one measure per " +
      "request to an API route, about 0.46 MB per 1000 requests. Clear what you " +
      "measure, or time with performance.now() and skip the timeline.",
    issue: "https://nodejs.org/api/perf_hooks.html#performanceclearmarksname",
    historical: false,
    trigger:
      "code that marks and measures each request without clearing",
    match: { chainIncludes: ["[.measureEntryBuffer]", "[.markEntryBuffer]"] },
  },
];

/**
 * The release that fixed a cause: the upper bound of its range when it is
 * historical (`<16.3.5` → 16.3.5), null while it is open upstream.
 */
function fixedInOf(signature: RawSignature): string | null {
  if (!signature.historical) {
    return null;
  }
  return /<\s*(\d+\.\d+\.\d+)\s*$/.exec(signature.nextRange)?.[1] ?? null;
}

export function loadSignatures(raw: unknown[] = RAW_SIGNATURES): Signature[] {
  return raw.map((entry) => {
    const signature = signatureSchema.parse(entry);
    return { ...signature, mode: signature.mode ?? "server", fixedIn: fixedInOf(signature) };
  });
}

export type KnownCauseInRange = {
  id: string;
  issue: string;
  title: string;
  trigger: string;
  fixedIn: string | null;
};

const NEXT_ISSUE = /^https:\/\/github\.com\/vercel\/next\.js\/issues\/\d+$/;

/**
 * The Next.js causes of the catalog whose range includes the app's version, for
 * the server this run measured, that no measured route matched. Context only:
 * nothing here was observed. Unknown version → empty.
 */
export function knownCausesInRange(
  nextVersion: string | null,
  mode: "server" | "dev",
  matchedIds: ReadonlySet<string>,
  signatures: Signature[] = loadSignatures()
): KnownCauseInRange[] {
  const version = nextVersion === null ? null : semver.coerce(nextVersion);
  if (version === null) {
    return [];
  }
  return signatures
    .filter(
      (signature) =>
        NEXT_ISSUE.test(signature.issue) &&
        signature.mode === mode &&
        !matchedIds.has(signature.id) &&
        semver.satisfies(version, signature.nextRange)
    )
    .map(({ id, issue, title, trigger, fixedIn }) => ({ id, issue, title, trigger, fixedIn }));
}

export type MatchedSignature = Pick<Signature, "id" | "title" | "cause" | "issue" | "historical">;

/**
 * Matches signatures against a diff, gated by the measured app's Next.js
 * version. Unknown version or no matching range → no annotations, no errors.
 */
export function matchSignatures(
  diff: HeapDiff,
  nextVersion: string | null,
  signatures: Signature[] = loadSignatures()
): MatchedSignature[] {
  if (nextVersion === null) {
    return [];
  }
  const version = semver.coerce(nextVersion);
  if (version === null) {
    return [];
  }

  const findings = [...diff.grownNodes, ...diff.newNodes];
  const matched: { signature: Signature; chainBytes: number | null }[] = [];
  for (const signature of signatures) {
    if (!semver.satisfies(version, signature.nextRange)) {
      continue;
    }
    const wanted = [signature.match.chainIncludes ?? []].flat();
    const onChain = findings.filter((finding) => wanted.some((part) => finding.retainerChain.includes(part)));
    const byChain = onChain.length > 0;
    const rule = signature.match.typeDeltaAbove;
    const byTypeDelta =
      rule !== undefined &&
      diff.typeDeltas.some((delta) => delta.type === rule.type && delta.deltaBytes >= rule.bytes);
    // A signature with both rules needs both; with one, that one.
    const hit =
      signature.match.chainIncludes !== undefined && rule !== undefined
        ? byChain && byTypeDelta
        : byChain || byTypeDelta;
    if (hit) {
      matched.push({
        signature,
        chainBytes: byChain ? Math.max(...onChain.map((finding) => finding.retainedBytes)) : null,
      });
    }
  }
  const largest = Math.max(0, ...findings.map((finding) => finding.retainedBytes));
  return matched
    .filter((match) => match.chainBytes === null || match.chainBytes * SIDE_EFFECT_RATIO >= largest)
    .map(({ signature }) => ({
      id: signature.id,
      title: signature.title,
      cause: signature.cause,
      issue: signature.issue,
      historical: signature.historical,
    }));
}

/**
 * A cause whose chain holds this many times less than the largest finding does
 * not explain the growth: it is a side effect of what does, matched or not.
 * Uncleared 60 s timers held 156.3 MB in an app with no proxy, and the abort
 * listeners of the requests they kept, 6.5 MB, read as #84884 too. On the vercel/next.js#98561
 * reproduction the awaiter's promises held 1224.7 MB, and the requests kept
 * alive by them each carried undici's abort listener, 1.0 MB in all, which
 * read as #84884.
 */
const SIDE_EFFECT_RATIO = 10;

/** Reads the measured app's Next.js version from its standalone bundle. */
export async function readNextVersion(appDir: string): Promise<string | null> {
  const candidates = [
    path.join(appDir, ".next", "standalone", "node_modules", "next", "package.json"),
    path.join(appDir, "node_modules", "next", "package.json"),
  ];
  for (const candidate of candidates) {
    try {
      const parsed = z
        .object({ version: z.string() })
        .parse(JSON.parse(await readFile(candidate, "utf8")));
      return parsed.version;
    } catch {
      continue;
    }
  }
  return null;
}
