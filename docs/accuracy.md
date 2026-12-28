# How accurate the verdict is

Across ~25 healthy routes on production applications (PPR, MDX, Auth.js,
Sentry, i18n), it called none of them a leak. That is a small sample and half
of the picture. The other half is the calibration corpus
(`src/__fixtures__/corpus`): 45 recorded measurements, rejudged by the same
code on every test run. This is how they come out:

| What the route really does | Cases | `leak` | `saturating` | `pressure` | `stable` |
| --- | --- | --- | --- | --- | --- |
| Leaks | 29 | 20 | 4 | 0 | 5 |
| Fills a store that has a ceiling | 12 | 5 | 2 | 1 | 4 |
| Neither | 4 | 0 | 2 | 0 | 2 |

- **Nine leaks are not called `leak`.** All nine are one route, the slug route
  of [#97938](https://github.com/vercel/next.js/issues/97938) after its fix,
  which still keeps about 0.8 KB per new key. Five read `stable`. On one build
  (16.3.6, Node 22) nine runs gave `leak` five times and `stable` four.
- **Five bounded stores are called `leak`.** They are short runs of the
  `use cache` route of [#100492](https://github.com/vercel/next.js/issues/100492),
  whose ceiling (about 340 MB) lies beyond the requests measured. The runs that
  reach it read `saturating` or `pressure`.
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
