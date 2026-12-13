# leerob-site

- Repository: https://github.com/leerob/site
- Commit: c9893c6
- App directory: repository root
- Next.js version: 16.4.1
- Build commands: node 22.23.5; pnpm install --frozen-lockfile; pnpm build (next build --turbopack). Added output: "standalone" to next.config.ts.
- Environment variables set for the build (dummy values): none
- next-leak commit: 83dc6f4 (version 0.33.2)
- Command line run: `node dist/cli.js leerob --ci --output /tmp/out_1`
- Wall time: 225 s, exit code 0
- Date (UTC): 2026-12-09
- Notes: /usr/bin/time was not installed; wall time and exit code were taken with the shell. POSTGRES_URL was left unset: with a dummy value the build tried to connect to a database and failed.
