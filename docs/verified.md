# Verified against real Next.js issues

**Verified against real Next.js issues**, not synthetic fixtures. Each row carries
the date of its own last check or re-measurement where it has one (most recently
#84884 on 2026-12-28); rows without a date were last checked on
2026-09-19:

| Issue | What it is | Measured | State today |
|---|---|---|---|
| [#97938](https://github.com/vercel/next.js/issues/97938) | `use cache` / `cacheComponents`: `AbortSignal.any` composites never released (canonical issue since Sep 9; #97776 and #97464 are duplicates) | +705 KB per request on 16.3.3, flat on 16.2.6. Re-measured Nov 23 on Node 24.22: 16.3.4 still grows ~720 KB of heap and ~1.5 MB of external memory per request; flat on 16.3.6, 16.3.8 and 16.4.6. On Node 22.23, 16.3.6 and 16.3.8 hold ~650 MB after their first 300 requests and then stop growing; 16.4.6 holds 63 MB | fixed in **16.3.5** (Sep 11) by [#98448](https://github.com/vercel/next.js/pull/98448), the backport of [#97476](https://github.com/vercel/next.js/pull/97476). The Node 22 step is the second path reported after the close, fixed on canary by [#97941](https://github.com/vercel/next.js/pull/97941) and shipped in 16.4; its 16.3 backport, [#99081](https://github.com/vercel/next.js/pull/99081), is still open. the verdict excludes the first cycle, so two runs of that arm came out `stable` and `leak` at +0.50 MB/cycle; next-leak now reports the step itself as a `first-cycle-step` warning |
| [#97776](https://github.com/vercel/next.js/issues/97776) | `use cache`: the same composites, reported from production | the #97938 run above | closed Sep 9 as a duplicate of #97938; fixed in 16.3.5 |
| [#96533](https://github.com/vercel/next.js/issues/96533) | ISR revalidation holds RSC buffers between collections | 4–5 MB of `arrayBuffers` held vs 0.32 MB retained | **open** |
| [#97464](https://github.com/vercel/next.js/issues/97464) | Static-gen worker retains per prerendered page | OOM after 1617 and 1525 of 2504 pages on 16.3.3; 16.2.12 finishes at 0.05 MB/page | closed Aug 31 as a duplicate; same fix, in 16.3.5 — not re-measured here yet |
| [#100492](https://github.com/vercel/next.js/issues/100492) | Default `use cache` handler keeps a 64 KB Buffer-pool slab alive per small entry, so `cacheMaxMemorySize` undercounts what it holds | external memory +9.85 MB/1000 req on 16.4.1, +10.72 on 16.4.6, +3.13 on 16.5.0-canary.61; +1.51 with an exact-size handler. Past the 50 MB budget (48,000 distinct URLs, 16.4.6): the default handler levels off at 337 MB, the exact-size one at 54 MB | **open** — fix proposed in [#100503](https://github.com/vercel/next.js/pull/100503) |
| [#99983](https://github.com/vercel/next.js/issues/99983) | `next dev` retains memory on every App Router render | `next-leak dev`, 400 sequential renders × 4 cycles, Node 24.22: `/` +50.78 MB/1000 renders and `/dynamic` +67.19 on 16.4.6 (+50.78 and +66.82 on 16.4.0), almost all of it external memory, held by a `Map` under `reactDebugChannelsByHtmlRequestId`. The heap alone grew 4–7 KB per render; the issue measured the heap only (16–26 KB per render, Windows, Node 22.16) | **open** |
| [#97802](https://github.com/vercel/next.js/issues/97802) | Turbopack compilation saturates the container before rendering anything | not attributable to a version: see below. [#98581](https://github.com/vercel/next.js/pull/98581) (merged Sep 16, in `16.4.0-canary.34`) doesn't move it: cold build peak 5,161 MB on canary.33 and 5,279 MB on canary.35 (`next-leak build`); under 4 GB neither finishes compiling in 600 s, under 5 GB both compile in about a minute | **open** — the other fix from Vercel, [#98611](https://github.com/vercel/next.js/pull/98611), was closed unmerged on Oct 2 |
| [#100064](https://github.com/vercel/next.js/issues/100064) | Turbopack `next build` spawns a webpack-loader pool per loader chain × context: hundreds of Node processes | reproduction, 4 cores, Node 24.22, `TURBO_TASKS_AVAILABLE_PARALLELISM=2`: 2 pool processes and 1.72 GiB on 16.3.8; 55–59 and 4.8–5.0 GiB on 16.4.0–16.4.2; 2 and 1.68 GiB on 16.4.3; 2 and 1.54 GiB on 16.4.6. Default parallelism on 16.4.0: 104 processes, 7.56 GiB. `next-leak build` on 16.4.0: workers 110 MB, tree 7,798 MB with 106 pools | **open**, but not reproducible from **16.4.3** (Oct 23), consistent with the revert of the cause in [#100414](https://github.com/vercel/next.js/pull/100414) (merged Oct 19) |
| [#98707](https://github.com/vercel/next.js/issues/98707) | `next dev`: a route handler compiled after N pages costs ~16 MB × N | reproduced independently (10 pages, 34 handlers, Node 24.18): 851 MB on `16.3.0-canary.100`, **2,354 MB on canary.101**, 1,704 MB on 16.3.5; 1,461 MB requesting the handlers first. `next-leak dev --compile` (Node 22.23), pages and handlers in turn: a handler's first request adds 28, 31, 45, 63, 77, 93, 110, 128, 142, 157 MB on 16.3.5, then ~162 MB each (+4,959 MB over 44 routes); 4–7 MB each on canary.100 (+335 MB) | closed Nov 26 as fixed in 16.4.0 and not backported to 16.3.x — not re-measured here; the reporter's bisect to `16.3.0-canary.101` holds |
| [#100367](https://github.com/vercel/next.js/issues/100367) | `next dev`: every server reload through `deleteCache` keeps the previous compilation alive | `next-leak dev --edits 30` on the reporter's repro (16.5.0-canary.17, Node 22.23): heap +600.8 MB with `--no-server-fast-refresh` (+26.9 MB per page edit, out of heap at edit 17 with 512 MB), +3.3 MB with server HMR on | **open** |
| [#92287](https://github.com/vercel/next.js/issues/92287) | Cache Components: unbounded `arrayBuffers` under load | 37.5 MB of arrayBuffers held between collections, 37x what it retains (16.3.1) | **open** |
| [#84884](https://github.com/vercel/next.js/issues/84884) | axios + `AbortSignal` in middleware: a reference cycle through undici's `Request` finalizer, closed when Turbopack's scope hoisting inlines axios's `composeSignals` | +17.02 MB/1000 req on 16.3.5 (Node 24.18), +4.62 (Node 24.21), +17.07 (Node 22.23, 2026-12-04); +0.97 and flattening with scope hoisting off. Re-measured 2026-12-28 on Node 22.24: +16.46 on 16.5.3, and +0.21 and +0.00 in two runs of the same build with undici's `fetch` at [`64f00d6`](https://github.com/nodejs/undici/commit/64f00d6) (+16.47 at the commit before it) | **open** — still leaks on 16.5.3. Fixed on undici's main by [nodejs/undici#6260](https://github.com/nodejs/undici/pull/6260) (Dec 11), in no undici release as of 2026-12-28, so no Node version has it; until then: `experimental: { turbopackScopeHoisting: false }` |
| [#98561](https://github.com/vercel/next.js/issues/98561) | `after()` with a promise that never settles keeps the request's async context | Measured Dec 7: +1000 MB of external memory per 1000 requests on the reproduction (1 MiB per request), the same on 16.4.0-canary.26, 16.5.1 and 16.6.0-canary.6 (Node 22.23); `after(Promise.resolve())` and an unsettled promise not given to `after()` are flat | **open** |
| [#99077](https://github.com/vercel/next.js/issues/99077) | `partialPrefetching`: a timer scheduled during render keeps the render until it fires, and the flag multiplies the renders per request | Measured in December on 16.5.1 (Node 22.23), `/timer/[slug]` of the reproduction: 4.9 MB retained per request with the flag on, 0.58 MB with it off. With it on the process was OOM-killed at 7.26 GB of RSS before the fourth cycle of 50 requests. No signature: nothing in the retainer chain has a stable name | **open** |
| [#89091](https://github.com/vercel/next.js/issues/89091) | zlib retention on mid-stream aborts | +42.5 MB/1000 aborted req on 16.1.5; **+0.03 on 16.3.1** | closed |
| [#95094](https://github.com/vercel/next.js/issues/95094) | Middleware `setTimeout` ids retained by the sandbox | 112 MB retained; flat after the fix | fixed in 16.3.0 |
| [#94890](https://github.com/vercel/next.js/issues/94890) | Router LRU cache doesn't count its keys | 26.7 → 71.9 MB | fixed in 16.3.0 |
| [#94919](https://github.com/vercel/next.js/issues/94919) | Retention on client aborts | 39 → 139 MB · [with a caveat](./guide.md#scope-and-limits-read-before-filing-issues) | fixed in 16.3.0 |

**#97802, and a measurement of ours that did not hold up.** Earlier versions of this
table said the regression was bisected to 16.3.0, on the strength of a 16.2.12 arm
that peaked around 2 GB while 16.3.x pinned the 4 GB ceiling. Re-measured on
2026-09-16 in a real cgroup, that comparison falls apart:
`turbopackRustReactCompiler` does not exist before 16.3, so 16.2.12 rejects the key
and silently compiles through the Babel React Compiler while every 16.3 arm uses the
Rust one. Hold the version fixed and change only the compiler and
`16.3.0-canary.100` goes from 4,096 MiB with 12.3M at-limit events to 2,250 MiB with
zero. Give the Babel arms 2,400 s and neither 16.2.12 (2,180 MiB) nor 16.3.5
(1,692 MiB) ever reaches `Compiled successfully` — the low peak was unfinished work,
not headroom. With the compiler equalised and 6 GB of room, 16.3.5 is the only arm
that finishes the build at all, and what kills 16.2.12 and `canary.0` happens after
compilation, in prerendering. So this row no longer claims a version: the fixture
does not separate 16.2 from 16.3.

Two things worth taking from this if you measure builds yourself: when every arm
pins at exactly the cgroup ceiling, the ceiling is the measurement and not the
versions, so the peak cannot be the verdict; and an arm that never reaches the end
of compilation is not an arm that fits, however low its peak looks.

The closed ones are kept deliberately: a tool that only lists open bugs
looks impressive until the bugs close, and what those rows show is that the
measurements matched what the fixes turned out to be. #94919 is the sharpest —
the PR that closed it discarded the RSC-WeakMap hypothesis in the title and
attributed the leak to native zlib retention instead, which is the same
mechanism the #89091 measurement had already isolated — and re-measuring #89091
on 16.3.1 (2026-08-18) shows it gone, from +42.5 MB per 1000 aborted requests
down to +0.03, which is the same fix arriving from the other direction.

The full causal chain, measured on that same issue: leak found (28.7 -> 138.9 MB
across 8 cycles), the workaround from the thread applied (`clearTimeout(id)`
inside the callback), same app re-measured with identical parameters:
**27.8 -> 25.6 MB, flat**. That is what a diagnostic tool should prove - not
that installing it saves memory, but that what it points at is the real cause.
