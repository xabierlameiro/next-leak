# <img src="https://raw.githubusercontent.com/xabierlameiro/next-leak/main/docs/logo.svg" width="36" height="36" align="top" alt=""> next-leak

[![npm](https://img.shields.io/npm/v/next-leak.svg)](https://www.npmjs.com/package/next-leak)
[![CI](https://github.com/xabierlameiro/next-leak/actions/workflows/ci.yml/badge.svg)](https://github.com/xabierlameiro/next-leak/actions/workflows/ci.yml)
[![node](https://img.shields.io/node/v/next-leak.svg)](https://nodejs.org)
[![license](https://img.shields.io/npm/l/next-leak.svg)](./LICENSE) [![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/xabierlameiro/next-leak/badge)](https://scorecard.dev/viewer/?uri=github.com/xabierlameiro/next-leak) [![OpenSSF Best Practices](https://www.bestpractices.dev/projects/17528/badge)](https://www.bestpractices.dev/projects/17528)

> Find out whether your self-hosted Next.js app leaks memory — on which route, how fast, and whose fault it is.

Your server's memory climbs until the pod is `OOMKilled` (exit 137) or Node dies
with `JavaScript heap out of memory`, and the restart wipes the evidence. Every
report of this ends with *"please send heap snapshots taken after a forced GC"*.
next-leak runs that measurement for you, route by route, and answers with
evidence a maintainer would accept.

<img src="https://raw.githubusercontent.com/xabierlameiro/next-leak/main/docs/report-example.png" alt="next-leak HTML report: two stable routes and one leaking at +471 MB per 1000 requests, attributed to lib/sink.ts" width="720">

One of four answers:

1. **No leak.** The spike drains when traffic stops. This is the most common case.
2. **Filling up, not leaking.** A bounded cache growing towards its ceiling.
3. **A leak in your code or a dependency**, named down to the source file when the build has source maps.
4. **A leak in Next.js itself**, matched against known issues and the release that fixed them, with an issue draft.

## Quickstart

Linux or macOS ([Windows: WSL2 or a container](./docs/windows.md)) · Node ≥ 22 ·
zero runtime dependencies, no telemetry.

```bash
# 1. Ten seconds, nothing built or started: point at likely leaks in your source
npx next-leak scan

# 2. Build with output: "standalone" in next.config, then measure
next build
npx next-leak . --quick --routes /api/orders
```

`--routes` takes the routes `scan` pointed at, or the ones you suspect. Without
it, every route is measured: on a five-route app (Next 16.4.6, 4 cores) that took
10.5 minutes with `--quick` and 19 to 20 without it. Cannot change `next.config`? `NEXT_PRIVATE_STANDALONE=1 next build`
gives the same output.

Routes behind a login need the session header in `next-leak.config.json`, in the
app dir. It is sent with every request:

```json
{ "headers": { "cookie": "session=<a valid session>" } }
```

## Before measuring: `next-leak scan`

`npx next-leak scan` reads your source and points at `file:line` where a pattern
next-leak has already measured leaking in real code appears, with the command
that would confirm it. It builds and starts nothing, sends nothing and collects
no telemetry. A finding is a possibility, not a verdict. Rules and flags:
[docs/scan.md](./docs/scan.md).

## In CI: fail the pull request that adds a leak

The repository is also a GitHub Action. It measures the app the job built,
keeps one comment on the pull request up to date, compares each route with the
base branch, and fails the job when a route gets worse.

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
  - uses: xabierlameiro/next-leak@v0.38.5 # x-release-please-version
    with:
      args: --routes /api,/blog --ci
```

<img src="https://raw.githubusercontent.com/xabierlameiro/next-leak/main/docs/pr-comment.png" alt="Pull request comment from the next-leak action: 2 of 3 routes leak, and the route / is marked worse, was stable (next-leak 0.22)" width="640">

Inputs, the base-branch comparison and a weekly full run:
[docs/guide.md](./docs/guide.md#in-ci-the-github-action).

## Options

| Flag | What it does |
|---|---|
| `--routes <list>` | Only these routes: comma-separated templates or prefixes, e.g. `/api,/blog/[slug]` |
| `--quick` | 2000 requests × 4 cycles: a shorter run, less sensitive to slow leaks |
| `--ci` | The `--quick` load, re-measuring only where it can change the exit code |
| `--fail-on <verdicts>` | Exit 2 when a route's verdict is one of them, e.g. `leak` |
| `--output <dir>` | Where runs are written (default `<app>/.next-leak`) |

Every flag: [docs/options.md](./docs/options.md).

## More

- **Doesn't forcing a GC hide leaks?** Each cycle is sampled before and after
  the collection, heap, `external`/`arrayBuffers` and RSS are judged separately,
  and memory a GC takes back but a long-running server may not is flagged
  (`unreclaimed`, `pressure`):
  [docs/guide.md](./docs/guide.md#memory-a-gc-reclaims-that-production-never-reclaims).
- **Only happens in production?** `next-leak analyze` diffs two heap snapshots
  taken there: [docs/production.md](./docs/production.md).
- **Only in `next dev`, or `next build` runs out of memory?** `next-leak dev .`
  and `next-leak build .`: [docs/guide.md](./docs/guide.md).
- **Which Next.js release broke it?** `next-leak bisect`:
  [docs/guide.md](./docs/guide.md#which-version-broke-it-next-leak-bisect).
- **How it measures, how to read each verdict, and the limits:**
  [docs/guide.md](./docs/guide.md).
- **Does it work?**
  - [docs/verified.md](./docs/verified.md): real Next.js issues it reproduced.
  - [docs/accuracy.md](./docs/accuracy.md): how often the verdict is right and where it missed.
  - [docs/real-apps.md](./docs/real-apps.md): runs on open-source apps (cal.com, umami, tailwindcss.com).
  - [Fixes sent upstream](./docs/real-apps.md#fixes-sent-upstream): a leak in openstatus's data-table-filters, fixed and merged.
- [How the measurement works](https://xabierlameiro.com/blog/nextjs/measure-nextjs-memory-leak) ·
  [Site](https://xabierlameiro.com/next-leak)

## Stability

next-leak is pre-1.0. Command and flag names, exit codes (0, 1, 2, 130) and the
fields of `run.json` change only with a `BREAKING CHANGE` entry in the
changelog. The thresholds behind a verdict can change in any release, so pin
the version in CI. What 1.0 requires is in [docs/guide.md](./docs/guide.md#stability).

## Development

```bash
pnpm install
pnpm typecheck && pnpm test && pnpm build
pnpm pack:smoke      # release gate: installs the real tarball and measures the fixture app
pnpm test:mutation   # Stryker; slow, weekly in CI
```

`pnpm build` also regenerates [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md).
Commit it when a dependency changes.

## License

MIT
