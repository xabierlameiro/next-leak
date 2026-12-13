# mui docs, budgeted run

- Repo: https://github.com/mui/material-ui
- Commit: fe97453178fe86b41eb9cebdf45f83bf2283654f (shallow fetch of master, depth 300, then checkout)
- App directory: docs
- Next version: 16.5.0
- Install: `pnpm install --frozen-lockfile` (pnpm 10.28.2 via corepack, Node 22.23.5)
- Build: in `docs`, `NODE_ENV=production NODE_OPTIONS=--max_old_space_size=8192 pnpm exec next build`. The repo's own `pnpm build` also runs `build-sw` and `link-check`; those were not run.
- Local changes to the clone: in `docs/next.config.ts`, `output: 'export'` (production branch) changed to `output: 'standalone'`. The config sets `distDir: 'export'`, so the standalone build is in `docs/export`; a symlink `docs/.next` -> `export` was created because next-leak looks for `.next`.
- Dummy env names: none.
- next-leak commit: 399124d (main, version 0.33.2)
- Command: `cd docs && node /path/to/next-leak/dist/cli.js . --ci --output <dir>` (default budget, no config file, no --routes)
- Date (UTC): 2026-12-10, started 01:42
- Wall time: 1776 s, exit code 0 (measured by a shell wrapper; `/usr/bin/time` is not installed on the machine)
- Result: 522 routes discovered; 30 measured (16 saturating, 8 pressure, 6 stable), 492 not selected (budget). Files: `run.json`, `output.txt`.
