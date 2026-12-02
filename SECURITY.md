# Security Policy

next-leak runs your app locally and sends nothing about it anywhere: no
telemetry. Measuring (`next-leak <dir>`, `next-leak dev`, `next-leak build`)
makes no network request beyond the load it generates against 127.0.0.1; a test
follows the imports of those commands and fails if one ever reaches a module
that leaves the machine.

`next-leak bisect` is the one command that goes online, and it says so before
its first request:

| Host | When | What it sends |
| --- | --- | --- |
| `registry.npmjs.org` | `bisect --next` | a GET for `next`'s version list; the app's package manager then installs each version from its own registry, as `pnpm install` would |
| `api.github.com` | `bisect --next`, unless `--no-github` | a GET for the compare view between two `vercel/next.js` tags; `GITHUB_TOKEN`, when set, goes in its `Authorization` header and nowhere else |
| `nodejs.org` | `bisect --node-range` | GETs for the release list, each release's archive and its `SHASUMS256.txt`; an archive that does not match its checksum is not unpacked |

None of these requests carries anything from your app: no routes, code,
measurements or paths.

Heap snapshots can contain values from your application's memory (tokens,
user data present in the process at capture time). Treat `.next-leak/`
output directories as sensitive and do not attach raw snapshots to public
issues — `run.json` is enough. A run deletes the snapshots of `stable` and
`pressure` routes when it ends (nothing diffs them; `--keep-snapshots` keeps
them), says where the others are, and `--keep-runs <n>` removes older runs.

## The control channel

While a route is measured, next-leak loads a small HTTP server into your
app's process through `--import`. It is how the run forces collection, reads
memory and asks for heap snapshots.

- **It listens on `127.0.0.1`**, on a port the operating system picks, and it
  lives as long as the measured process does.
- **Every request must carry a token.** next-leak generates one for each
  process it launches (32 random bytes), hands it over in the environment as
  `NEXT_LEAK_TOKEN`, and never writes it to disk. A request without it gets a
  403 before anything runs.
- **Loopback alone is not enough**, which is why the token exists. It keeps
  other machines out, but any local process can reach the port, and so can a
  web page open in a browser on the same machine.
- **What the token does not cover**: the measured app and anything it starts
  can read it, and on most systems so can another process running as the same
  user. It separates the run from other users and from the browser, not from
  code already running as you.
- **What the channel can do**: force a collection, report memory figures
  along with the process's `argv` and working directory, and write a heap
  snapshot into the run's own directory. It cannot read files, run code, write
  anywhere else or send a snapshot's content back.
- `next-leak build` does not use it. It reads the process table and signals
  the worker instead.

## What scanners flag, and where it lives

Socket and similar scanners report what the package can do. Each of these is
the tool's job, and each is used in the files listed and nowhere else. A test
(`src/security-declarations.test.ts`) fails when the code reads an environment
variable or names an external host that this section does not.

| Capability | Why | Where |
| --- | --- | --- |
| **Debug access**: `--expose-gc`, `v8.writeHeapSnapshot`, heap statistics | forcing a collection before every sample and capturing the snapshots a diff names the retainer from | `src/control-server.ts`, `src/control-client.ts`, `src/guards.ts`, `src/launcher.ts`, `src/issue-report.ts` |
| **Code injection**: `--import` into the measured process | loading the control channel into your app's process, appended to the `NODE_OPTIONS` you already have | `src/bootstrap.ts`, `src/launcher.ts`, `src/ritual.ts`, `src/node-binaries.ts` |
| **Child processes** | starting your server, `next dev` or `next build`; `node --version` on a `--node` binary; re-running the CLI with heap headroom; in a bisect, the app's package manager, `next build` and `tar` to unpack a Node release; reading the process tree to sample a build | `src/launcher.ts`, `src/build-run.ts`, `src/cli.ts`, `src/node-binaries.ts`, `src/process-tree.ts`, `src/bisect-workspace.ts`, `src/node-dist.ts` |
| **Environment variables** | read by name: `NODE_OPTIONS` (kept, with the `--import` added), `NEXT_LEAK_DIR` and `NEXT_LEAK_TOKEN` (handed to the measured process for the control channel), `NEXT_LEAK_WITH_HEADROOM` (marks the re-run with heap headroom), `PORT` and `HOSTNAME` (the self-check's own server), `GITHUB_TOKEN` (bisect, api.github.com only), `XDG_CACHE_HOME` (where downloaded Node releases are kept). Your app, its build and its package manager get your environment, as they would when you run them yourself | `src/bootstrap.ts`, `src/launcher.ts`, `src/cli.ts`, `src/self-check.ts`, `src/candidate-prs.ts`, `src/node-dist.ts`, `src/build-run.ts`, `src/bisect-workspace.ts` |
| **Network** | the load against `127.0.0.1`; `registry.npmjs.org`, `api.github.com` and `nodejs.org` from `bisect` only (table above) | `src/load.ts`, `src/launcher.ts`, `src/next-versions.ts`, `src/candidate-prs.ts`, `src/node-dist.ts` |
| **URL strings** | `127.0.0.1` for the load and the control channel; the three hosts above; `github.com` links to issues, pull requests and compare views printed in reports and issue drafts, never requested; `raw.githubusercontent.com` for the logo in the Markdown summary, loaded by whoever renders it, never by next-leak | throughout `src/` |
| **Files written** | the run directory (`.next-leak/` by default) with snapshots and reports; bisect workspaces under it; downloaded Node releases under `~/.cache/next-leak/node`; it deletes only the ISR cache entries its own load wrote | `src/runner.ts`, `src/bisect-workspace.ts`, `src/node-dist.ts`, `src/isr-cleanup.ts` |

Socket's *dependency* alerts are about the two runtime dependencies, not
next-leak's own code:

- **`zod`, "AI-detected code anomaly" (×3, `v4/core/doc.js`)**: zod compiles a
  fast validator for each object schema with `new Function`. The generated
  source comes from the schema's keys, which are fixed in next-leak's code,
  never from the data validated. next-leak sets `z.config({ jitless: true })`
  before any schema exists (`src/zod-jitless.ts`, imported first by each entry
  point), so that path never runs; `src/zod-jitless.test.ts` fails if defining
  or parsing a schema reaches the `Function` constructor.
- **`semver`, URL strings and environment variable access**: the `semver.org`
  link in its sources and `NODE_DEBUG`, read by its debug logger.

## Supply chain

What an installed copy of next-leak can and cannot do is deliberately
narrow, and most of it is verifiable from the outside:

- **Two runtime dependencies** (`semver`, `zod`). Everything else ships
  pre-bundled in `dist/` — see below for why.
- **The bundle exists to keep Chrome off your machine.** next-leak uses
  memlab's heap-snapshot parser. Installing the memlab family normally
  drags in puppeteer and xvfb — a full headless-browser download this tool
  never uses. Instead, the parser is bundled at build time and `puppeteer`,
  `puppeteer-core` and `xvfb` are aliased to a stub
  (`src/stubs/browser-stub.cjs`) that throws loudly if anything ever
  reaches it: the published package cannot launch or download a browser,
  by construction.
- **autocannon is bundled too**, to keep the install small: its dependency
  tree is several dozen packages that consumers would otherwise download
  for one load generator.
- **Security scanners will flag this package, and the flags are expected**:
  it takes heap snapshots, forces GC through V8 debug APIs, injects
  instrumentation into the measured app via `--import`, and spawns child
  processes. That is the product's function, not a payload; the section
  above says where each of them lives.
- **The stub is tested, not asserted.** `scripts/check-bundle.mjs` runs on
  every build and again against the *installed* tarball in `pack:smoke`: it
  fails if the stub is missing from the bundle (the alias stopped matching),
  if a bare `require("puppeteer")` survived, if strings unique to real
  browser tooling appear, or if the bundle grows past a size ceiling. A
  memlab upgrade that reintroduces Chrome breaks the build instead of
  shipping.
- **Licences travel with the bundle**: [THIRD-PARTY-NOTICES.md](./THIRD-PARTY-NOTICES.md)
  reproduces the licence of every package inlined into `dist/` — 88 of them,
  since the transitive trees come along too. It is generated from the build's
  own metafile, and the build fails if a bundled package's terms cannot be
  determined.
- **Verify instead of trusting**: `dist/` is reproducible from source with
  `pnpm build`, and `pnpm pack:smoke` installs the real tarball in
  isolation and measures a fixture app — the gate every release must pass.

## Reporting

To report a vulnerability, email xabier.lameiro@gmail.com. You will get a
response within 72 hours.
