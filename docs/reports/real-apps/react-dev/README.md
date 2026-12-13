# react-dev

- Repository: https://github.com/reactjs/react.dev
- Commit: 3d9862b
- App directory: repository root (Pages Router)
- Next.js version: 15.1.12
- Build commands: node 22.23.5; yarn install --frozen-lockfile --ignore-engines; node scripts/buildRscWorker.mjs; npx next build. Added output: 'standalone' to next.config.js. The scripts downloadFonts.mjs and generateOgImages.mjs of the repo build script were not run. yarn run was bypassed because package.json requires node >=24 and the machine has 22.23.5.
- Environment variables set for the build (dummy values): none
- next-leak commit: 83dc6f4 (version 0.33.2)
- Command line run: `node dist/cli.js react.dev --ci --output /tmp/out_2`
- Wall time: 528 s, exit code 0
- Date (UTC): 2026-12-09
- Notes: /usr/bin/time was not installed; wall time and exit code were taken with the shell.
