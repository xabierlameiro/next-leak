# turborepo-docs

- Repository: https://github.com/vercel/turborepo
- Commit: ccf2f18
- App directory: apps/docs
- Next.js version: 16.4.5
- Build commands: node 24.23.0; pnpm install --frozen-lockfile --filter docs... --ignore-scripts; node --experimental-strip-types scripts/collect-examples-data.ts; build of packages/turbo-types; node --experimental-strip-types scripts/copy-json-schema.ts; pnpm build. Added output: "standalone" to apps/docs/next.config.ts.
- Environment variables set for the build (dummy values): OG_IMAGE_SECRET (build only; not set when measuring)
- next-leak commit: 83dc6f4 (version 0.33.2)
- Command line run: `node dist/cli.js turborepo/apps/docs --ci --output /tmp/out_4`
- Wall time: 1025 s, exit code 0
- Date (UTC): 2026-12-09
- Notes: /usr/bin/time was not installed; wall time and exit code were taken with the shell. Measured with node 22.23.5.
