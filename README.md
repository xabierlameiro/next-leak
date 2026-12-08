# <img src="https://raw.githubusercontent.com/xabierlameiro/next-leak/main/docs/logo.svg" width="36" height="36" align="top" alt=""> next-leak

[![npm](https://img.shields.io/npm/v/next-leak.svg)](https://www.npmjs.com/package/next-leak)
[![CI](https://github.com/xabierlameiro/next-leak/actions/workflows/ci.yml/badge.svg)](https://github.com/xabierlameiro/next-leak/actions/workflows/ci.yml)
[![node](https://img.shields.io/node/v/next-leak.svg)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/next-leak.svg)](./LICENSE)

> Find out whether your Next.js app actually leaks memory — how much, on which route, and whose fault it is.

<img src="https://raw.githubusercontent.com/xabierlameiro/next-leak/main/docs/demo.svg" alt="next-leak finding a real Next.js memory leak (43-second run, idle time compressed)" width="720">

```
$ npx next-leak . --quick

  ✖ /api/heap  leak  (+4.70 MB/1000 req)
    heap 28.7 → 40.3 → 59.0 → 75.8 → 75.9 → 101.2 → 101.2 → 139.0 → 139.0 MB
      ↳ grown [object] Array 112.5 MB — TimeoutsManager#object[.resources]
        <- system / Context#object[.timeoutsManager] <- destroy#closure[.context]
        <- ResourceManager#object[.properties] <- IntervalsManager#object[.map]

  ✔ /            stable  (+0.02 MB/1000 req)  heap 40.9 → 35.3 → 35.3 → 35.4 MB
  ✔ /convenio    stable  (+0.02 MB/1000 req)  heap 36.3 → 37.0 → 37.1 → 37.1 MB
```

That first line is a real run against the reproduction for
[vercel/next.js#95094](https://github.com/vercel/next.js/issues/95094): the
sandbox's `TimeoutsManager` never released timeout ids from middleware.
next-leak found the growth, the retaining object and the chain that holds it —
without being told what to look for. Next.js 16.3.0 has since fixed it.

**Verified against real Next.js issues**, not synthetic fixtures. Each row carries
the date of its own last check or re-measurement where it has one (most recently
#97938 and #100492 on 2026-11-23); rows without a date were last checked on
2026-09-19:

| Issue | What it is | Measured | State today |
|---|---|---|---|
| [#97938](https://github.com/vercel/next.js/issues/97938) | `use cache` / `cacheComponents`: `AbortSignal.any` composites never released (canonical issue since Sep 9; #97776 and #97464 are duplicates) | +705 KB per request on 16.3.3, flat on 16.2.6. Re-measured Nov 23 on Node 24.22: 16.3.4 still grows ~720 KB of heap and ~1.5 MB of external memory per request; flat on 16.3.6, 16.3.8 and 16.4.6. On Node 22.23, 16.3.6 and 16.3.8 hold ~650 MB after their first 300 requests and then stop growing; 16.4.6 holds 63 MB | fixed in **16.3.5** (Sep 11) by [#98448](https://github.com/vercel/next.js/pull/98448), the backport of [#97476](https://github.com/vercel/next.js/pull/97476). The Node 22 step is the second path reported after the close, fixed on canary by [#97941](https://github.com/vercel/next.js/pull/97941) and shipped in 16.4; its 16.3 backport, [#99081](https://github.com/vercel/next.js/pull/99081), is still open. the verdict excludes the first cycle, so two runs of that arm came out `stable` and `leak` at +0.50 MB/cycle; next-leak now reports the step itself as a `first-cycle-step` warning |
| [#97776](https://github.com/vercel/next.js/issues/97776) | `use cache`: the same composites, reported from production | the #97938 run above | closed Sep 9 as a duplicate of #97938; fixed in 16.3.5 |
| [#96533](https://github.com/vercel/next.js/issues/96533) | ISR revalidation holds RSC buffers between collections | 4–5 MB of `arrayBuffers` held vs 0.32 MB retained | **open** |
| [#97464](https://github.com/vercel/next.js/issues/97464) | Static-gen worker retains per prerendered page | OOM after 1617 and 1525 of 2504 pages on 16.3.3; 16.2.12 finishes at 0.05 MB/page | closed Aug 31 as a duplicate; same fix, in 16.3.5 — not re-measured here yet |
| [#100492](https://github.com/vercel/next.js/issues/100492) | Default `use cache` handler keeps a 64 KB Buffer-pool slab alive per small entry, so `cacheMaxMemorySize` undercounts what it holds | external memory +9.85 MB/1000 req on 16.4.1, +10.72 on 16.4.6, +3.13 on 16.5.0-canary.61; +1.51 with an exact-size handler. Past the 50 MB budget (48,000 distinct URLs, 16.4.6): the default handler levels off at 337 MB, the exact-size one at 54 MB | **open** — fix proposed in [#100503](https://github.com/vercel/next.js/pull/100503) |
| [#99983](https://github.com/vercel/next.js/issues/99983) | `next dev` retains memory on every App Router render | `next-leak dev`, 400 sequential renders × 4 cycles, Node 24.22: `/` +50.78 MB/1000 renders and `/dynamic` +67.19 on 16.4.6 (+50.78 and +66.82 on 16.4.0), almost all of it external memory, held by a `Map` under `reactDebugChannelsByHtmlRequestId`. The heap alone grew 4–7 KB per render; the issue measured the heap only (16–26 KB per render, Windows, Node 22.16) | **open** |
| [#97802](https://github.com/vercel/next.js/issues/97802) | Turbopack compilation saturates the container before rendering anything | not attributable to a version: see below. [#98581](https://github.com/vercel/next.js/pull/98581) (merged Sep 16, in `16.4.0-canary.34`) doesn't move it: cold build peak 5,161 MB on canary.33 and 5,279 MB on canary.35 (`next-leak build`); under 4 GB neither finishes compiling in 600 s, under 5 GB both compile in about a minute | **open** — the other fix from Vercel, [#98611](https://github.com/vercel/next.js/pull/98611), is still a draft |
| [#100064](https://github.com/vercel/next.js/issues/100064) | Turbopack `next build` spawns a webpack-loader pool per loader chain × context: hundreds of Node processes | reproduction, 4 cores, Node 24.22, `TURBO_TASKS_AVAILABLE_PARALLELISM=2`: 2 pool processes and 1.72 GiB on 16.3.8; 55–59 and 4.8–5.0 GiB on 16.4.0–16.4.2; 2 and 1.68 GiB on 16.4.3; 2 and 1.54 GiB on 16.4.6. Default parallelism on 16.4.0: 104 processes, 7.56 GiB. `next-leak build` on 16.4.0: workers 110 MB, tree 7,798 MB with 106 pools | **open**, but not reproducible from **16.4.3** (Oct 23), consistent with the revert of the cause in [#100414](https://github.com/vercel/next.js/pull/100414) (merged Oct 19) |
| [#98707](https://github.com/vercel/next.js/issues/98707) | `next dev`: a route handler compiled after N pages costs ~16 MB × N | reproduced independently (10 pages, 34 handlers, Node 24.18): 851 MB on `16.3.0-canary.100`, **2,354 MB on canary.101**, 1,704 MB on 16.3.5; 1,461 MB requesting the handlers first. `next-leak dev --compile` (Node 22.23), pages and handlers in turn: a handler's first request adds 28, 31, 45, 63, 77, 93, 110, 128, 142, 157 MB on 16.3.5, then ~162 MB each (+4,959 MB over 44 routes); 4–7 MB each on canary.100 (+335 MB) | **open** — the reporter's bisect to `16.3.0-canary.101` holds |
| [#100367](https://github.com/vercel/next.js/issues/100367) | `next dev`: every server reload through `deleteCache` keeps the previous compilation alive | `next-leak dev --edits 30` on the reporter's repro (16.5.0-canary.17, Node 22.23): heap +600.8 MB with `--no-server-fast-refresh` (+26.9 MB per page edit, out of heap at edit 17 with 512 MB), +3.3 MB with server HMR on | **open** |
| [#92287](https://github.com/vercel/next.js/issues/92287) | Cache Components: unbounded `arrayBuffers` under load | 37.5 MB of arrayBuffers held between collections, 37x what it retains (16.3.1) | **open** |
| [#84884](https://github.com/vercel/next.js/issues/84884) | axios + `AbortSignal` in middleware: a reference cycle through undici's `Request` finalizer, closed when Turbopack's scope hoisting inlines axios's `composeSignals` | +17.02 MB/1000 req on 16.3.5 (Node 24.18), +4.62 (Node 24.21), +17.07 (Node 22.23, 2026-12-04); +0.97 and flattening with scope hoisting off | **open** — still leaks on 16.3.5 and 16.4.0-canary.29; the fix proposed in undici ([nodejs/undici#5822](https://github.com/nodejs/undici/pull/5822)) was closed unmerged; workaround: `experimental: { turbopackScopeHoisting: false }` |
| [#98561](https://github.com/vercel/next.js/issues/98561) | `after()` with a promise that never settles keeps the request's async context | Measured Dec 7: +1000 MB of external memory per 1000 requests on the reproduction (1 MiB per request), the same on 16.4.0-canary.26, 16.5.1 and 16.6.0-canary.6 (Node 22.23); `after(Promise.resolve())` and an unsettled promise not given to `after()` are flat | **open** |
| [#99077](https://github.com/vercel/next.js/issues/99077) | `partialPrefetching`: a timer scheduled during render keeps the render until it fires, and the flag multiplies the renders per request | Measured in December on 16.5.1 (Node 22.23), `/timer/[slug]` of the reproduction: 4.9 MB retained per request with the flag on, 0.58 MB with it off. With it on the process was OOM-killed at 7.26 GB of RSS before the fourth cycle of 50 requests. No signature: nothing in the retainer chain has a stable name | **open** |
| [#89091](https://github.com/vercel/next.js/issues/89091) | zlib retention on mid-stream aborts | +42.5 MB/1000 aborted req on 16.1.5; **+0.03 on 16.3.1** | closed |
| [#95094](https://github.com/vercel/next.js/issues/95094) | Middleware `setTimeout` ids retained by the sandbox | 112 MB retained; flat after the fix | fixed in 16.3.0 |
| [#94890](https://github.com/vercel/next.js/issues/94890) | Router LRU cache doesn't count its keys | 26.7 → 71.9 MB | fixed in 16.3.0 |
| [#94919](https://github.com/vercel/next.js/issues/94919) | Retention on client aborts | 39 → 139 MB · [with a caveat](#scope-and-limits-read-before-filing-issues) | fixed in 16.3.0 |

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

Across ~25 healthy routes on production applications (PPR, MDX, Auth.js,
Sentry, i18n), it called none of them a leak. That is a small sample and half
of the picture. The other half is the calibration corpus
(`src/__fixtures__/corpus`): 45 recorded measurements, rejudged by the same
code on every test run. This is how they come out:

| What the route really does | Cases | `leak` | `saturating` | `pressure` | `stable` |
| --- | --- | --- | --- | --- | --- |
| Leaks | 29 | 20 | 0 | 4 | 5 |
| Fills a store that has a ceiling | 12 | 5 | 1 | 4 | 2 |
| Neither | 4 | 0 | 0 | 3 | 1 |

- **Nine leaks are not called `leak`.** All nine are one route, the slug route
  of [#97938](https://github.com/vercel/next.js/issues/97938) after its fix,
  which still keeps about 0.8 KB per new key. Five read `stable`. On one build
  (16.3.6, Node 22) nine runs gave `leak` five times and `stable` four.
- **Five bounded stores are called `leak`.** They are short runs of the
  `use cache` route of [#100492](https://github.com/vercel/next.js/issues/100492),
  whose ceiling (about 340 MB) lies beyond the requests measured. The runs that
  reach it read `pressure`.
- **No route that does neither is called `leak`**, out of four.

These are not validation figures: 42 of the 45 cases come from three issues,
and the thresholds were set on this same corpus. A slow leak can read `stable`
in a short run, and a cache far from its ceiling can read `leak`; `--cycles`
and a bounded key set (`{n%N}`) are how to tell them apart.

A second set (`src/__fixtures__/holdout`) is measured the same way and kept out
of that loop: no verdict in it is pinned, so no threshold has been set against
it. `pnpm holdout` prints how the current code judges it. On 2026-12-03, with
v0.23.0, it held 33 measurements of 8 routes:

- **29 runs of 7 healthy routes, none called `leak`**: a fresh `create-next-app`
  on 16.5.0 (four routes, five runs each) and a production blog on 16.4.6 (three
  routes, three runs each).
- **4 runs of one leaking route, two called `leak`.** It is the same slug route
  of #97938 on 16.3.6; the other two read `saturating` and `stable`.
- **3 of the 8 routes changed verdict between identical runs**, the leak among
  them. The two healthy ones moved between `stable`, `saturating` and
  `pressure`, never to `leak`.

The two misses came from judging a 16-cycle series by the slope of its last
six points, which that route's noise swamps. The rule was changed after seeing
them and all four runs now read `leak`, so those four no longer count as unseen.
Five more runs of the same route, measured after the change with v0.24.0, are
in the set as their own arm: all five read `leak`, between 1.10 and 1.74 MB per
1000 requests, each after about half an hour and a 16-cycle pass.

Your self-hosted Next.js server's memory climbs until Node gives up:

```
FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory
```

Under Docker or Kubernetes you may not even get that: the process is `OOMKilled`,
the container exits with **code 137**, and the restart wipes the evidence before
you can look at it. Almost every report of this ends the same way — *"please
provide heap snapshots taken after forced GC"* — which almost nobody produces
correctly. `next-leak` runs that controlled measurement for you and answers with
evidence a maintainer would accept.

The answers, all valuable:

1. **You don't have a leak** — the spike is transient and drains during idle (the most common case).
2. **Something is filling up, not leaking** — a bounded cache on its way to its ceiling, which grows every cycle and still is not a leak.
3. **The leak is in your code (or a dependency)** — named down to the source file when possible.
4. **It looks like framework internals** — with a ready-to-file issue draft.

## Quickstart

```bash
# 1. Build with standalone output. No config change needed:
NEXT_PRIVATE_STANDALONE=1 next build
#    (or set output: "standalone" in next.config and run next build)

# 2. Measure it
npx next-leak .
```

Measuring a memory problem you see in development instead? `npx next-leak dev .`
runs the same measurement on `next dev`, with no build.

For each discovered route, in a fresh process, it runs the validated ritual:

```
warm-up → forced GC → baseline snapshot → [load → idle → GC → sample] ×4 → snapshot
```

The verdict comes from the **shape of the post-GC curve**: retained heap that
keeps growing every cycle is a leak; growth that flattens is warm-up. Where the
heap sits is noise — 40 MB and 400 MB say nothing on their own — so only the
shape is judged. The one absolute number involved is the gate a cycle's growth
must clear to count, and above 5000 requests per cycle it scales with the
traffic that cycle served — so in that range changing `--requests` changes how
long the run takes and not what it decides. Below 5000 the gate stops shrinking
and sits on the instrument's noise floor instead, so less traffic really does
buy a less sensitive run: that is the trade `--quick` makes at 2000 requests.
Every report prints the gate it used.

## Options

| Flag | Default | What it does |
|---|---|---|
| `--routes <list>` | all | Only measure these routes (comma-separated templates or prefixes) |
| `--cycles <n>` | 4 | Load cycles per route (min 3). The first is dropped as warm-up, so the verdict sees `n − 1` deltas — at 3 it sees two |
| `--repeat <n>` | 1 | Measure each route `n` times, each from a fresh server, and judge it on all of them (max 10). The run takes `n` times as long. Routes whose repetitions disagree are reported `inconclusive`, and the spread of growth rates is printed either way. More cycles watch one process for longer; repetitions watch different ones, which is where the variance lives — three runs of one Next build measured 602, 826 and 875 MB retained, and a fourth measured 39 MB |
| `--confirm-budget <minutes>` | no cap | A cap, for the whole run, on the time spent confirming low-confidence verdicts from a fresh server. Without it each route gets at most one confirmation and one settling pass, however long they take: a fixed half hour could not hold one slow route ([#97938](https://github.com/vercel/next.js/issues/97938): 18 minutes for the first pass, 18 for the confirmation, 15 for the 16-cycle pass). A `leak`, `stable` or `saturating` with a warning about its own sample (unsettled heap, incomplete load, spiky growth, thin evidence, a warm-up or first-cycle step) is measured once more and reported only if both passes agree, with the range between them. A confirmation that would overrun what is left is skipped and the run says so. `0` turns these off; a borderline leak is confirmed regardless |
| `--node <paths>` | next-leak's Node | Node binaries the measured server runs on, comma-separated. One binary: every route runs on it and the report names its version. Several: each route is measured once per binary, the first gives the verdict, and the report lists every version's verdict and what it held after the last cycle, flagging a difference. On the [#97938](https://github.com/vercel/next.js/issues/97938) reproduction 16.3.6 held about 650 MB after 300 requests on Node 22 and nothing on Node 24. Not with `--repeat` above 1 |
| `--requests <n>` | 5000 | Requests per cycle. Raises sensitivity as well as duration: the growth gate scales with it, down to a noise floor around 5000 |
| `--connections <n>` | 100 | Concurrent connections. Left unset, a route whose requests time out at 100 is measured again with 10, and the report says so |
| `--idle <seconds>` | 30 | **Maximum** wait before each sample; the run continues as soon as the heap settles |
| `--warmup <n>` | 200 | Requests before the baseline snapshot. Lower it on apps that cache per request: warm-up fills those caches and the baseline then measures the warm-up, not the app. The run says so when it happens |
| `--max-old-space <mb>` | 512 | Heap cap of each measured process. Raise it for apps whose legitimate working set is larger, or they die under measurement. Left unset, a route that runs out of heap with a baseline already over half the cap is measured once more at 2048 MB, when the machine has room for it. Memory outside the heap is not capped: a process the kernel's out-of-memory killer ends mid-run (its cgroup's `oom_kill` count rose, Linux) is reported `leak`, as `died-of-memory` |
| `--ready-timeout <seconds>` | 60 | How long each measured process gets to start listening. Raise it for apps that boot slowly. A process that never listens reports whatever it wrote to stderr while trying |
| `--quick` | off | Fast preset (2000 requests × 4 cycles, 8s idle) — the exact profile the real-app validation ran with. Same cycle count as the default; what it trades away is traffic per cycle, so it sits on the noise floor and is less sensitive to slow leaks. Explicit flags override it |
| `--ci` | off | Preset for a CI job: the `--quick` load, and a second pass only where it can change the exit code — on a verdict in `--fail-on` (`leak` when there is none) and on a route the first pass could not call. A `saturating` or low-confidence `stable` first pass is reported as it is, so a slow leak that only shows over 16 cycles is not looked for; run without it when that is the question. Explicit flags override it |
| `--no-resolve` | off | Skip the second pass on inconclusive routes and every confirmation from a fresh server |
| `--self-check` | off | Measure a planted leak first to prove the harness works here. Costs one route's worth of time; a run that cannot detect 8 KB per request produces verdicts worth nothing. It also measures the harness's own noise a cycle (over at least 8 cycles, from the spread of the planted deltas) and prints it next to the growth gate, warning when three times the noise reaches the gate. The gate itself does not move |
| `--diff-all` | off | Diff snapshots for stable routes too, and keep them |
| `--keep-snapshots` | off | Keep the heap snapshots of `stable` and `pressure` routes. They are deleted when the run ends otherwise: nothing diffs them, and they hold whatever was in the process |
| `--keep-runs <n>` | all | When the run ends, delete the oldest run directories under the output directory beyond the n most recent. Only timestamped run directories are touched |
| `--attribute` | off | **`build` only.** Also name *what* the worker retains, not only that it retains |
| `--output <dir>` | `<app>/.next-leak` | Where runs are written |
| `--server <file>` | `.next/standalone/server.js` | Measure an app with its own server file (`next()` + `http.createServer`, Express, Fastify): the file runs from the app directory with the same instrumentation. It must listen on `PORT` and `HOSTNAME`. No `output: "standalone"` needed, only `next build`. On the [#100492](https://github.com/vercel/next.js/issues/100492) reproduction a ten-line custom server measured +7.81 MB/1000 requests, the same as the standalone one |
| `--compile` | off | **`dev` only.** Measure what compiling each route adds instead of what serving it retains: one `next dev`, every route requested once in turn. See [below](#what-compiling-each-route-costs-next-leak-dev---compile) |
| `--edits <n>` | off | **`dev` only.** Measure what source edits leave behind: one `next dev`, a comment appended to a route's file n times, every route requested after each. See [below](#what-each-edit-leaves-behind-next-leak-dev---edits) |
| `--dev-flags <flags>` | none | **`dev` only.** Flags passed to `next dev`, without their dashes (`webpack,no-server-fast-refresh`) |
| `--fail-on <verdicts>` | off | Exit **2** when any route's verdict is one of `leak`, `saturating`, `pressure`, `inconclusive` (comma-separated). The verdict read is the reported one, after confirmations; a route that died of heap or memory counts as `leak`, and with several `--node` binaries any of them can match. Exit 1 stays for errors |
| `--markdown <file>` | off | Also write the run as a Markdown table (route, verdict, growth, heap, culprit, known causes) to this file: what the [GitHub Action](#in-ci-the-github-action) puts in the job summary and the pull request comment |
| `--compare <run.json>` | off | Compare with an earlier run under the same load, usually the base branch's `run.json`: the report says which routes got worse or better, and the Markdown gains a column. A route with the same verdict whose growth at least doubled, by more than the gate, is marked as growing faster, and a route that moved between `stable` and `saturating` with its growth within the gate is not marked at all: a healthy route lands on either side of that line from one run to the next. Runs with different cycles or requests, on another Node major or judged by another next-leak version are not compared, and the report says why |
| `--only-regressions` | off | With `--compare` and `--fail-on`: exit 2 only for routes that got worse than on the base run, grow faster or are new. Without a comparable base every match counts |
| `--json` | off | Print `run.json` to stdout instead of the text report. Progress and notices stay on stderr, so `next-leak app --json > run.json` holds only JSON |
| `--write-config` | off | Write `next-leak.config.json` for the routes that need sample params, then exit. Never overwrites an existing file |

There is a second command for the other half of the problem:

```bash
# Measure the build itself, not a built server
npx next-leak build .
```

A large site can run out of heap while prerendering, before any server exists to
measure ([#97464](https://github.com/vercel/next.js/issues/97464)). That command
runs your build unmodified and samples the resident memory of each
static-generation worker. It needs neither a previous build nor standalone
output, and takes `--output` and `--attribute`.

The report also prints what the build's **own process** reached, separately from
the worker's figure and labelled *reported, not judged*. The two are never added
together: the parent sheds memory while workers climb — 1.43 GB down to 0.10 GB
over the same window on the #97464 reproduction — so summing them cancels the
finding the worker verdict rests on. It is there because a build can fail
entirely in the parent, during compilation or file tracing, where no worker
exists yet.

A dynamic route the build prerendered paths for (`generateStaticParams`) is
measured on those paths, up to 50 of them in turn. Any other dynamic route, and
any you want requested with params the build never saw, needs sample params in
`next-leak.config.json` in your app dir:

```json
{
  "params": { "lang": "en" },
  "routes": { "/products/[id]": { "id": "42-{n}" } },
  "headers": { "accept-encoding": "gzip, br", "cookie": "session=..." }
}
```

`--write-config` generates that file for you. It takes the *shape* of each value
from paths your build already prerendered, and makes the value itself move:
`post-0` becomes `post-{n}`, and a value with no trailing number gets one —
`seed` becomes `seed-{n}`. A value the build prerendered is the one value
guaranteed not to measure anything — every request hits the same warm cache
entry, so the route reads as flat whatever it retains, and that false negative
lands on exactly the leaks being reported now (`use cache`, `cacheComponents`
and ISR all key on the params). If your app answers 404 for params it never
prerendered, the run says so through its non-2xx count; drop the marker then.
When the build prerendered nothing for a route, the value is `REPLACE-ME-{n}`:
put the shape of a real value in place of `REPLACE-ME` and keep the `-{n}`, or
the run measures a single cache entry. When a run skips a route it prints the
same fragment.

```json
```

- **`headers`** are sent with every request. Real traffic is not header-less:
  compression, sessions and auth change which code paths run, and some leaks
  only live on those paths.
- **`{n}` inside a param value** makes every request use a *unique* URL
  (`{ "id": "item-{n}" }` → `/logs/item-1`, `/logs/item-2`, …). Leaks keyed by
  URL — route caches, LRUs, bot traffic with varied tails — are invisible
  without it.
- **`query`** appends a query string per route template
  (`{ "/api/payload/[slug]": "weightKb=2048" }`). A key ending in `/*` covers
  every route under that prefix (`"/api/reports/*"`), and `"*"` every route; a
  route's own entry wins, then the longest prefix.
- **`abandonAfterMs`** makes clients hang up mid-response, the way closed tabs,
  load-balancer timeouts and bots do. Some leaks only exist on that path
  (`ServerResponse` retained after an early disconnect; the RSC tee branch in
  [#94919](https://github.com/vercel/next.js/issues/94919)). The clock starts
  at the **first byte of the response**, so the cut lands mid-stream however
  long the route takes to answer. Small values are the point: `4` means "read
  the first chunk, then vanish". Requests abandoned on purpose are not counted
  as failures.
- **`abandonFrom`** moves that clock to the request itself
  (`"abandonFrom": "request"`). Use it for the opposite experiment: a client
  that is already gone before the server produces anything. On a route slower
  than the deadline the default never cuts early — against the reproduction
  for [#84648](https://github.com/vercel/next.js/issues/84648), whose upstream
  answers in 400 ms while its load generator cuts at 60 ms, first-byte reached
  7% of requests and `request` reached all of them. It stays opt-in because a
  deadline armed on connect loses the race to the first byte on fast routes,
  which measures the wrong path silently.

`run.json` records what every load phase actually did — requests sent,
2xx, abandoned — so a run can be audited instead of trusted.

Before measuring, the CLI prints a duration estimate — a 60-route app under defaults is **hours**; narrow with `--routes` for iteration. It covers one pass per route at 250 req/s, and says so: a route measured again, confirmed and settled can take 10× as long, and a heavy route serves far less (the [#97938](https://github.com/vercel/next.js/issues/97938) slug route rendered 6.5 req/s, and a run announced at under a minute took 30). Once a pass has run, the run prices what follows from its own timings: each re-measurement and confirmation, and the routes left, with the throughput when it was under half the assumed one.

## What it tells apart

"Memory leak" is one name for six different situations. The verdict machinery
separates them, because each one has a different fix:

| Looks like a leak | What next-leak reports | How it knows |
|---|---|---|
| One-time warm-up growth (JIT, lazy caches) | `stable` | The first cycle is excluded from the verdict; warm-up flattens, leaks keep climbing |
| A route that is expensive, not leaky | `failed` under load it cannot sustain, flat once concurrency fits | Real leaks survive forced GC at any concurrency; saturation disappears when load drops |
| Growth that pauses and resumes (stepwise) | `leak` | A healthy route gives back 20-30% of its growth; a stepwise leak gives back nothing |
| A cache filling up under the load that measures it | `saturating` | A bounded store grows by less each cycle as new keys get rarer; a leak does not decelerate. A bend that lands on a steady rate above the gate is a leak under the fill, and stays `leak` |
| Memory a forced GC reclaims that production never reclaims in time | `pressure` | Every verdict sample is post-GC; the peaks are sampled under load, and a ceiling every settled cycle comes back to is a regime, not an episode |
| Native/buffer memory with a flat JS heap | `leak (external)` or an explicit RSS note | Heap, `external` and RSS are sampled and judged separately |
| A leak in your code vs a dependency vs Next itself | `culprit: src/app/x/page.tsx (your code)` — or the package, or framework internals | Retainer chains mapped through the build's source maps |
| A run whose own evidence is weak | `low confidence` warnings, or the verdict is withdrawn | Every run audits itself: did the load land, did the heap settle, does one cycle carry the average, did the heap run into its own ceiling |

## Reading the verdicts

- **`stable`** — no growth this run could detect: across the cycles it ran, the
  post-GC curve never cleared the growth gate printed at the foot of the
  report. Before trusting a page of these, prove the instrument works where you
  are running it: `--self-check` plants a leak of 8 KB per request and measures
  it, under your Node build, your heap cap, your concurrency and your container
  limits. On this machine it comes back at 8.16 MB/1000 requests against a
  theoretical 8.0 — a harness that cannot see that is one whose flat curves mean
  nothing, and the run says so when nothing vouched for it. That is not proof of absence, and the wording matters — the verdict
  is deliberately biased toward missing a leak rather than inventing one (a
  single flat or falling cycle is enough to call a route stable), so a leak
  that oscillates while it climbs can land here. To press harder, raise
  `--cycles` — every extra cycle is another delta the verdict gets to see.
  Raising `--requests` only helps from below 5000: above that the gate scales
  with the traffic, so the longer run decides the same thing. If the heap is
  flat but RSS keeps climbing, the report says so explicitly: that is an
  allocator, external-buffer or fragmentation problem, not a JS-heap leak.
- **`leak`** — memory kept growing across the cycles. Every cycle clearing the growth gate is the plain case; two slower shapes count too. Over at least 7 cycles after warm-up, growth below the gate that never stops: every second-half cycle grows, at 400 B per request or more, keeping half the first half's rate and still growing in the last two cycles (the [#97938](https://github.com/vercel/next.js/issues/97938) slug route keeps ~0.8 KB per new path). Over at least 12, a climb with some cycles giving memory back: the robust (Theil–Sen) slope clears the gate, the climb holds beyond chance across every pair of cycles (Mann–Kendall), and the last third keeps half the slope. Both were checked against bounded stores that fill slowly, real and planted, which they do not call leaks. The report names the culprit when attribution resolves: your file (`culprit: src/app/x/page.tsx (your code)`), a dependency (package name), or framework internals. The culprit is whoever holds the most of the growth, each byte counted once even when a container and what it holds are both reported; when more of it is unattributed than any owner holds, no culprit is named rather than a smaller one. An `ISSUE-<route>.md` draft is generated **when the evidence plainly supports the verdict** — a `leak` carrying low-confidence warnings (growth barely over the threshold, one cycle dominating the mean, too few cycles for its size) gets the verdict but no draft, because a draft is written to be pasted into someone else's tracker. If the leak is app-owned, the draft tells you **not** to file it upstream.
- **`saturating`** — every cycle grew, but by less than the one before, and the
  last by less than half the first. That is the shape of a bounded store
  running out of new keys, not of memory going missing. It matters because the
  alternative was calling it a leak: a `use cache` route measured on Next
  16.3.3 came out at +603 MB per 1000 requests that was entirely the cache
  storing what it had been asked to store — the same route dropped to +88 MB
  once the payload was removed. The bend has to head for zero, though: a store
  filling on top of a leak bends too, and then holds the leak's rate for as
  long as the load runs. So when the last third of the window (at least three
  cycles) sits at one steady rate at or above the gate, within 1.5x of itself,
  the route stays `leak`. Measured on the reproduction for
  [#99335](https://github.com/vercel/next.js/issues/99335), an ISR route
  keeping every new path's cache control in an unbounded map: it closed on four
  cycles of ~2.2 MB, twice the gate, and used to be called `saturating`, with
  no issue draft. Because the shape requires every cycle to clear
  the growth gate, a decelerating curve always ends the window still growing,
  so where it settles is outside what was measured: these routes are
  **measured again** with twice the cycles, like `inconclusive` ones. No issue
  draft is generated. When the load was driving a cache with keys it had never
  served, the report says so on any growing route and points at `{n%N}` to
  bound the key set — measure again that way before believing the number.
- **`pressure`** — nothing is retained, and the process is still heading for a
  ceiling. Every sample a verdict is computed from is taken after a forced GC,
  and production runs none of those, so the retention verdicts above are
  structurally blind to memory a full collection *does* reclaim but that the
  runtime does not reclaim fast enough on its own. This is that case: the
  post-GC curve is flat or falling, the peak sampled under load is far above
  what the route retains, **and** every settled cycle reaches that height. On
  the reproduction for [#92287](https://github.com/vercel/next.js/issues/92287)
  the app allocated about 1 MB of `arrayBuffers` per request, passed 3 GB and
  was OOM-killed — and the old verdict was `stable`, which is precisely the trap
  this tool exists to warn other people about. A single high peak is *not* this:
  one cycle that reached a ceiling for a reason that did not repeat stays
  `stable` with a peak note, because an episode is not a regime. What separates
  this from an app entitled to a large working set is not the shape of the
  curve, it is that a working set survives the forced collection and lands in
  what the route retains, which acquits it on the ratio alone. These
  routes are not measured again (the run already saw the ceiling it is
  reporting) and get no issue draft: the finding is real, but it is not
  retention, so there is nothing for a snapshot diff to name. The fix is
  usually allocation rate, response size or concurrency, not a missing
  `delete`.
- **`inconclusive`** — the evidence does not decide. The run does not stop there: any inconclusive route is **measured again automatically**, with twice the cycles, and the second pass is what you see (`resolved at 8 cycles` next to the verdict). On the reproduction for [#95094](https://github.com/vercel/next.js/issues/95094), `--quick` alone reports `inconclusive` on three deltas and then comes back with the leak. `--no-resolve` turns the second pass off; when even that is undecided, the re-run command is still printed. A `leak` whose growth is under twice the gate is confirmed the same way, from a fresh server: on the [#97938](https://github.com/vercel/next.js/issues/97938) reproduction the same build came out `stable` on one run and `leak` at +0.50 MB/cycle on the next. Both passes are shown, and if they disagree the route is reported `inconclusive`. Any other `leak`, `stable` or `saturating` carrying a warning about its own sample gets the same second pass, within `--confirm-budget`: the same #97938 arm gave `stable`, `leak`, `saturating`, `leak` across four runs. When the two passes disagree, or both are `stable` while growing over the threshold on average (a cycle that gave memory back acquitted them: the [#97938](https://github.com/vercel/next.js/issues/97938) slug route did this twice at 8 cycles), a third from a fresh server runs over four times the cycles (16 for the default 4) and its verdict is reported, with all three passes listed; that is where a slow leak inside the per-process spread separates from noise. It is charged to the same budget, and without room for it the route stays `inconclusive`.
- **`failed`** — the route errored under load (auth redirects, POST-only endpoints). >1% non-2xx aborts measurement instead of measuring garbage. That's by design. A process that died of **heap exhaustion** is not one of these: it reports `leak`, because a route that could not survive its own load did not fail to be measured — it was measured right up to the point where it stopped fitting. The verdict comes from that outcome, not from the shape of the truncated curve, which is the same rule `next-leak build` applies to a static-generation worker that dies. The run prints the cycles it survived and the growth up to the death, and exits 0 with a finding rather than 1 with an error (2 under `--fail-on leak`).

  When a route is configured with a varying sample value (`{n}`) and *every* request comes back non-2xx, the run checks whether the value is the problem before blaming the route: it requests one value the marker would produce and one the build prerendered, and only when those disagree does it say so. An app with `generateStaticParams` and `dynamicParams = false` answers 404 for anything outside its param set, which is indistinguishable from a broken route in the counters alone. Bound the marker to the params that exist (`{n%N}`) or drop it.

## Peak pressure: `stable` is not the same as safe

Every verdict above is about what a route **retains** after idle and a forced
GC. That is the right question for a leak and the wrong one for an
`OOMKilled`: a process can climb to gigabytes under load, hand it all back
when the load stops, and still be killed at its peak. So each load cycle is
also sampled *without* collecting, and the highest value is reported next to
the verdict:

```
✔ /[slug]  stable  (-164.08 MB/1000 req)  heap 261.9 MB → 265.7 MB → 35.4 MB → 36.0 MB
    ▲ peak pressure: peaked at 3145.7 MB rss under load while retaining 36.0 MB —
      a container sized on what it retains dies on what it reaches
```

That is a real measurement of the reproduction in
[vercel/next.js#92287](https://github.com/vercel/next.js/issues/92287) on
16.2.2: no retention, and 3 GB reached under its own sustained load. The same
app on 16.3.1 under a shorter profile still reaches 544 MB against 33.8 MB
retained, so the shape has not gone anywhere. The note fires when the peak heap comes within
75% of `--max-old-space`, or when peak RSS is at least 8× the retained heap
and above 512 MB. A peak is the highest value *sampled* (every 250 ms), so it
is a lower bound.

A single high peak stays a note and leaves the verdict alone: one cycle that
reached a ceiling may have reached it for a reason that will not happen again.
When **every settled cycle** comes back to that height the verdict becomes
[`pressure`](#reading-the-verdicts) instead, because at that point the run is no
longer describing an episode, it is describing what the route does under load —
which is the number a container is sized against. The peak is not required to
climb, and asking it to would make the verdict unreachable: each cycle is
preceded by a forced collection and runs the same traffic, so the peak converges
on traffic × cost-per-request rather than ramping. Measured on the #92287
reproduction on 2026-09-24, the rss peaks across four cycles were 1229, 1344,
1369 and 1379 MB — an asymptote.

What the route retains, for this ratio, is the **floor** of its post-GC cycle
samples rather than the last of them. Those samples follow a forced collection
but can still carry memory the collector had not reached yet, and on that same
reproduction they swung between 45 MB and 217 MB inside a single run, which by
itself decided whether the note appeared at all.

If the measured process dies at the limit instead of merely approaching it,
the route fails saying exactly that, with the limit in force and how to raise
it.

### Memory a GC reclaims that production never reclaims

There is a third question again, and it is the shape of most of the leaks
reported in August: memory the process *holds between collections*, which a
forced GC takes back and a long-running server may never run one to take back.
Every verdict above is post-GC, so that class is invisible to it by
construction.

Each cycle is therefore read twice — once before any forced collection, once
after — and the gap between them is reported when it is large:

```
✖ /posts/[slug]  leak  (+0.16 MB/1000 req)  heap 27.1 → 26.3 → … → 27.9 MB
    driven through ISR revalidation (revalidates every 3600s; without it the load
    would serve the cache)
    ▲ unreclaimed: held 4.72 MB of arrayBuffers between collections that a GC took
      back (4.7x what it retains) — a forced GC reclaims this, a long-running
      process may not run one often enough to
```

A real measurement of the reproduction in
[#96533](https://github.com/vercel/next.js/issues/96533), whose reporter
accumulated 1.16 GB of `arrayBuffers` over four days against a flat JS heap.
The note fires on the **gap**, not on a trend: that pre-collection series
oscillates rather than climbs, and a rule keyed on it climbing reported nothing
at all. It needs both a floor (2 MB) and a ratio (0.35× what the route retains),
because the absolute size alone does not separate this from an ordinary leak.

Its limit, stated on the line itself: the reading is taken seconds after load,
not the hours a production process runs between full collections, so it
includes memory that had not been collected yet. It never changes the verdict.

### ISR routes are driven, not served from cache

A route with a revalidation period serves its cache unless the request carries
the build's own `x-prerender-revalidate` header. Measured on that same app: the
identical run reports `leak` with the header and `stable` without it. next-leak
reads `previewModeId` from `.next/prerender-manifest.json` and drives those
routes itself; a header you set in `next-leak.config.json` wins untouched. A
dynamic template with nothing prerendered (`generateStaticParams()` returning
`[]`) counts too: the build records no period for it, but its blocking fallback
caches every new param on first request, so `{n}` fills that cache while it is
measured and the report says so. When
the manifest cannot supply one, the route is reported `not exercised` with no
verdict, because a flat curve measured against a static cache says nothing about
the app.

## The tool grades its own measurement

A leak detector is an instrument, and a miscalibrated instrument doesn't fail
loudly — it reports confident, wrong numbers. So every run is audited against
its own evidence, and anything that undermines a verdict is printed next to it:

```
✖ /api/items  leak  (+3.10 MB/1000 req)  heap 28.4 MB → 41.9 MB → …
    ⚠ low confidence: cycle 2 landed 4310 of 5000 requests (86.2%) — the route
      saw less traffic than reported
```

What gets checked: whether the heap actually held still before each sample,
whether the requests you asked for really landed, whether an early-disconnect
run disconnected anything, whether one cycle dominates the average, whether
the growth barely clears the noise floor, and whether the heap came close
enough to its own cap that the curve was clipped by the ceiling rather than by
the app.

When the run didn't observe what a `leak` verdict requires — the heap never
settled, or an abandonment run abandoned nothing — the verdict is **withdrawn**
and reported as `inconclusive`, with what was measured still on the record. A
withdrawn verdict produces no `ISSUE-*.md` draft: only a verdict the evidence
supports is worth pasting into someone else's tracker. Caveats that don't
overturn a verdict still travel with the draft, under *Measurement caveats*.

Stable verdicts are never withdrawn. Quietly missing a leak costs you less
than a false accusation, and the warnings are on the report either way.

## Every run leaves evidence

```
.next-leak/<timestamp>/
├── report.html        # heap curves per route — self-contained, opens offline
├── ISSUE-<route>.md   # issue draft per leaking route (Next.js bug-template shape)
├── run.json           # everything, machine-readable: environment, per-phase
│                     # timings, heap AND RSS samples per cycle, what each
│                     # load phase actually did, and the confidence audit
└── <nn>-<route>/      # raw baseline/after .heapsnapshot per route
```

`run.json` is written during the run too, before every pass that follows another
and before every snapshot diff, so a run killed mid-route (SIGKILL, OOM, a
container recycled) keeps what it measured. A route saved that way carries
`"incomplete": true`: it is the best result in hand when the process stopped,
not the route's final one. `report.html` and the issue drafts are written only
when the run ends.

Part of `run.json` is a contract, for scripts that act on a run. These fields
keep their name and meaning, and `schemaVersion` (1) goes up if one ever
changes; everything else in the file follows what the tool records and may
change between releases:

- `schemaVersion`, `appDir`, `startedAt`, `harness.verified`
- `environment`: `nodeVersion`, `nextVersion`, `nextLeakVersion`
- `parameters`: `warmupRequests`, `loadRequests`, `connections`, `cycles`,
  `idleMs`, `maxOldSpaceMb`, `minGrowthPerCycle`
- per route: `route`, `status`, `reason`, `growthPer1000Requests`,
  `requestsPerCycle`, `trend.verdict`, `trend.growthPerCycle`, `trend.deltas`,
  `confidence.level`, `confidence.warnings[].code` and `.detail`,
  `confidence.supersededVerdict`

The package exports a function that checks those fields, and the verdict a route
ends with (the audit can withdraw the measured one; a process that died of
memory counts as a leak):

```ts
import { parseRun, routeVerdict } from "next-leak";

// next-leak . --json > run.json
const run = parseRun(JSON.parse(await readFile("run.json", "utf8")));
const leaking = run.routes.filter((route) => routeVerdict(route) === "leak");
```

### From a script or a coding agent

Everything a program needs is in three places, and none of them is the text
report:

- **stdout** with `--json` is `run.json` and nothing else. Progress and notices
  go to stderr.
- **The exit code**: `0` the run measured, `2` a route's verdict is in
  `--fail-on`, `1` nothing was measured or the arguments were wrong, `130`
  interrupted.
- **`ISSUE-<route>.md`** next to `run.json`, for a route called `leak`: the
  numbers, the retained object and the command that reproduces it, written to
  be pasted into an issue after a person has read it.

```bash
npx next-leak . --ci --fail-on leak --json > run.json
```

A verdict is about the routes in `routes`, under the load in `parameters`.
`saturating`, `pressure` and `inconclusive` are not leaks and should not be
reported as one; a `known cause` is in each route's `signatures`. If Next
stops a build because the installed version has a security advisory, the run
says so: that stop is Next's, and the answer is to upgrade or to run the
command again by hand, not to retry in a loop.

`report.html` is the one you send to someone else. It is a real run below —
three routes measured with `--self-check`, on the reproduction this repo tests
against:

<img src="https://raw.githubusercontent.com/xabierlameiro/next-leak/main/docs/report-example.png" alt="next-leak HTML report: two stable routes and one leaking at +471 MB per 1000 requests, attributed to lib/sink.ts" width="720">

Per route it draws the post-GC curve, the peak reached *during* each cycle
across heap, external, arrayBuffers and RSS, and what grew between the two
snapshots — with its retained size and, when the source maps resolve it, the
file that owns it. No JavaScript, no external requests, no
fonts to fetch: it opens offline from a CI artifact. The file above is
[`docs/report-example.html`](./docs/report-example.html) if you want to poke at
the markup.

Snapshots are the ground truth: load them in Chrome DevTools (Memory → Load → Comparison) and check every claim yourself. They are kept for the routes a finding can use (`leak`, `saturating`, `inconclusive`, and any route that died); a `stable` or `pressure` route's are deleted when the run ends, since nothing diffs them, and `run.json` marks it with `snapshotsRemoved`. A snapshot holds whatever was in the process — tokens, cookies from configured headers, user data — so the run says where the kept ones are and not to attach them to public issues. Runs still accumulate (tens of MB per leaking route); `--keep-runs <n>` keeps only the most recent.

## Which version broke it: `next-leak bisect`

```bash
npx next-leak bisect . --next 16.4.2..16.4.6 --routes /blog/[slug] --requests 300
```

Maintainers ask which release regressed. `bisect` takes a version that does
not leak and one that does, lists the published releases between them from
the npm registry (stable only, or canaries too with `--canary`), and searches
them by halves. Each version gets its own copy of the app under
`.next-leak/bisect-<good>-<bad>/workspaces/`, with `next` (and `@next/*`,
`eslint-config-next`) pinned, installed with the app's package manager
without install scripts, built, and measured on the one route with the usual
run options. Your app directory is not touched, and a later bisect reuses the
versions already built.

A version is bad when the route comes back `leak` (or runs out of heap, or the
system kills it for memory), good when it settles (`stable`, `saturating`, `pressure`), and skipped when it is
undecided or cannot be installed, built or measured. Both ends are measured
first: if the good end leaks too, or the bad end does not, the range does not
hold the change and the bisect says so instead of spending builds. It prints
every version's verdict, the first that leaks and the last that does not, and
the GitHub compare link between them, and writes `bisect.json`. It also lists
the pull requests in that range from GitHub's compare API (Next.js squashes
each change into one commit ending in its number), twenty in the terminal and
all in `bisect.json`; set `GITHUB_TOKEN` if the anonymous limit of 60 requests
an hour runs out, or pass `--no-github` to keep the bisect off api.github.com
(the compare link stays). The bisect names every host it contacts before the
first request; [SECURITY.md](SECURITY.md) lists them and what each receives. Between adjacent releases that list is short — 16.4.2 to
16.4.3 is eight pull requests, one of them the revert that ended
[#100064](https://github.com/vercel/next.js/issues/100064).

A stable answer that crosses a minor release spans that minor's whole
development: 16.2.x patches come from a backport branch cut at 16.2.0, so
[#97938](https://github.com/vercel/next.js/issues/97938)'s 16.2.12 to 16.3.0 is
1728 commits. Without `--canary`, the bisect then goes on through the canaries
published between those two versions, without measuring them again, and
reports the narrower range: `16.3.0-canary.107` to 16.3.0, sixteen commits, one
of them [#96426](https://github.com/vercel/next.js/pull/96426), which dropped
`renderSignal` from the signal the `use cache` prerender aborts on.

Expect about log₂(versions) + 2 builds and measurements, plus log₂(canaries)
when it narrows to canaries. The app must build
with `output: "standalone"`, as for a normal run.

`--build` bisects `next build` itself instead of a route: each version is
installed, and its build measured as `next-leak build` does. The good end's
peak (the highest resident memory of the build's process tree) is the
reference, and a version is bad when its build peaks at twice that or runs out
of heap. [#100064](https://github.com/vercel/next.js/issues/100064) went from
1.72 GiB with 2 loader-pool processes on 16.3.8 to 4.8–5.0 GiB with 55–59 on
16.4.0–16.4.2.

```bash
npx next-leak bisect . --next 16.3.8..16.4.0 --build --canary
```

`--dev` bisects a route on `next dev`: each version is installed but not built,
and the route measured as `next-leak dev` measures it, on the process Next
forks to render.

```bash
npx next-leak bisect . --next 16.4.0..16.4.6 --dev --routes /api/items
```

`--node-range` holds the app's build fixed and searches Node.js releases
instead: each release is downloaded from nodejs.org (Linux and macOS), checked
against its `SHASUMS256.txt`, kept under `~/.cache/next-leak/node`, and runs the
same standalone server. [#97938](https://github.com/vercel/next.js/issues/97938)
measured differently on Node 22 and Node 24 with one build; this is the search
for the release that changed it. Prereleases are left out.

```bash
npx next-leak bisect . --node-range 22.12.0..22.20.0 --routes /blog/[slug]
```

## What compiling each route costs: `next-leak dev --compile`

`next dev` compiles a route the first time it is requested, and keeps what it
compiled. This mode starts one `next dev`, requests every route once, and after
each one forces a GC and reads the memory of the process that renders. Resident
memory is the axis: Turbopack's memory is native, and the heap barely moves.

```bash
npx next-leak dev . --compile
```

Pages and route handlers are compiled in turn, each group in path order, and
each group gets its own line: `proportional` when a late route costs what an
early one did, `accelerating` when it costs more the more routes were compiled
before it. The first route of each kind is left out of the comparison (it pays
for the shared runtime), and a kind with fewer than 9 routes gets no shape. A
second request to the first route shows what a request adds once nothing is
left to compile.

On the [#98707](https://github.com/vercel/next.js/issues/98707) reproduction
(10 pages, 34 route handlers, Node 22.23):

| next | total | route handlers, early → late | shape |
| --- | --- | --- | --- |
| 16.3.0-canary.100 | +335 MB | +4.5 → +6.7 MB each | proportional |
| 16.3.5 | +4,959 MB | +86.3 → +164.2 MB each | accelerating |

It reports a shape and the numbers, not a verdict: there is no `--fail-on`, and
the load options (`--requests`, `--connections`, `--cycles`…) are rejected.
`--routes`, `--node` (one binary) and `--output` apply. The steps are written to
`compile-<timestamp>/compile.json`.

## What each edit leaves behind: `next-leak dev --edits`

A dev server recompiles on every save, and what it compiled before should go.
This mode starts one `next dev`, requests every route, then repeats n times:
append a comment to one route's source file (in turn), wait for the watcher,
request every route, force a GC and read the process that renders.

```bash
npx next-leak dev . --edits 30
```

`grows` when the second half of the edits still keeps at least 1 MB per edit
of heap plus external memory, at half the rate of the first half or more;
`flat` otherwise. Under 10 edits it gives the numbers and no shape.

On the [#100367](https://github.com/vercel/next.js/issues/100367) reproduction
(next 16.5.0-canary.17, Node 22.23, 30 edits):

| `next dev` | heap | rss | shape |
| --- | --- | --- | --- |
| default (server HMR) | +3.3 MB | +8.5 MB | flat |
| `--dev-flags no-server-fast-refresh` | +600.8 MB | +819.1 MB | grows: +26.9 MB per page edit |

The issue reports about 10 MB per edit with React's dev async-debug hook turned
off; here it is left on, as an app runs it. With the default 512 MB heap the
reload path dies at edit 17, and the report says the heap was at the limit.

The source files are edited in place and restored when the run ends, also on
Ctrl-C or when the server dies. A `kill -9` of next-leak itself leaves one
`// next-leak edit N` line at the end of each edited file. Only App Router
`page` and `route` files in `.js`, `.jsx`, `.ts` or `.tsx` are edited. Like
`--compile` it reports numbers and a shape, takes `--routes`, `--node`,
`--max-old-space` and `--output`, and writes `edits-<timestamp>/edits.json`.

## In CI: the GitHub Action

The repository is also an action. It runs next-leak on the app the job has
built, writes the result to the job summary, keeps one comment on the pull
request up to date, and fails the job when a route's verdict is in `fail-on`.

```yaml
permissions:
  contents: read
  pull-requests: write # only for the comment

steps:
  - uses: actions/checkout@v7
  - uses: actions/setup-node@v7
    with:
      node-version: 24
  - run: npm ci && npm run build # next.config: output: "standalone"
  - uses: xabierlameiro/next-leak@v0.30.0 # x-release-please-version
    with:
      args: --routes /api,/blog --ci
```

| Input | Default | What it does |
| --- | --- | --- |
| `app-dir` | `.` | Directory of the built app |
| `args` | none | Any other next-leak option, as on the command line |
| `fail-on` | `leak` | Verdicts that fail the job. Empty reports without failing |
| `only-regressions` | `true` | On a pull request compared with the base branch, fail only for routes that got worse than there, grow faster or are new. A leak the base branch already has is reported and does not fail the job |
| `comment` | `true` | Post the summary on the pull request and rewrite it on later runs. Without `pull-requests: write` (a pull request from a fork) it warns and goes on |
| `baseline` | `true` | Compare each pull request with the base branch (below) |
| `self-check` | `true` | On the default branch runs that store the baseline, run `--self-check` first: a planted leak the harness has to find on this runner. Pull request runs skip it |
| `report-artifact` | `next-leak-report` | Name of the artifact that carries `report.html`, linked from the comment. Empty uploads nothing |
| `version` | the action's | next-leak version run from npm |
| `command` | `npx next-leak@<version>` | How to run it, e.g. `pnpm exec next-leak` when it is a devDependency |

With `baseline` on, a run on the default branch (`on: push`) stores its
`run.json` in the Actions cache, and a pull request run reads the one of its
base commit, or the latest one. The comment then says, route by route, whether
the verdict is the same, worse or better than on the base branch, so an old
leak is not blamed on the pull request that happens to measure it. Trigger the
workflow on both `push` to the default branch and `pull_request`, with the
same `args` and the same Node major: a base measured on another Node, or
judged by another next-leak version, is not compared, and the comment says so
until the next run on the default branch renews it. While there is no
comparable base, `fail-on` counts every route.

Outputs: `exit-code` (next-leak's own: 2 when `fail-on` matched), `summary`
(the Markdown file) and `report` (`report.html`). A full run takes minutes per route, so name the routes
that matter with `--routes` and start from `--ci`, which keeps the `--quick`
load and measures a route twice only when the second pass can change the job's
result. On a production blog (Pages Router, three routes, 2026-12-03) that was
4 min 32 s and 3 min 57 s against 9 min 53 s and 10 min 7 s for `--quick`, with
the same three verdicts in all four runs.

## Snapshots you already have: `next-leak analyze`

When the leak only shows in production — a Kubernetes pod that gets
OOM-killed, traffic you cannot reproduce — take two heap snapshots there and
compare them here. `analyze` runs the same diff, finding selection, owner
attribution and known-cause matching as a measured run, and starts nothing.

```bash
npx next-leak analyze before.heapsnapshot after.heapsnapshot --app .
```

`--app` is the project directory of the build that is running: owners come
from the server chunks' sourcemaps in `.next/server` (a webpack build writes
them with `experimental.serverSourceMaps`), known causes from its `next`
version. The standalone output alone is not enough — it ships a handful
of the maps, not the chunks' — so keep `.next/server` from the same build (a CI
artifact works) and point `--app` at it. Without owners the findings still say
where the bytes hang.

On the [#100492](https://github.com/vercel/next.js/issues/100492)
reproduction (16.4.6), a pair taken by hand around 4,000 requests named the
same culprit as a full run, `next (default use cache handler)`, with the
`LRUCache` first.

Six measured causes are recognised by name, each only on the Next versions
where it was measured or reported: the `use cache` slab above
([#100492](https://github.com/vercel/next.js/issues/100492), 16.4 and 16.5),
the `AbortSignal.any` composites of
[#97938](https://github.com/vercel/next.js/issues/97938) (16.3.0 to 16.3.4;
Node's set of signals with listeners held 40 MB after 180 requests on 16.3.4),
the debug channels `next dev` keeps per page render
([#99983](https://github.com/vercel/next.js/issues/99983), 16.4.0 to
16.5.0-canary.17), the timeout ids the edge sandbox kept for middleware
([#95094](https://github.com/vercel/next.js/issues/95094), before 16.3.0), the
abort listener undici keeps when a proxy calls axios with an `AbortSignal`
([#84884](https://github.com/vercel/next.js/issues/84884); +17.07 MB per 1000
requests on 16.3.5 with Node 22.23) and the cache control every ISR path leaves
in a process-wide map
([#99335](https://github.com/vercel/next.js/issues/99335), 16.4.0-canary.50).
So is the request a never-settling promise given to `after()` keeps
([#98561](https://github.com/vercel/next.js/issues/98561); +1000 MB of external
memory per 1000 requests on the reproduction, which puts 1 MiB in each
request's context, on 16.4.0-canary.26, 16.5.1 and 16.6.0-canary.6).
The report prints them as `⚠ known cause` with the issue. When two match and
one holds ten times less than the other, only the larger is printed: the
smaller is what the first keeps alive.

### Taking the pair

Start the server with a signal that writes a snapshot, wait for warm-up, take
one, let traffic run, take the second:

```bash
# Dockerfile or deployment env
NODE_OPTIONS="--heapsnapshot-signal=SIGUSR2 --diagnostic-dir=/snapshots"
```

```bash
docker exec <container> sh -c 'kill -USR2 $(pidof node)'   # baseline, after warm-up
# … real traffic …
docker exec <container> sh -c 'kill -USR2 $(pidof node)'   # after
docker cp <container>:/snapshots .
```

Wait until each file stops growing before the next signal. Writing a snapshot
pauses the process and can need as much memory again as the heap holds: in a
container sized close to its heap, raise the limit first or the snapshot is
what gets it killed. For a process that dies before you can signal it,
`--heapsnapshot-near-heap-limit=2` writes snapshots as the heap approaches its
limit. Two snapshots show what grew between them, not that it keeps growing;
the second one should come after enough traffic that a leak would dominate.
Snapshots hold whatever was in the process (tokens, cookies, user data): do
not attach them to public issues.

## Why not just use…

| | What it gives you | Where it stops |
|---|---|---|
| **Chrome DevTools** | The ground truth: two snapshots and a comparison view | You reproduce the load, force the GC, pick the moments and read the retainers yourself. Doing it *correctly* is the hard part |
| **[memlab](https://github.com/facebook/memlab)** | A superb heap-analysis engine — next-leak **uses it** to parse snapshots | It is built around browser scenarios you script. It does not drive HTTP load against your routes, and it knows nothing about Next.js route manifests or your bundle's source maps |
| **[clinic.js](https://github.com/clinicjs/node-clinic)** | Broad Node performance profiling | [Its own README](https://github.com/clinicjs/node-clinic#readme) states it is no longer actively maintained |
| **`--inspect` + manual snapshots** | Full control | Same as DevTools, plus you must keep the process, the load and the snapshots in sync by hand |

What next-leak adds is not analysis — it is **the controlled experiment around
it**: a fresh process per route, warm-up before the baseline, forced GC and an
adaptive idle before every sample, an audit of whether the load it claims to
have sent actually landed, and a verdict from the curve's shape rather than
absolute sizes. Then it maps the retaining objects back to *your* source files
through the build's source maps.

## On real apps

[`docs/real-apps.md`](./docs/real-apps.md) lists runs against open-source Next.js apps
(cal.com, umami, tailwindcss.com and two blogs): one real leak found and reported upstream with a fix,
and the runs that found nothing.

## Scope and limits (read before filing issues)


- **Supported (default command):** `output: "standalone"` · Node ≥ 22 · Linux/macOS. A build with an App Router manifest, a Pages Router manifest or both is measured; a non-standalone build and Windows are rejected with a clear message (see the matrix below).

### Support matrix

What each command measures and where it is known to work. "untested" means
the code does not reject it and no measurement here covers it; "no" means the
tool refuses or cannot do it.

| Measures | App Router | Pages Router | Route handlers | ISR / `use cache` | Turbopack | webpack | Owner attribution | Node | OS | Notes |
|---|---|---|---|---|---|---|---|---|---|---|
| Server (`next-leak`) | yes | accepted (untested here) | yes | ISR routes are driven with the build's revalidate header; `use cache` measured (#97938, #100492) | yes | yes | file or package. Turbopack builds as they are; webpack builds need `experimental.serverSourceMaps` | >= 22 | Linux, macOS; Windows rejected | needs `output: "standalone"`, or `--server <file>` for a custom server |
| `next-leak dev` | yes | accepted (untested here) | yes | not driven: no build manifest, so no revalidate header | yes (#99983) | yes, with `--dev-flags webpack` | file or package, from the dev server's sourcemaps (Turbopack) or module script names (webpack) | >= 22 | Linux, macOS; Windows rejected | no build needed; samples the process `next dev` forks; `--compile` measures compile growth (#98707), `--edits` what edits leave behind (#100367) |
| `next-leak build` | n/a (samples static-generation workers) | n/a | n/a | n/a | yes (#100064, #97802) | untested | `--attribute` only, Turbopack builds only | >= 22 | Linux, macOS; Windows rejected | no standalone output needed; `experimental.workerThreads: true` rejected |

Node and OS limits come from one startup check shared by all three commands.

### Other limits

- **A 200 is not a rendered page.** When a server render throws, Next can
  still answer 200 and stream React's error fallback; the load only sees the
  status. Before warm-up, next-leak requests the route once and, if the HTML
  carries React's error marker, fails the route with the digest instead of
  measuring an error page. Found on the [#92287](https://github.com/vercel/next.js/issues/92287)
  reproduction run without the variable its data fetch needs. JSON routes are
  not checked.
- **Rewrites to another origin.** A `rewrites()` entry whose destination is an
  absolute URL is served by Next's own proxy, not by a page or a handler. It is
  listed as a route and skipped: measuring it sends the whole run's load to that
  origin, which may be somebody else's API. `--routes /proxy`, naming the
  source exactly, measures it. On the
  [#97757](https://github.com/vercel/next.js/issues/97757) reproduction (16.3.2,
  Node 22, the destination pointed at a local server) `/proxy` reads `stable`,
  +0.02 MB per 1000 requests over 40,000, while the server prints the
  `MaxListenersExceededWarning` on every response. Entries with `has` or
  `missing` conditions, or a pattern in the source, are not listed.
- **Disk.** A standalone server writes every ISR render next to the build, and
  with `{n}` every request is a new page: on the [#97938](https://github.com/vercel/next.js/issues/97938)
  slug route about 1.3 MB each, 33 GB after five runs. After each measured
  process, next-leak removes the cache entries it wrote under
  `.next/standalone/.next/server/app` and `.next/cache`. What the build
  prerendered and anything already there are kept. `next dev` persists nothing
  there, so nothing is removed.
- **Containers.** The heap cap is a ceiling only if the container lets the
  server reach it. Before measuring, next-leak reads the memory limit Node
  sees and warns when it cannot hold `--max-old-space` plus 256 MB outside the
  heap (512 MB under `next dev`, for the CLI parent), suggesting a cap that
  fits. The limit is recorded in `run.json` and in the issue draft.
- **Monorepos work unchanged.** A workspace build does not put `server.js` at
  the root of `.next/standalone`: Next keeps the app's path relative to the
  workspace root, so an app in `client/` ships its server at
  `.next/standalone/client/server.js` with `node_modules` hoisted above it.
  Point the tool at the app directory as usual — it looks there too. Do not
  flatten that tree by hand: on a pnpm workspace the moved `server.js` cannot
  resolve `next` any more, because what sits in `standalone/<app>/node_modules`
  are relative symlinks into `../../node_modules/.pnpm/`, and a level up they
  point outside the tree. An npm workspace survives the move — it puts no
  `node_modules` beside the app at all — which is why the same build can serve
  by hand and still be unmeasurable.
- **Sample values can vary per request.** `"slug": "post-{n}"` gives every
  request its own URL — the shape of bot traffic and of a cache that never
  repeats a key. `"slug": "post-{n%200}"` cycles through exactly 200 distinct
  values, revisiting them across cycles, which is the shape the reported leaks
  actually have ([#96533](https://github.com/vercel/next.js/issues/96533)
  revalidates a fixed set of posts;
  [#92287](https://github.com/vercel/next.js/issues/92287) turns on how many
  keys a cache holds at once). A value carrying both markers is rejected before
  the run starts.
- **`next-leak build <dir>`** measures the build instead of the server, and needs
  neither a previous build nor standalone output — it runs `next build` and
  samples the resident memory of each static-generation worker, which is where
  large sites run out of heap while prerendering
  ([#97464](https://github.com/vercel/next.js/issues/97464)). The verdict reads
  the workers; the whole process tree is reported next to it, with how many
  Turbopack Node.js pools it held, because compilation runs outside the workers
  ([#100064](https://github.com/vercel/next.js/issues/100064)). The report warns
  when `.next/cache/turbopack` or `.next/cache/webpack` survives from an earlier
  build, because compilation may then be served from the cache instead of
  measured (on #100064, 7,798 MB cold against 705 MB warm). Delete that
  directory alone, not the rest of `.next/cache`. If Next stops a `next build`
  or `next dev` run once to recommend a security upgrade (seen on 16.4 when the
  installed version has an advisory), next-leak reports the stop instead of a
  measurement. It does not apply
  to projects using `experimental.workerThreads: true`: a worker thread has no
  resident memory of its own to sample, and the run says so instead of
  reporting a number that would be measuring the parent.
- **Owners** come from two places. A Turbopack build keeps numeric module ids
  that its server sourcemaps turn into files. Everywhere else — webpack builds,
  both dev servers — the owner is the function nearest to the finding in its
  retainer chain: the snapshot says which script defines it and where, and the
  script's sourcemap (or, on webpack dev, the script's own name) says which
  file that is. A webpack build writes no server sourcemaps unless
  `experimental.serverSourceMaps` is on, and without them its findings name no
  file. With webpack's module concatenation the file named can be the route
  that imports the module rather than the module: on a planted leak in
  `lib/store.ts`, the webpack build named `app/api/leak/route.ts` and both dev
  servers named `lib/store.ts`.
- **`proxy.ts` / `middleware.ts`** run before every route they match, so a leak
  in one shows as the same culprit on all of those routes, and the report says
  so and names the proxy's runtime and matchers. Turbopack hoists the proxy,
  what it imports and Next's own wrapper into one scope, where the nearest
  function is Next's; there the owner is the file that declares the variable
  holding the finding, found by where that name maps in the chunk's sourcemap.
  On a planted leak in `lib/seen.ts` imported by the proxy, a Turbopack build
  (Node.js and edge runtimes) and `next dev` all named `lib/seen.ts` on every
  route. A variable minified to one letter cannot be told apart and falls back
  to the functions of its scope.
- **`next-leak dev <dir>`** measures routes on `next dev` instead of a
  standalone server, with the same ritual and options. It needs no build: routes
  come from `app/`, `src/app/`, `pages/` and `src/pages/`, and each route gets a
  fresh `next dev`. Next forks the process that renders and copies
  `NODE_OPTIONS` into it, so the instrumentation goes there and the samples come
  from that fork, never from the `next dev` command process
  ([#99983](https://github.com/vercel/next.js/issues/99983)). `--dev-flags
  webpack` measures the webpack dev server; there the heap also holds webpack's
  own compilation, which shows up among the findings.
  Compilation that grows with the number of routes
  ([#98707](https://github.com/vercel/next.js/issues/98707)) is measured by
  `--compile`, and what each edit leaves behind
  ([#100367](https://github.com/vercel/next.js/issues/100367)) by `--edits`:
  two separate modes.
- **`next-leak build <dir> --attribute`** additionally names *what* the worker
  retained, by signalling it for a pair of heap snapshots. **Opt-in, and slow
  by nature:** the signal makes the worker write its whole heap to disk, which
  on the #97464 reproduction has stalled a build for minutes at a time and
  once for an hour and a half. Use it on a reproduction you are investigating,
  not on a build you need to finish. It also covers only a low slice of the
  curve, and says which: a snapshot weighs roughly 0.4x to 0.8x the worker's
  resident size — both captures happen well below the ceiling, and the report
  states what share of the observed growth they span (19% on that
  reproduction, whose worker peaks near 4 GB).

  That ceiling is not the file's size. memlab reads `nodes`, `edges` and
  `locations` as typed arrays in chunks and only parses the rest, so what has
  to fit in a 512 MB V8 string is everything else — and on a leaking snapshot
  that is almost nothing. A 1342.9 MB capture of a leaking route parsed 2.4 MB
  of JSON and diffs fine; a 2227.5 MB one whose `strings` section alone was
  868.9 MB is refused, and the message names 869 MB rather than 2227 MB.
- **A slow snapshot is not a failed route.** `v8.writeHeapSnapshot` blocks the
  measured process until the file is on disk, so the control channel goes
  silent for as long as the write takes — and the worse the leak, the longer
  that is. The wait is judged by bytes reaching disk, not by a clock: a
  snapshot that is still growing is given as long as it needs, while five
  minutes with nothing written is treated as a wedged process and said so. If
  the final snapshot cannot be taken at all, the run keeps its verdict — the
  curve is already complete by then — and reports the missing attribution
  instead of discarding the route. Measured on the
  [#84648](https://github.com/vercel/next.js/issues/84648) reproduction, whose
  4.2 GB capture outlasted every fixed deadline worth setting.
- **Architectures:** verified on **arm64 and x64** (linux/amd64 in Docker) — same app, same parameters, same verdicts.
- **Attribution** (naming the file) needs a Turbopack build with server sourcemaps — the Next 15+ default. On webpack builds the registry is empty by design and findings degrade to `unattributed` with raw retainer chains; measurement itself does not depend on it. Note that `output: "standalone"` + `--webpack` produced a bundle that could not start at all on `16.3.0-canary.90` (missing `@swc/helpers`), independently of this tool.
- Empirically validated on Next **15.5.4, 16.0.x, 16.1.5, 16.2.x, 16.3.x, 16.4.0 to 16.4.6 and 16.5.0-canary.61** (incl. Sentry, OpenTelemetry, PPR and i18n apps), against the public reproductions attached to real issues (open and since-fixed). The 16.4 and 16.5 measurements are the rows of the table above (#100492, #100064, #99983, #97938, most recently 2026-11-23); the 15.5 to 16.3 range was validated earlier, most recently on 2026-08-17/18 (runtime path on 16.2.12 and 16.3.1-canary.18, build path on 16.2.12 and 16.3.1). The contracts it relies on are stable since Next 13–14, but older versions are untested.
- **Each measured process runs under a 512 MB heap cap** by default, so a leak
  reaches a ceiling in minutes instead of the hours a production container
  takes. An app whose legitimate working set is larger needs
  `--max-old-space`, or every route dies as an OOM that is not the app's
  fault; without the flag, a route that dies with a baseline over half the cap
  gets one more pass at 2048 MB. When a run's heap gets close to the cap, the report says so.
- Borderline routes can flip between `stable`/`leak` across runs — more cycles resolves this.
- The [#94919](https://github.com/vercel/next.js/issues/94919) reproduction ships
  a **custom Express server and deliberately no standalone output**, which this
  tool cannot measure as published. The figure above comes from the same app
  built with `output: "standalone"` — the leak is there too, but that is Next's
  server under test, not the reporter's middleware chain. Instrumenting their
  own server by hand (same `--import` bootstrap, no CLI) showed the same shape:
  post-GC heap 43 → 56 MB and arrayBuffers 0.2 → 10.7 MB over four cycles.
- The **peak-pressure** thresholds are calibrated against one reproduction measured in three regimes plus the bundled fixture, not against the ~40-route validation set the verdicts were tuned on. A peak note never changes a verdict, so the cost of a false one is noise, not a false accusation — but treat the exact thresholds as young.
- The measured app runs with its real environment: routes that call external services will call them under load. Scope with `--routes` and moderate `--requests` accordingly.

## Development

```bash
pnpm install
pnpm typecheck && pnpm test && pnpm build
pnpm pack:smoke      # release gate: installs the real tarball and measures the fixture app
pnpm test:mutation   # Stryker — slow; run before releases, weekly in CI
```

`pnpm build` also regenerates [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md)
from the build's metafile and runs `scripts/check-bundle.mjs`, which fails the
build if browser tooling ever gets back into `dist/`. Commit the regenerated
notices when a dependency changes.

CI runs typecheck, tests, build, `pnpm audit --prod` and the pack smoke on
Node 22 and 24; mutation testing runs weekly and uploads its report.

## License

MIT
