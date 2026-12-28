# `next-leak scan`: read the source before measuring

```bash
npx next-leak scan            # the app in the current directory
npx next-leak scan ./my-repo  # an app, or a repo with one app below it
npx next-leak scan --rules    # every rule, with the case it was measured on
```

Unlike the measuring commands, `scan` only reads files, so it also runs on Windows; paths in its output use `/` on every platform.

`scan` reads a Next.js app's source in seconds and reports **possible**
retention at `file:line` for patterns next-leak has measured in real code, with
the exact `next-leak` command that would confirm each one.

## What it does and does not do

- It does not build, start a server, open a socket, spawn a process or touch
  the network. It sends nothing anywhere and collects no telemetry.
- It parses source as text with `@babel/parser`. It never imports, requires or
  runs anything from the scanned project: not its code, not its
  `node_modules`, not `next.config.*` (which is read as text for one setting).
- A finding is a pattern, not a measurement. Each rule lists the false
  positives it is known to have. The command printed with a finding is how to
  find out.
- No finding does not rule out a problem: a clean scan only says none of the
  active rules matched. Most retention is not one of these patterns.
- It is not a linter and does not suggest style changes.

## What is scanned

A Next.js app is a directory whose `package.json` declares `next` in
`dependencies` or `devDependencies`, with an `app/`, `pages/`, `src/app/` or
`src/pages/` directory. If the directory you name is not an app and holds
exactly one below it (searched to depth 4, skipping `node_modules`, `.git`,
`.next`, `dist`, `build` and `out`), that one is scanned and named. With more
than one the scan exits 1 and lists them; pick one with `--app <path>`.

Scanned: the files under those directories, the `middleware` or `proxy` file
(`.ts`, `.js` or `.mjs`, at the app root or in `src/`), and the local modules
they import through relative paths or `compilerOptions.paths` and `baseUrl` of
`tsconfig.json` or `jsconfig.json`, including workspace packages reached through
those aliases. Those files are read as JSON with comments and never executed.
`node_modules` and `.next` are ignored, and so are `dist`, `build` and `out` next
to a `package.json` (anywhere else they are read: `app/api/build/route.ts` is a
route), and files whose first comment says `@generated`, `auto-generated` or
`This file is generated`.

A file that does not parse is listed with the parser's line and message and
the scan goes on; it does not change the exit code.

Routes are inferred from `page` and `route` files under `app/` (route groups
`(x)` and parallel `@x` segments dropped, `[param]`, `[...p]` and `[[...p]]`
kept) and from `pages/` (`index` is `/`, `_app`, `_document` and `_error` are
not routes). An import graph from those files, their layouts, `_app` and
`_document` says which routes reach a finding's file. The command is
`npx next-leak <app path> --routes <route>` with up to three routes, static
ones first. For a dynamic route it adds that sample params are needed (see
[the guide](./guide.md#options)). When no route imports the file it says so
and the command has no `--routes`.

A finding in the proxy or middleware file is reached by every route its matcher
covers. When `export const config = { matcher }` is a string or an array of
string literals, the finding names one static route of the app the matcher
covers (a prefix match after stripping `:path*` and the like); otherwise it
says the matcher could not be read.

## Rules

Active rules each have a measured case that is not synthetic.

### `perf-entries-uncleared`

- **Status:** active
- **Title:** performance.mark or performance.measure called in a function and never cleared
- **Pattern:** a call to `performance.mark` or `performance.measure` (the global
  `performance`, or the one imported from `perf_hooks` or `node:perf_hooks`)
  inside a function body, when neither that function nor anything else in the
  same module calls `performance.clearMarks` or `performance.clearMeasures`.
  Calls at module top level do not match.
- **Reason:** Node keeps mark and measure entries in the process-wide
  performance timeline until they are cleared, so a function that adds one per
  request makes the timeline grow with traffic.
- **Measured case:** cal.com at ae027bb (see the cal.com section of
  [real-apps.md](real-apps.md)). `/api/version` +0.46 MB per 1000 requests;
  `/settings/my-account/conferencing` +2.00 and `/settings/my-account/calendars`
  +1.46. After clearing the entries `/api/version` read +0.00 in 3 of 3 runs.
  Not synthetic.
- **False positives:** the entries are cleared in another module, which the
  scan does not see; the code path is disabled in production.
- **Fix:** call `performance.clearMarks(name)` and
  `performance.clearMeasures(name)` after reading the measure, or time with
  `performance.now()`.

### `axios-signal-in-proxy`

- **Status:** active
- **Title:** axios call with a signal option in the proxy or middleware file
- **Pattern:** in the proxy or middleware file only, a call on axios (the
  default import of `axios`, or an instance from `axios.create`) whose config
  object literal has a `signal` property. The same call in a route handler does
  not match. The rule is skipped, and the output says so, when `next.config`
  sets `turbopackScopeHoisting` to `false`.
- **Reason:** undici keeps an abort listener and a finalization-registry entry
  for each signal; with Turbopack scope hoisting inlining axios's signal
  composition, they hold each other.
- **Measured case:** vercel/next.js#84884. +17.07 MB per 1000 requests on Next
  16.3.5 with Node 22.23; +0.97 and flat with
  `experimental.turbopackScopeHoisting: false`. Not synthetic.
- **False positives:** the app already sets the option in a config the scan
  could not read; the app does not build with Turbopack.
- **Fix:** the measured workaround is `experimental.turbopackScopeHoisting:
  false`. Any change to the code is not measured, and the output says so.

## Candidates

Candidates are patterns that look like retention but have no real measurement
behind them, or match too much harmless code to be on by default. They are
never applied by default. `--candidates` lists their matches in a separate section, `candidates (not measured)`, which never counts
toward `--fail-on`, the exit code or the "none of the rules applies" message.

### `module-collection-only-added`

- **Status:** candidate
- **Pattern:** a Map, Set or array declared at module top level that functions
  add to (`set`, `add`, `push`, `unshift`) and nothing in the module removes
  from (`delete`, `clear`, `shift`, `pop`, `splice`, a `length` assignment).
- **Reason:** a collection that lives as long as the process and only grows
  retains what each request adds.
- **Measured case:** `apps/web/src/app/api/builder/cache.ts` of
  openstatusHQ/data-table-filters at b3a6201, in a minimal app (see
  [real-apps.md](real-apps.md#fixes-sent-upstream)). `/api/builder` +23.01 MB per
  1000 requests; +0.22 and stable with the fix merged upstream. Not synthetic.
  It stays a candidate because of the false positives below.
- **False positives:** a bounded cache with a size limit or eviction elsewhere;
  a collection filled once at startup.
- **Fix:** bound it, or key it by something that repeats.

### `interval-never-cleared`

- **Status:** candidate (pending measurement)
- **Pattern:** a `setInterval` call in a module with no `clearInterval` call.
- **Reason:** an interval keeps its callback and everything it closes over
  alive for the life of the process.
- **False positives:** one interval started once at startup.
- **Fix:** keep the handle and call `clearInterval`, or start it once.

### `listener-per-request`

- **Status:** candidate (pending measurement)
- **Pattern:** `process.on`, `process.addListener` or `addEventListener` called
  inside a function body, in a module that removes no listener. Not reported in
  `"use client"` modules or inside React effects, which do not run per request.
- **Reason:** a listener on a long-lived emitter stays with its closure until
  it is removed.
- **False positives:** a function that runs once at startup.
- **Fix:** register once at module level, or remove the listener afterwards.

### `abort-signal-per-request-proxy`

- **Status:** candidate (pending measurement)
- **Pattern:** in the proxy or middleware file, `AbortSignal.timeout`,
  `AbortSignal.any` or `new AbortController` inside a function, other than as an
  axios option.
- **Reason:** the axios case retains one abort listener per signal; whether the
  same holds for other clients is not measured.
- **False positives:** the signal is released when the request ends; not every
  client retains it.
- **Fix:** not measured. Confirm with next-leak before changing the code.

## Output

Text: each finding is `possible retention in <file>:<line> (rule <id>)`, then
why, fix, any note, and the command. Files not parsed and rules skipped are
listed after. With no findings: `none of the N active rules applies; this does
not rule out leaks`, and the command to measure the app.

## `--json`

Stdout carries one document and nothing else:

| field | meaning |
| --- | --- |
| `schemaVersion` | `1` |
| `appDir` | absolute path of the scanned app |
| `rules` | ids of the active rules that were applied |
| `findings[]` | `rule`, `file` (relative to the app), `line`, `column`, `routes[]`, `command`, optional `note` |
| `candidates[]` | same shape; present only with `--candidates` |
| `notParsed[]` | `file`, `line`, `message` |
| `skipped[]` | `rule`, `reason` |
| `elapsedMs` | scan time |
| `coveredChanged` | optional; only with `--changed`: `true` when at least one listed file is one the scan covered |

`schemaVersion` stays `1`; `coveredChanged` is optional, so older output still validates.

## Flags and exit codes

`next-leak scan [dir] [--app <path>] [--json] [--fail-on <rule ids | any>] [--rules] [--candidates] [--changed <file>] [--markdown <file>]`

- `--changed <file>`: the file holds one changed path per line (what `git diff
  --name-only` prints). Only findings in those files are kept, and the JSON
  carries `coveredChanged`. Each path is read relative to the directory you run
  in (the repository root) and relative to the app, so a monorepo app matches
  either way. `--fail-on` then looks at the kept findings only.
- `--markdown <file>`: writes the pull request section, `Static scan (not
  measured)`, to that file. The file is empty when `--changed` was given and
  none of its files is covered, so there is nothing to say.

- `0`: the scan ran, with or without findings. `--rules` also exits 0.
- `2`: only when `--fail-on` lists the rule id of a finding, or is `any`.
  Candidates never count. Only active rule ids are accepted.
- `1`: bad arguments, an unknown flag, or a project that is not a Next.js app
  (or holds several, without `--app`).
- `130`: interrupted.

## On pull requests: the Action

The Action runs the scan with `scan: true` (default `false`), only on
`pull_request` and `pull_request_target` events. It lists the files changed
between the pull request's base and head commits (`git diff --name-only`,
fetching either commit with git when the checkout lacks it) and runs
`next-leak scan --changed`. It never starts the app and uses no network beyond
git. For `pull_request_target`, check out the pull request's head, or the scan
reads the base.

- If no changed file is one the scan covers, the Action says nothing about it.
- Otherwise the comment gets a separate section, `Static scan (not measured)`,
  after the measured verdicts: `possible retention in <file>:<line> (rule <id>)`
  with the command that would confirm it. It changes no verdict, and it still
  renders when the measured run fails or produces no summary.
- A pull request from a fork gets the section in the job summary only, not in
  the comment.
- `scan-fail-on` (default empty) takes rule ids or `any`. Without it a finding
  never changes the exit code. With it, a matching finding in a changed file
  fails the job and the `exit-code` output is `2`. If the measured run already
  exited non-zero, that code is kept (1 stays 1); the scan only turns 0 into 2.
- A scan that cannot run (for example a `version` without `scan`) is a
  warning, not a failure.
