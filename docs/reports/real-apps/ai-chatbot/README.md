# ai-chatbot

- Repository: https://github.com/vercel/ai-chatbot
- Commit: a8989b5
- App directory: .
- Next version: 16.2.10
- Build commands: pnpm install --frozen-lockfile; pnpm exec next build (the repo script "build" runs a database migration first, which needs Postgres, and was not run)
- Environment names set to dummy values: AUTH_SECRET, POSTGRES_URL
- next-leak commit: d425c96
- Command run: `node dist/cli.js /tmp/apps/chatbot --ci --output /tmp/out-chatbot`
- Date (UTC): 2026-12-09
- Wall time: 3 s, exit code 1 (taken from the shell clock; /usr/bin/time is not installed here)
- Files: run.json (as written by the tool), output.txt (console output)
- Local change: output: "standalone" added to next.config.ts
