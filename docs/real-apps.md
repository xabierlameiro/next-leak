# next-leak on real apps

Runs against open-source Next.js apps, built and served as they ship. Every figure below is
measured; nothing is extrapolated. One machine: 4 cores, 16 GB, Node 22, Linux.

A run that finds nothing is listed too. Most routes of a healthy app read `saturating` with a
few hundredths of a MB per 1000 requests: the server filling its own caches, then stopping.

| App | Next | Routes measured | Result |
| --- | --- | --- | --- |
| [cal.com](#calcom) | 16.4.3 | 22 of 162, plus 13 behind a login | 1 real leak, fix proposed upstream |
| [umami](#umami) | 16.4.6 | 61 of 228, plus 28 API routes | no leak |
| [tailwindcss.com](#tailwindcsscom) | 16.2.6 | 18 of 25 | no leak |
| [tailwind-nextjs-starter-blog](#tailwind-nextjs-starter-blog) | 15.5.12 | 11 of 12 | no leak |
| [vercel/examples blog](#vercelexamples-blog) | 16.0.10 | 6 of 7 | no leak |

Routes not measured are the ones the run could not reach honestly: they redirect to a login,
need params the build does not provide, or answer with errors. The report names each one and
why.

## Fixes sent upstream

| Project | Leak | Before | After | Fix |
| --- | --- | --- | --- | --- |
| [data-table-filters](https://github.com/openstatusHQ/data-table-filters) (openstatus) | a module-level `Map` keeps every dataset sent to `/api/builder` ([#131](https://github.com/openstatusHQ/data-table-filters/issues/131)) | `leak`, +23.01 MB per 1000 requests (29.0 → 121.8 MB) | `stable`, +0.22 | **merged** on Dec 27, 2026 ([#132](https://github.com/openstatusHQ/data-table-filters/pull/132)) |
| [cal.com](#calcom) | performance marks and measures never cleared ([#30693](https://github.com/calcom/cal.diy/issues/30693)) | +0.49 to +0.52 MB per 1000 requests | +0.00 | open ([#30694](https://github.com/calcom/cal.diy/pull/30694)) |

The data-table-filters figures are next-leak runs (Dec 28, 2026, 1000 requests of 100 rows per
cycle, Next 16.2.12, Node 22.24) of a minimal app with the project's own `cache.ts` before
(`b3a6201`) and after the fix. The full site was not measured, so it is not in the table above.
The report names `src/app/api/builder/cache.ts` as the culprit. On `b3a6201`,
`next-leak scan --candidates` points at the same `Map`, line 8; with the fix it reports nothing.

## cal.com

Commit `ae027bb`, `apps/web`, Postgres with the migrations applied and no users, so no session. `--ci` (4 cycles ×
2000 requests).

22 routes measured: 7 stable, 5 saturating, 8 pressure, 2 leak. 43 failed, 30 of them because
the route redirects to `/auth/login` without a session.

**`/api/version`: a real leak.** +0.46 MB per 1000 requests, still linear after 16 cycles.
Three wrappers (`defaultResponderForAppDir`, `defaultResponder` and the tRPC
`perfMiddleware`) call `performance.mark` and `performance.measure` on every request and
never clear them, and Node keeps those entries for the life of the process. 300 requests
leave 600 marks and 300 measures behind. With the entries cleared the same route reads
+0.00 MB per 1000 requests in three runs out of three.

Reported as [calcom/cal.diy#30693](https://github.com/calcom/cal.diy/issues/30693), fix in
[calcom/cal.diy#30694](https://github.com/calcom/cal.diy/pull/30694).

**`/apps`: a false positive, fixed in next-leak.** The route ran out of a 512 MB heap after 2
cycles (270.0 → 393.4 → 422.8 MB) and was reported as a leak. Its baseline alone was over
half the limit. Since 0.29.0 such a route is measured again with a 2048 MB heap, and with 10
connections if that pass times out: `stable`, +0.00 MB per 1000 requests
(301.7 → 550.9 → 716.1 → 553.1 → 396.5 MB).

**Behind a login.** A second pass with the seed data and a session cookie in
`next-leak.config.json`, over `/availability`, `/event-types`, `/settings/developer`,
`/settings/my-account` and `/settings/security`. These pages answer 18 to 31 requests a
second, so every one of them timed out at 100 connections and was measured with 10.

13 routes measured: 9 saturating, 2 pressure, 2 leak.

- The two leaks are the one above, reached through a page:
  `/settings/my-account/conferencing` at +2.00 MB per 1000 requests
  (299.0 → 280.9 → 286.2 → 289.9 → 292.9 MB) and `/settings/my-account/calendars` at +1.46
  (317.9 → 296.3 → 300.4 → 303.0 → 305.1 MB). In both, what grew is Node's mark and measure
  buffers.
- 5 of the 13 ran out of the 512 MB heap first and were measured with 2048 MB.
  `/event-types`: saturating, 315.2 → 384.7 → 387.8 → 389.2 → 389.4 MB.
- Not measured: `/settings/my-account/general` and `/settings/developer/webhooks/new` ran
  out of heap at 512 MB and timed out at 2048 MB; `/settings/my-account/profile` renders
  its error fallback; 5 dynamic routes need params.

## umami

Commit `71b7be5`, Postgres. `--ci`.

- App routes: 61 of 228 measured. 59 saturating (+0.26 to +0.56 MB per 1000 requests),
  2 stable.
- API routes under `/api/websites/[websiteId]`: 28 of 41 measured, all saturating along the
  same curve (about +0.38 MB per 1000 requests, ending near 116 MB).

No leak. The API routes sharing one curve is the server's own caches, one finding rather
than 28.

## tailwindcss.com

Commit `7f92c22`. Defaults (4 cycles × 5000 requests, 8 where a route was measured again).

18 of 25 routes measured: 16 saturating, 1 pressure, 1 inconclusive.

- Static pages settle near 36 MB at +0.01 to +0.03 MB per 1000 requests.
- `/`: pressure, +0.03 MB per 1000 requests (72.3 → 76.5 MB over 8 cycles).
- `/docs/[slug]`: saturating, +0.15 MB per 1000 requests
  (115.2 → 121.4 → 123.1 → 123.5 → 123.7 MB).
- `/docs/installation/framework-guides/[...slug]`: inconclusive, +0.14 MB per 1000 requests
  over 4 uneven cycles (105.1 → 109.3 → 109.9 → 110.1 → 111.4 MB). Every request asked an
  ISR route for a page it had never cached, so storing them is part of that number.
- Not measured: `/api/og` (5000 of 5000 requests timed out), `/feeds/[format]` (reads
  `src/blog` at request time, which the standalone output does not carry), two routes that
  render the 404 page without sample params, one that needs params, one redirect, one
  static asset.

## tailwind-nextjs-starter-blog

Commit `b45bef6`. Defaults.

11 of 12 routes measured: 9 saturating (+0.02 to +0.06 MB per 1000 requests), 2 stable.
`/api/newsletter` answers non-2xx without a provider configured. No leak.

## vercel/examples blog

Commit `687afb4`, `solutions/blog`. Defaults.

6 of 7 routes measured, all saturating (+0.01 to +0.04 MB per 1000 requests).
`/blog/[slug]` is skipped: the build prerenders a 404 for every path of that route. No leak.

## Ten apps under the 30 minute budget

Each app was built as it ships and run once with `--ci`: the default 30 minute budget, no
config file, 4 cores. The next-leak commit is the one each run's README names, and the runs
are from 2026-12-09 and 2026-12-10. Five runs (leerob-site, react-dev, turborepo-docs,
lobe-chat, ai-chatbot) used commits from before the budget changes listed under `What these
runs changed in the tool`. Verdicts are those of
the measured routes in `run.json`.

| App (app commit, next-leak commit) | Discovered | Measured | Not selected | Skipped | Failed | Wall time | Verdicts |
| --- | --- | --- | --- | --- | --- | --- | --- |
| [mui-docs](reports/real-apps/mui-docs/) (`fe97453`, `399124d`) | 522 | 30 | 492 | 0 | 0 | 1776 s | 16 saturating, 8 pressure, 6 stable |
| [supabase-www](reports/real-apps/supabase-www/) (`4af253c`, `399124d`) | 134 | 10 | 82 | 37 | 5 | 2074 s | 5 saturating, 3 stable, 2 inconclusive |
| [leerob-site](reports/real-apps/leerob-site/) (`c9893c6`, `83dc6f4`) | 5 | 5 | 0 | 0 | 0 | 225 s | 5 stable |
| [react-dev](reports/real-apps/react-dev/) (`3d9862b`, `83dc6f4`) | 5 | 4 | 0 | 1 | 0 | 528 s | 3 stable, 1 saturating |
| [nodejs-org](reports/real-apps/nodejs-org/) (`7ccee39`, `3e817de`) | 9 | 8 | 0 | 1 | 0 | 2087 s | 3 stable, 3 saturating, 2 pressure |
| [turborepo-docs](reports/real-apps/turborepo-docs/) (`ccf2f18`, `83dc6f4`) | 30 | 10 | 0 | 9 | 11 | 1025 s | 5 stable, 5 saturating |
| [chakra-www](reports/real-apps/chakra-www/) (`22b76fa`, `3e817de`) | 32 | 22 | 4 | 6 | 0 | 1686 s | 9 stable, 13 saturating |
| [heroui-docs](reports/real-apps/heroui-docs/) (`6c75c9c`, `3e817de`) | 49 | 26 | 11 | 12 | 0 | 1811 s | 26 pressure |
| [lobe-chat](reports/real-apps/lobe-chat/) (`e4ff09288a`, `d425c96`) | 57 | 0 | 0 | 23 | 34 | 16 s | none |
| [ai-chatbot](reports/real-apps/ai-chatbot/) (`a8989b5`, `d425c96`) | 19 | 0 | 0 | 18 | 1 | 3 s | none |

**mui-docs.** 30 of 522 routes were measured and the other 492 are `not-selected`, all of
them static pages: the next route needed about 59 s and only 40 s of the budget were left.
The run ended in 1776 s with exit code 0.

**supabase-www.** 8 routes that run code per request were not selected: `/contribute` and
`/partners` would take about 134 min at 1.0 req/s, `/blog/[slug]` about 71 min at 1.9 req/s,
`/careers` about 11 min at 12.5 req/s. 74 static pages were not selected either, with 4 min
left and kept for repetitions. `/go/[slug]` and `/go/[...slug]` are reported `inconclusive`,
unconfirmed: the first pass could not call them and the re-measurement did not fit in the budget. Two dynamic routes were measured at
a `slug` taken from `/blog/[slug]`.

**leerob-site.** All 5 routes were measured and read `stable`, in 225 s.

**react-dev.** 4 of 5 routes were measured. `/errors/[errorCode]` was measured at `/errors/0`
and read `saturating`, resolved at 8 cycles. `/api/md/[...path]` is skipped for lack of
sample params.

**nodejs-org.** 8 of 9 routes were measured, three of them after the others: `/[locale]/blog/[...path]`,
`/[locale]` and `/[locale]/[...path]`. `/[locale]` was measured at `/en`, from the `locale` param of
`/[locale]/feed/[feed]`, and `/[locale]/[...path]` at `/en/download/alpha`, from `sitemap.xml`.
`/[locale]/download/archive/[version]` is skipped for lack of sample params.

**turborepo-docs.** 10 routes were measured, 5 saturating and 5 stable. 11 failed: 9 `/[lang]`
routes answer 200 but a server component threw and Next served the error fallback, one answers 500
and `/feed.xml` failed 200 of 200 requests.
5 of the measured routes were requested at `/cn/...`, with `lang` taken from `/[lang]`.

**chakra-www.** `/blog/[slug]` (13.3 req/s, about 11 min), `/docs/[...slug]` (5.1 req/s, about
26 min), `/og` (2.6 req/s, about 51 min) and `/playground` (13.8 req/s, about 10 min) were put
after the other routes. With 7 min of the budget left none fit, and all four are `not-selected`.

**heroui-docs.** `/[lang]/docs/[[...slug]]` ran out of heap at 512 MB before any sample, and
its pass at 2048 MB would take about 11 min at 13.3 req/s, so it is `not-selected` with 16 s
left. 5 more `llms` text routes are `not-selected` at between 0.7 and 4.5 req/s. All 26 routes
measured read `pressure`.

**lobe-chat.** No route answers 2xx: preflight found 0 of 34 routes answering, all 34 answer
500 because the app needs an environment variable or a service this run did not have. The 23
dynamic routes have no sample params. The run ended in 16 s with exit code 1.

**ai-chatbot.** No route answers 2xx. 13 of 14 routes redirect (307) to `/api/auth/guest`,
which answers 500 itself, so nothing is measured. The run ended in 3 s with exit code 1.

## What these runs say about the leaks people report

15 apps were measured across the two tables above, and one of them leaked in its own code:
cal.com, where performance marks and measures are never cleared. Every issue in
[verified.md](verified.md) is a cause in the framework or a library, tied to a window of
Next versions, and several only show under `next dev` or `next build`.

Most of the apps that could be measured without services are documentation sites, and their
routes are static. On mui-docs, 492 of 522 routes were not selected, all of them static
pages.

A route whose memory rises and then stays there reads `saturating` or `pressure`, not
`leak`. On heroui-docs all 26 measured routes read `pressure`. [Peak pressure: `stable` is
not the same as safe](./guide.md#peak-pressure-stable-is-not-the-same-as-safe) says what
that means.

Some causes need more than these runs ask for. [#100492](https://github.com/vercel/next.js/issues/100492)
showed past the cache budget, with 48,000 distinct URLs. A run that requests a few URLs per
route does not get there.

Since this change every run lists the known causes in range of the app's Next version.

## What these runs changed in the tool

- A route whose baseline is already over half the heap limit is measured again with more
  heap instead of being reported as a leak (0.29.0).
- The same holds when the route only gets far enough to run out of heap on its slower,
  10-connection pass.
- When the larger-heap pass cannot measure either, the route is reported as not measured
  rather than as a leak: cal.com's `/settings/my-account/general` and
  `/settings/developer/webhooks/new` read `leak` before this.
- A build environment that sets `VERCEL=1` changes what Next emits: the vercel/examples blog
  went from 1 discovered route to 7 without it, tailwindcss.com from 4 to 25. Build the app
  the way it is deployed.
- A route whose first pass would take over a fifth of the budget (6 min of 30) is put after
  the other routes and measured then only if it fits in the time left. Otherwise it is
  reported `not-selected` with its rate and projected time.
- That check is made 20 s into a slow warm-up, after 10 answered requests, not at its end.
- One static page is measured first for each kind of route (page, route handler), instead of
  one for each first path segment.
- The share of the budget kept for repetitions stops only the rest of the static pages. Routes
  that run code per request, and the first static page of each kind, are measured while
  their first pass fits in the time left.
- A route that runs out of heap before its first cycle ends is reported as not measured, not
  as a leak. Its pass with the larger heap follows the same budget rule as any first pass.
