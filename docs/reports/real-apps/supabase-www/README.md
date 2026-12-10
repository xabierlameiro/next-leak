# supabase www

- Repo: https://github.com/supabase/supabase
- Commit: 4af253c447fab8d338a25ea399c4398364ac3052 (shallow fetch of master, depth 300, then checkout)
- App directory: apps/www
- Next version: 16.4.6
- Install: `pnpm install --frozen-lockfile --config.engine-strict=false` (pnpm 12.21.0, Node 22.23.5)
- Content step: `pnpm run content:build:core` in `apps/www`, all `VERCEL*` variables unset.
- Build command: `NODE_OPTIONS=--max_old_space_size=8192 pnpm exec next build --webpack` in `apps/www`, all `VERCEL*` variables unset. Exit code 0, 405 s.
- Local change to the clone: `output: 'standalone',` added inside `const nextConfig = {` in `apps/www/next.config.mjs`.
- Dummy env names set (URLs `http://localhost:54321`, keys the string `placeholder-key`): NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_MISC_USE_URL, NEXT_PUBLIC_EXAMPLES_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_CONTRIBUTE_URL, NEXT_PUBLIC_SURVEY_SUPABASE_URL, NEXT_PUBLIC_MARKETPLACE_URL, NEXT_PUBLIC_MARKETPLACE_API_URL, SUPABASE_URL, SURVEY_DB_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY, NEXT_PUBLIC_MISC_USE_ANON_KEY, NEXT_PUBLIC_EXAMPLES_SUPABASE_ANON_KEY, NEXT_PUBLIC_SUPABASE_CONTRIBUTE_PUBLISHABLE_KEY, NEXT_PUBLIC_SURVEY_SUPABASE_ANON_KEY, NEXT_PUBLIC_MARKETPLACE_PUBLISHABLE_KEY, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY, LIVE_SUPABASE_COM_SERVICE_ROLE_KEY, SURVEY_DB_KEY, SUPABASE_SECRET_KEY.
- next-leak commit: 399124d (main)
- Command run, from `apps/www`: `node <next-leak>/dist/cli.js . --ci --output <dir>` (no config file, no --routes, `VERCEL*` unset, dummy env set)
- Date (UTC): 2026-12-10, started 01:07
- Wall time: 2074 s. Exit code: 0.
- Result: 134 routes discovered; 10 measured, 5 failed, 37 skipped, 82 not selected (8 per-request routes too slow for the budget, 74 static members). Files: `run.json`, `output.txt`.
