# supabase www, not measured

- Repo: https://github.com/supabase/supabase
- Commit: 4af253c447fab8d338a25ea399c4398364ac3052 (shallow fetch of master, depth 300, then checkout)
- App directory: apps/www
- Next version: 16.4.6
- Install: `pnpm install --frozen-lockfile --config.engine-strict=false` (pnpm 12.21.0, Node 22.23.5; the repo asks for Node 26.x)
- Local change to the clone: `output: 'standalone'` added to `apps/www/next.config.mjs`.
- Content step: `env -u VERCEL pnpm run content:build:core` in `apps/www` (the script throws when `VERCEL` is set).
- Build command: `next build --webpack` in `apps/www`, with all `VERCEL*` variables unset and `NODE_OPTIONS=--max_old_space_size=8192`.
- Dummy env names set: NEXT_PUBLIC_SUPABASE_URL, NEXT_PUBLIC_SUPABASE_ANON_KEY, NEXT_PUBLIC_MISC_USE_URL, NEXT_PUBLIC_MISC_USE_ANON_KEY, NEXT_PUBLIC_EXAMPLES_SUPABASE_URL, NEXT_PUBLIC_EXAMPLES_SUPABASE_ANON_KEY, NEXT_PUBLIC_SUPABASE_CONTRIBUTE_URL, NEXT_PUBLIC_SUPABASE_CONTRIBUTE_PUBLISHABLE_KEY, NEXT_PUBLIC_SURVEY_SUPABASE_URL, NEXT_PUBLIC_SURVEY_SUPABASE_ANON_KEY, SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_PRIVATE_KEY, SUPABASE_SECRET_KEY, SUPABASE_SERVICE_ROLE_KEY, LIVE_SUPABASE_COM_SERVICE_ROLE_KEY, EXPO_PUBLIC_SUPABASE_URL, EXPO_PUBLIC_SUPABASE_ANON_KEY (URLs `http://localhost:54321`, keys a fixed placeholder string).
- Result: the build did not complete. Five `next build` runs, each stopping in "Collecting page data" or compile on a different missing value (generated content, then Supabase client variables). Last error: `Error: Failed to collect page data for /partners/[slug]`, caused by `supabaseUrl is required.` at `packages/common/marketplace-client.ts:84`, which reads `NEXT_PUBLIC_MARKETPLACE_URL` and `NEXT_PUBLIC_MARKETPLACE_PUBLISHABLE_KEY`; those two were not set. The 3-attempt limit was passed, so no further build was made.
- next-leak was not run on this app, so there is no run.json or output.txt.
- next-leak commit: 83dc6f4 (main, version 0.33.2)
- Date (UTC): 2026-12-09
