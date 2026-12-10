# nodejs-org

- Repository: https://github.com/nodejs/nodejs.org
- Commit: 7ccee39
- App directory: apps/site
- Next.js version: 16.4.6
- Build commands: node 24.23.0 (npm package node@24); pnpm install --frozen-lockfile; pnpm turbo run build --filter=@node-core/website^...; pnpm build:blog-data; pnpm build (in apps/site). Changed output in apps/site/next.config.mjs from undefined to 'standalone' when static export is off.
- Environment variables set for the build (dummy values): none
- next-leak commit: 3e817de
- Command line run: `node dist/cli.js nodejs.org/apps/site --ci --output /tmp/out_3`
- Wall time: 2087 s, exit code 0 (taken from the shell clock; /usr/bin/time is not installed here)
- Date (UTC): 2026-12-10
- Notes: /usr/bin/time was not installed; wall time and exit code were taken with the shell. Measured with node 22.23.5.
