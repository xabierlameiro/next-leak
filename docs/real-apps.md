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
