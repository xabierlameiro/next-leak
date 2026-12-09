# heroui-docs

- Repository: https://github.com/heroui-inc/heroui
- Commit: 6c75c9c
- App directory: apps/docs
- Next version: 16.4.6
- Build commands: pnpm install --frozen-lockfile; pnpm build (apps/docs); the build printed an upgrade recommendation and exited 1 after writing the standalone output, twice; the output was used as written
- Environment names set to dummy values: NEXT_PUBLIC_CDN_URL
- next-leak commit: d425c96
- Command run: `node dist/cli.js /tmp/apps/heroui/apps/docs --ci --output /tmp/out-heroui`
- Date (UTC): 2026-12-09
- Wall time: 1494 s, exit code 0 (taken from the shell clock; /usr/bin/time is not installed here)
- Files: run.json (as written by the tool), output.txt (console output)
- Local change: output: "standalone" added to apps/docs/next.config.ts
