# Operations

Operational reality for building, shipping, and running HFit.
Code rules are in `conventions.md`; schema in `data-model.md`; decisions by
D-id in `decisions.md`; pending work by R-id in `roadmap.md`.

## Contents
- [Commands](#commands)
- [CI & merge workflow](#ci--merge-workflow)
- [Hosting & deploy](#hosting--deploy)
- [Supabase project](#supabase-project)
- [Edge functions](#edge-functions)
- [Cron](#cron)
- [Data seeding](#data-seeding)
- [Backups](#backups)
- [Auth & privacy](#auth--privacy)
- [Schema-in-migrations status](#schema-in-migrations-status)

## Commands

Requires Node 20+ and pnpm 10+.

```bash
pnpm install
pnpm dev          # http://localhost:5173
pnpm typecheck    # tsc --noEmit
pnpm lint         # eslint .
pnpm build        # tsc -b && vite build (to ./dist)
pnpm test         # vitest run
pnpm preview      # preview ./dist locally
```

Local dev needs `.env.local` with `VITE_SUPABASE_URL` and
`VITE_SUPABASE_PUBLISHABLE_KEY`. The public-tier values used in production are
in `README.md`.

`pnpm lint`, `pnpm build`, and `pnpm test` must pass before merge. This is now
CI-enforced and blocks auto-merge — see [CI & merge workflow](#ci--merge-workflow).

## CI & merge workflow

Two-tier flow (D-F7). CI and the merge gate are real and enforced (D-F1, D-F2, D-F7).

- **Workflow:** `.github/workflows/ci.yml` runs on pnpm 10 / Node 20 on PRs
  and pushes to `main` and `develop`. Jobs: `lint-build` (`pnpm lint` +
  `pnpm build` + `pnpm test` — Vitest Tier-1 + Tier-2), `edge-check` (Deno lint
  + shared-core type-check), and `db-test` (Tier-3 pgTAP — `supabase start`
  applies the migration history from zero into the real Supabase Postgres
  image, then `supabase test db` runs `supabase/tests/*.test.sql`; then Tier-4
  runs `pnpm test:integration` against the same stack; then the R-32 e2e
  smoke sweeps the spine routes with Playwright against the same stack).
  R-16, R-32.
- **`develop` = integration + staging.** Short-lived `claude/*` branch → PR
  into `develop` → `lint-build` green → `.github/workflows/auto-merge.yml`
  arms GitHub-native squash auto-merge → merged hands-off; branch
  auto-deleted. Opt out per PR with a draft or the `do-not-merge` label.
  `develop`'s Vercel preview is the soak surface.
- **`main` = production.** `main` advances only via a user-approved
  `release/YYYY-MM-DD`→`main` PR (merge commit, never squash, so histories
  stay convergent). These PRs are intentionally NOT auto-armed. Promotion is
  on-demand ("promote"), not scheduled.
- **Release doc-reconcile (required):** before opening a `release/*`→`main` PR,
  run the doc-audit (`.claude/workflows/doc-audit.js`) and fix any drift it
  surfaces, so `main`'s living docs match the code being promoted. The audit is
  advisory (LLM-semantic, not a CI gate) — skipping it lets drift ship, but it is
  cheap to run; it may also run on a schedule for early warning. This replaces
  the old "never document un-built as built" vow with a reconcile-at-release
  mechanism.
- **Hotfix:** `claude/hotfix-*` → PR into `main` (human-merged) → then an
  auto-opened back-merge PR `main`→`develop` so the fix survives the next
  promotion.
- **Branch protection on `develop`:** required status checks `lint-build` and
  `db-test` (Tier-3 pgTAP + Tier-4 select-string guard + R-32 e2e smoke —
  R-16, R-32); `strict` false; force-push/deletion blocked; 0 required
  reviews.
- **Branch protection on `main`:** required status check `lint-build`;
  `strict` false; a PR is required before merging (0 required reviews —
  solo); force-push/deletion blocked; `enforce_admins` false (the solo
  admin retains an emergency direct-push escape hatch).
- **Public repo:** `github.com/SGT-Hudson/hudsons-fitness` is public, so RLS
  is the sole security boundary — there is no server-side application tier in
  front of the database (D-F2; RLS policy shapes in `data-model.md`
  Row-Level Security).
- **Discipline:** keep branches short-lived and single-purpose; never push
  directly to `main`/`develop`.
- **Supporting automation:** `auto-merge.yml` (arms squash auto-merge on
  `develop` PRs), `prune-merged-branches.yml` (scheduled daily — deletes
  merged `claude/*` branches; a `closed`-triggered workflow and
  `delete_branch_on_merge` both fail here because the auto-merge bot's merge
  does not trigger workflows, so cleanup must be time-triggered),
  `backmerge.yml` (opens a `do-not-merge` `main`→`develop` PR after a
  release/hotfix), `release-tag.yml` (tags + GitHub Release on a
  `release/*`→`main` merge), Dependabot (grouped, weekly, targets
  `develop`), and GitHub secret scanning + push protection (D-F2/D-F7).

## Hosting & deploy

- **Vercel project** `hudsonfitness` (`prj_69QdEbnDr836rfFwd24J9ISFuXqv`,
  team `team_EDiBxgsadwU6GbSqodEH0G3Q`), framework Vite.
- **Production branch** `main` (Vercel Production deploy-on-merge); production
  domain `fit.hudsn.app` (DNS in Cloudflare: unproxied CNAME `fit` →
  `cname.vercel-dns.com`); the old alias `hudsonfitness.vercel.app` 308-redirects
  to it. `develop` and feature branches get Preview deploys; the `develop`
  preview is the staging soak surface (D-F7).
- **PR previews** auto-deploy for every pull request.
- `vercel.json` carries the SPA fallback rewrite so client-side routes
  resolve on hard navigation.

Historical note: on 2026-05-17 `main` was reconciled via PR #17 (closing the
long-standing dev↔main commit gap) and production was redeployed. This was a
one-time un-stale event, not a recurring step.

## Supabase project

Supabase project `upvraruehzurbetzrxov` (EU Frankfurt region, for GDPR).
Provides Auth, the PostgREST data API, Storage, and Realtime; the app talks to
it directly with no application server of its own. The full schema (tables,
RLS, RPCs, views, extensions, Storage) is documented in `data-model.md`.

### Storage (`recipe-photos` bucket, R-36b)

The app's first use of Supabase Storage. Bucket `recipe-photos` is **public**,
capped at 2 MB per object, `image/webp`-only — the client resizes and
re-encodes every photo to WebP before upload
(`src/features/recipes/photoResize.ts`), so Supabase's paid image-transform
add-on ($5/1 000 origin images/mo) is never touched. Full RLS shape and object
layout are in `data-model.md` → Storage; the weekly debris-reap cron is under
[Cron](#cron) below.

### Regenerating database types (after a schema migration)

`src/types/database.ts` is generated from the live schema. Regenerate against
the linked project (or a develop branch DB) from a machine with the CLI:

```bash
supabase gen types typescript --project-id <PROJECT_ID> --schema public > src/types/database.ts
```

The B1 columns (level/mechanic/force/category/images/external_id) and the B2a
`instructions_en`/`instructions_es` arrays are in the committed types — the
regen happened once B2 started reading them (`ExerciseDetail`/`ExerciseCard`
render `level` and `images`, `ExerciseFilters` filters on `level`, and
`features/training/exercises/api.ts` picks the instruction array by language).

## Edge functions

Edge functions are Deno + TypeScript. Code that is shared between functions
lives in `supabase/functions/_shared/` (this is edge↔edge only — see D-F3).

```
supabase/
├── migrations/
│   ├── 20260514120000_sprint9_cron_and_jobs.sql
│   ├── 20260518000000_r06_fat_pct_check.sql        # applied 2026-05-18
│   ├── 20260518010000_r18_cron_healthcheck.sql     # applied 2026-05-18
│   └── 20260518020000_r07_adaptive_tdee_state.sql  # applied 2026-05-18
└── functions/
    ├── _shared/macros.ts
    ├── _shared/healthchecks.ts             # Healthchecks.io ping (cron-healthcheck)
    ├── _shared/cron-success.ts             # last-success record of the cron jobs
    ├── daily-nutrition-snapshot/index.ts   # 0 1 * * *  UTC (≈02:00 CET)
    ├── weekly-rollover/index.ts            # 0 2 * * 1  UTC (≈03:00 CET Mon)
    ├── recalculate-tdee/index.ts           # 0 3 * * *  UTC (≈04:00 CET)
    ├── cron-healthcheck/index.ts           # 0 6 * * *  UTC (R-18, live)
    ├── delete-account/index.ts             # GDPR account erasure (user-invoked)
    └── recipe-photo-reap/index.ts          # 0 5 * * 0  UTC (R-36b, live)
```

The six functions:

- **`daily-nutrition-snapshot`** — for each profile, runs the same
  plan-materialization the Diario page does (so days never opened still get
  `from_plan` `meal_logs`), then computes planned vs consumed macros for the
  previous day in `Europe/Madrid` and upserts into
  `public.daily_nutrition_history`.
- **`weekly-rollover`** — re-applies the most recent `source_template_id` via
  the `apply_template_to_week_admin` RPC (a `SECURITY DEFINER` service-role
  variant of the public `apply_template_to_week`, which uses `auth.uid()` and
  so cannot run from cron).
- **`recalculate-tdee`** — recomputes the adaptive TDEE estimate per profile.
- **`cron-healthcheck`** — detects a silent under-run of the data crons, or a
  single job that stopped succeeding, and surfaces it (R-18 / D-F5; details
  under [Cron](#cron)).
- **`delete-account`** — user-invoked GDPR account erasure.
- **`recipe-photo-reap`** — weekly tripwire on the `recipe-photos` bucket:
  reaps prefixes whose `recipes` row is gone, which should never happen
  (R-36b; details and the exact scope under [Cron](#cron)).

**Deploy** (per function):

```bash
supabase functions deploy <function-name> --project-ref upvraruehzurbetzrxov \
  --use-api --import-map supabase/functions/deno.json
```

Both flags are **required**: `--use-api` does Docker-free server-side bundling and
follows the cross-root `src/core/*.ts` imports (R-17); `--import-map
supabase/functions/deno.json` is needed because `supabase/config.toml` has no
`[functions]` `import_map` key (it carries `project_id`, the Postgres major
version, the local port map and the per-function `verify_jwt` blocks), so it
does **not** point the CLI at the import map, and the bare
`@supabase/supabase-js` specifier otherwise fails to bundle (HTTP 400). Run from
the repo root. The deploy **does** read `verify_jwt` from `config.toml`: run it
from a checkout that has those blocks, or a cron function comes back with the
gateway JWT check on and every cron call fails with 401.

**API keys and auth (since 2026-11-13).** The functions run on the new API
keys, not the legacy JWT `anon`/`service_role` ones, which are **disabled** in
the project since 2026-11-17. Supabase injects `SUPABASE_SECRET_KEYS` and
`SUPABASE_PUBLISHABLE_KEYS` (JSON maps keyed by key name, e.g.
`{"default":"sb_secret_..."}`); `supabase/functions/_shared/keys.ts` reads
only them (`secretKey` / `publishableKey`, the `default` entry first, else the
first one). There is no fallback to the legacy `SUPABASE_SERVICE_ROLE_KEY` /
`SUPABASE_ANON_KEY` any more: if the map is missing, the key is undefined.
The five **cron** functions are deployed with `verify_jwt = false`
(`[functions.*]` blocks in `config.toml`), because the key pg_cron sends is a
`sb_secret_` key, which is not a JWT. Each one calls `isServerCall` first and
answers 401 unless the request carries one of the project's secret keys (a
value of `SUPABASE_SECRET_KEYS`) on the `apikey` header (or as a Bearer
token); the legacy `service_role` key is not accepted. A function with
`verify_jwt = false` and no such check is **public**:
`_shared/cron-auth-wiring.test.ts` fails if any function turns `verify_jwt`
off without the check, or a cron function keeps it on. `delete-account` is
called by signed-in users with their session JWT and keeps `verify_jwt = true`.

**Manual invocation (smoke tests).** Each function returns a JSON array with
one entry per profile and a status (`ok` / `already_exists` / `no_template` /
`insufficient_intake` / etc.). Send the project's secret key (`sb_secret_...`,
Dashboard → Settings → API Keys) on the `apikey` header — not as
`Authorization: Bearer`, where the gateway rejects it because it is not a JWT.
Without it the cron functions answer 401. The simplest path, and the one that
exercises the real cron auth, is `select private.invoke_edge_function('<fn>');`
(then read `net._http_response`).

```bash
# Specific date (otherwise defaults to yesterday in Europe/Madrid)
curl -X POST \
  -H "apikey: $SUPABASE_SECRET_KEY" \
  -H "Content-Type: application/json" \
  -d '{"date":"2026-05-13"}' \
  https://upvraruehzurbetzrxov.supabase.co/functions/v1/daily-nutrition-snapshot

curl -X POST \
  -H "apikey: $SUPABASE_SECRET_KEY" \
  -d '{}' \
  https://upvraruehzurbetzrxov.supabase.co/functions/v1/weekly-rollover

curl -X POST \
  -H "apikey: $SUPABASE_SECRET_KEY" \
  -d '{}' \
  https://upvraruehzurbetzrxov.supabase.co/functions/v1/recalculate-tdee
```

**Math notes.**

- `daily-nutrition-snapshot` uses the shared pure macro core (no mirrored
  math). Per-100g ingredients divide by 100; per-unit ingredients divide by 1;
  `per_serving` rows scale with the recipe's `servings` before contributing.
- `recalculate-tdee` is a daily incremental adaptive **Kalman** filter
  (R-07 / D-B4): a 2-state linear filter on `[trend_weight, expenditure]`
  maintaining persistent per-user state (trend weight + expenditure +
  covariance) in `tdee_state`. Each run predicts the smoothed weight change
  from `intake − expenditure`, compares it to the observed smoothed weigh-in,
  and the residual self-corrects expenditure. 7700 kcal/kg survives only as
  an internal conversion prior, not the headline formula; the retired
  two-endpoint model's `14d / 10d / ±3d` window gating is gone. Filter
  variance maps to a low/medium/high UI **confidence** band (low/medium
  surfaced only for `tdee_delta` phases). Live in prod since 2026-05-18
  (the R-07 `tdee_state`/`confidence`/`is_warmup` migration was applied and
  `recalculate-tdee` deployed; see [Cron](#cron) R-07 entry).

The macro and date/TZ logic is single-source (R-17 / D-F3): one dependency-free
camelCase core at `src/core/macros.ts` + `src/core/dates.ts`, imported by the
client (via `src/features/recipes/macros.ts` / `src/lib/dates.ts`) and by the
edge (via `supabase/functions/_shared/macros.ts`, which re-exports the core).
`_shared/` is edge↔edge only; it does not bridge client↔edge — the shared core
does. The edge keeps exactly one snake_case adapter (`toSnakeMacros`), used
only at the `daily_nutrition_history` write boundary in
`daily-nutrition-snapshot`. Deno resolves the core via the relative path
`../../../src/core/*.ts` (no transpile/codegen). Deno dependencies are pinned
once in **`supabase/functions/deno.json`** (import map —
`@supabase/supabase-js@2.45.4`); all functions import the bare
`@supabase/supabase-js` specifier. To bump the SDK, change the single
`deno.json` import-map entry, not each function. The
`supabase/functions/_shared/macros.test.ts` golden-vector suite asserts the
client and edge paths stay numerically identical (CI fails on divergence).

**Cross-root core import — validated (2026-05-18).** The edge functions
import the shared core via the relative path `../../../src/core/*.ts`, which
resolves *outside* `supabase/functions/`. This was the open R-17 risk. Verified
at the first prod deploy: `supabase functions deploy <fn> --use-api` follows
and uploads the cross-root files (the upload log lists `src/core/*.ts`, and
the deployed functions execute them correctly). The vendor/relocate fallback
was **not** needed; the D-F3 shared core stays single-source at `src/core/`.
Operational note: deploys must use `--use-api` (server-side bundling) — the
default path needs Docker, which is not available in the deploy environment —
**and** `--import-map supabase/functions/deno.json` (`config.toml` has no
`[functions]` `import_map` key, so the import map is not pointed at; without the flag the `@supabase/supabase-js` bare
specifier fails to bundle with HTTP 400). Confirmed re-deploying
`daily-nutrition-snapshot` on 2026-05-23 (U-1).

**R-07 adaptive-TDEE deploy (applied 2026-05-18 — ordered).** The R-07
rewrite of `recalculate-tdee` + `supabase/migrations/20260518020000_r07_adaptive_tdee_state.sql`
(`tdee_state` table + nullable `tdee_estimates.confidence`/`is_warmup`) are
live in prod. The ordering invariant below must be honoured on any future
redeploy/rollback:

- **Ordering invariant.** Deploy the rewritten `recalculate-tdee` edge
  function FIRST
  (`supabase functions deploy recalculate-tdee --use-api --project-ref
  upvraruehzurbetzrxov --import-map supabase/functions/deno.json`), THEN apply
  `20260518020000_r07_adaptive_tdee_state.sql`. Reversed, the first
  post-migration scheduled run finds an empty `tdee_state` / unpopulated
  new columns with the old two-endpoint function still live, so no run
  seeds the per-user filter state the new schema expects.
- **Cross-root core caveat.** `recalculate-tdee` imports the shared pure
  filter core (`src/core/tdee.ts`) via the same cross-root relative path as
  the other functions — covered by the **Cross-root core import — validated**
  note above (one check for all functions).
- **Rollback.** The migration is the only persistent change; revert by
  dropping the objects (`drop table tdee_state;` and the two
  `tdee_estimates` columns) and redeploying the previous `recalculate-tdee`
  build. The Sprint-17 reader contract is additive-only, so the frontend
  tolerates the columns being absent (no UI rollback needed).

**R-12 materialize_plan_for_date deploy (applied 2026-05-18 — ordered, code
depends on the migration).** R-12 / D-D6 was the one item whose **code
depends on its migration**: the client (`src/features/diario/api.ts`) and the
`daily-nutrition-snapshot` edge function call
`supabase.rpc('materialize_plan_for_date', …)`, and that RPC did not exist in
prod until `supabase/migrations/20260518060000_r12_materialize_rpc.sql` (the
RPC + the `meal_logs_user_plan_slot_uidx` partial unique index) was applied.
Live in prod; the ordering invariant below must be honoured on any future
redeploy/rollback:

- **Ordering invariant (strict).** (1) Apply the R-12 migration to prod —
  apply staged migration files **individually** (Supabase MCP
  `apply_migration` or the SQL editor); do **not** `supabase db push`: prod's
  recorded migration history uses dashboard-built version timestamps that do
  not match the repo's reconstructed baseline/sprint9 files, so `db push`
  would try to re-apply them. (2) THEN merge the R-12 PR (the client/edge
  code that calls the RPC). (3) THEN redeploy the edge function
  (`supabase functions deploy daily-nutrition-snapshot --use-api
  --project-ref upvraruehzurbetzrxov --import-map supabase/functions/deno.json`) so the cron uses the RPC instead of
  its now-deleted mirrored copy. Reversed (code merged / edge redeployed
  before the migration is applied) prod plan-materialization breaks:
  `supabase.rpc(...)` 404s on every Diario open and every snapshot run. This
  inversion (migration FIRST, then code) is the opposite of R-07's (code
  FIRST, then migration) — R-07's code tolerates the old schema; R-12's code
  cannot run without the RPC.
- **Order-free vs the other migrations.** R-12 only ADDs a function plus a
  partial unique index on `public.meal_logs`; it is disjoint from R-06
  (`phases` CHECK), R-18 (`cron`), R-07 (`tdee_state`/`tdee_estimates`),
  R-03/R-14/R-08 (`profiles`/`tdee_estimates` drops) — applied in any order
  relative to them with the same end state.
- **Cross-root core caveat.** `daily-nutrition-snapshot` imports the shared
  core via the same cross-root relative path as the other functions —
  covered by the **Cross-root core import — validated** note above (one
  check for all functions).
- **Rollback.** The migration is additive (one function + one index). To
  roll back: revert the R-12 PR (restore the prior client/edge mirrored
  `materializePlanForDate`) and redeploy `daily-nutrition-snapshot`; the RPC
  + index can stay (harmless and unused) or be dropped
  (`drop function public.materialize_plan_for_date(uuid, date);` then
  `drop index public.meal_logs_user_plan_slot_uidx;` — drop the function
  first, the index has no other dependants). No data migration occurred, so
  there is nothing to backfill or undo in `meal_logs`.

## Cron

Five jobs are scheduled via `pg_cron`, each invoking an edge function through
`private.invoke_edge_function` (which reads the project's secret key from Vault
and sends it on the `apikey` header).
Schedules are in UTC (D-F4, D-F5):

| Schedule (UTC) | Job | Edge function |
|---|---|---|
| `0 1 * * *` | daily nutrition snapshot | `daily-nutrition-snapshot` |
| `0 2 * * 1` | weekly rollover (Monday) | `weekly-rollover` |
| `0 3 * * *` | recalculate TDEE | `recalculate-tdee` |
| `0 5 * * 0` | recipe-photo debris reap (Sunday; R-36b, live since 2026-07-21) | `recipe-photo-reap` |
| `0 6 * * *` | cron liveness healthcheck (R-18, live since 2026-05-18) | `cron-healthcheck` |

**Why the DST drift is harmless.** The schedules are fixed in UTC, so the
trigger time shifts ±1h across European DST — but the date boundaries each
function operates on are computed *in-function* in `Europe/Madrid`
(`previousDayInTZ` / `mondayOfTodayInTZ`), independent of when the job fires.
No job fires anywhere near Madrid midnight (01/02/03 UTC = 02–05 Madrid
local), so there is no off-by-one on the date key. The snapshot→tdee ordering
is UTC-fixed (a 2h gap that survives DST), so TDEE always runs after the
snapshot it depends on. The drift moves only *when* a job fires, never *what
data* it targets.

The single-timezone (`Europe/Madrid`) assumption is a known limitation; the
concrete multi-TZ implementation path is pre-specced — see D-F4 (not restated
here).

**Auth: one-time setup.** The cron jobs read the project's **secret key**
(`sb_secret_...`) from the Vault secret `cron_service_role_key` (the name
predates the new keys and was kept; until 2026-11-13 it held the legacy
`service_role` JWT, sent as `Authorization: Bearer`). Since migration
`20261113200000_cron_invoke_apikey_header.sql`, `private.invoke_edge_function`
sends it on the `apikey` header, and the cron functions check it in code (see
[Edge functions](#edge-functions) → API keys and auth). Once per project:

```sql
select vault.create_secret(
  '<paste sb_secret key here>',
  'cron_service_role_key'
);
```

The key must be passed as a single-quoted string literal — pasting the raw
key unquoted is a Postgres syntax error (the error text shows it unquoted).
Never put the key in a migration: migration history stores the statement text.

Until this is set, each scheduled run raises
`Vault secret cron_service_role_key not set` (visible via
`select * from cron.job_run_details order by start_time desc limit 5;`).

**Auth: rotation.** After creating a new secret key in the dashboard (and
before revoking the old one), update the Vault secret. `vault.update_secret` is
id-based, so look the id up by name first:

```sql
-- 1) find the secret id:
select id from vault.secrets where name = 'cron_service_role_key';
-- 2a) update in place:
select vault.update_secret('<secret-uuid>', '<new sb_secret key>');
-- 2b) OR delete + recreate under the same name:
-- select vault.delete_secret('<secret-uuid>');
-- select vault.create_secret('<new sb_secret key>', 'cron_service_role_key');
```

To do it without the key ever appearing on screen or in a file (how it was
done on 2026-11-13): read the key from the Management API
(`GET /v1/projects/<ref>/api-keys?reveal=true`, Supabase CLI access token)
into a shell variable, build the `select vault.update_secret(...)` body with
`jq --arg`, and `POST` it to `/v1/projects/<ref>/database/query`. Then invoke
`cron-healthcheck` the way pg_cron does
(`select private.invoke_edge_function('cron-healthcheck');`) and check
`net._http_response` for a 200, and confirm the next scheduled runs via the
diagnostics below. The migration references the secret by name, never by
value, so the repo stays clean by design.

**How to tell crons are dead.** Two manual checks: (1) inspect the pg_cron
run history; (2) check the freshest `daily_nutrition_history` row (and
`tdee_estimates`) — if it is older than expected recency, the jobs are not
running (missing/stale Vault secret, or pg_cron skipped a run because the
previous one overran — pg_cron does not overlap a job). Cron diagnostics:

```sql
select jobname, schedule, active from cron.job;
select jobid, runid, status, return_message, start_time
  from cron.job_run_details
  order by start_time desc
  limit 20;
```

**Keep-alive side effect.** Supabase free-tier projects auto-pause after 7
days with no activity (≈30 s cold-start on the next hit). The
`daily-nutrition-snapshot` and `weekly-rollover` jobs both read and write the
DB, which resets the 7-day counter for free — no dedicated keep-alive is
needed. If these crons are ever removed or disabled, a fallback must take over
the keep-alive: a GitHub Action running
`curl https://upvraruehzurbetzrxov.supabase.co/rest/v1/profiles?limit=1` every
3–4 days, or a Cloudflare Worker scheduled trigger doing the equivalent.

**Automated cron liveness alerting (R-18 / D-F5).** A fourth job,
`cron-healthcheck`, detects a *silent under-run* of the data crons — the D-F5
failure mode: a missing/stale Vault secret, or pg_cron skipping a job because
the previous run overran (pg_cron does not overlap a job's next occurrence).
Both leave the data crons not writing while nothing surfaces it; the daily
snapshot is also the free-tier keep-alive, so a silent death is double-impact.

- **What it checks.** The edge function `cron-healthcheck`
  (`supabase/functions/cron-healthcheck/index.ts`) reads the freshest
  `daily_nutrition_history.logged_on` and `tdee_estimates.computed_on` and runs
  the shared pure freshness predicate `src/core/liveness.ts`
  (`evaluateFreshness` / `decideAlert`, deterministic Vitest cover in
  `src/core/liveness.test.ts`). "Today" is `Europe/Madrid` via `todayInTZ()`
  (D-F4 — the same boundary the snapshot job keys on).
- **Threshold + rationale.** `daily_nutrition_history` is the PRIMARY signal:
  stale if its freshest `logged_on` is **more than 2 calendar days** behind
  Madrid-today (`STALE_AFTER_DAYS.daily_history = 2`). Reasoning: the snapshot
  writes the *previous* Madrid day so a healthy freshest row is inherently ~1
  day old; +1 day tolerates a single transient missed run (anti-flap); the ±1h
  UTC/DST drift (D-F4) is absorbed by the whole-day UTC-midnight diff. Net: one
  missed daily run does NOT alert; two consecutive missed runs (or an empty
  table) DO. `tdee_estimates` is a SECONDARY signal with a lenient 4-day
  threshold (`recalculate-tdee` legitimately lags new users during the
  adaptive filter's warm-up before a confident estimate is emitted, so it
  trails for data reasons, not cron death) — a stale `tdee_estimates`
  alone never alerts; it only contributes when `daily_history` is also stale.
- **Each job's last success.** The table freshness above says nothing about a
  single job that breaks while the snapshot goes on. So `recalculate-tdee`,
  `weekly-rollover` and `recipe-photo-reap` each write their own row in
  `cron_last_success` when their work is done
  (`supabase/functions/_shared/cron-success.ts`), and the healthcheck alerts,
  naming the job, when one goes too long without a success
  (`JOB_MAX_AGE_HOURS` in `src/core/liveness.ts`):

  | Job | Limit | Reported |
  |---|---|---|
  | `recalculate-tdee` | 36 h | after two missed runs (the next run catches up after one) |
  | `weekly-rollover` | 7 days | the same Monday it misses its run |
  | `recipe-photo-reap` | 7 days | the same Sunday it misses its run |

  - *Success* means the work was done, not that the function started. The two
    per-user jobs do not count a run in which every user that had work failed;
    users with nothing to do (no phase, no template, week already planned) do
    not make up for it.
  - *A clean run* is a success in which no user failed (`last_clean_at`). The
    same limits apply to it, so a job that works but keeps failing for someone
    is reported too: after two nights for `recalculate-tdee`, the same morning
    for `weekly-rollover`. The alert says "keeps failing for some users"; who
    and why is in the function's logs (`… failed for user <id>: …`).
  - A job with no success yet is counted from its row's `watched_since` (when
    the migration was applied). No limit is shorter than the job's period, so a
    job always gets a scheduled run before it can be reported.
  - **After fixing a job, run it by hand**
    (`select private.invoke_edge_function('<fn>');`): that records the success
    and the next healthcheck is healthy again. Otherwise a weekly job stays in
    alert until its next run.
  - A new scheduled job needs its entry in `JOB_MAX_AGE_HOURS`, its
    `recordSuccess` call and a row inserted by its migration; Vitest and pgTAP
    fail without the first or the last.

  ```sql
  select job, last_success_at, last_clean_at, watched_since from public.cron_last_success;
  ```
- **How it alerts (dependency-light, no new secret).** On alert the function
  (1) `console.error`s a single structured `CRON_LIVENESS_ALERT {…}` line (the
  matchable signal for any future log-drain alerting, no dependency added now)
  and (2) returns **HTTP 503**. Because pg_cron invokes it via
  `net.http_post`, the 503 makes the failed run visible in
  `cron.job_run_details` — exactly where the "how to tell crons are dead"
  manual check above looks — so a silent under-run becomes a loud, queryable
  one. A healthy run logs `cron-healthcheck OK …` and returns 200.
- **External alert (hudsn-ops, 2026-10).** The function also pings the
  Healthchecks.io check `hfit-cron` (`HC_PING_URL` edge secret): a plain ping
  on the healthy path, `/fail` on both alert paths (body = the alert payload).
  Healthchecks notifies Telegram when the check fails or when no run arrives
  within 26 h (period 1 day + grace 2 h). Without the secret the function
  behaves exactly as before. Set it with
  `supabase secrets set HC_PING_URL=<url> --project-ref upvraruehzurbetzrxov`
  before deploying. Design: hudsn-ops `docs/superpowers/specs/2026-10-04-avisos-design.md`.
- **Live since 2026-05-18 (ordered).** The cron schedule
  **`supabase/migrations/20260518010000_r18_cron_healthcheck.sql`**
  (`0 6 * * *` UTC — after the three data crons; reuses the existing
  `private.invoke_edge_function` + Vault `cron_service_role_key`, no new
  secret/helper) is applied. Ordering invariant (honour on any
  redeploy/rollback): deploy the edge function FIRST
  (`supabase functions deploy cron-healthcheck --use-api --project-ref
  upvraruehzurbetzrxov --import-map supabase/functions/deno.json`), THEN apply the migration — otherwise the first
  scheduled run 404s and self-reports as an alert. Rollback:
  `select cron.unschedule('cron-healthcheck');`.
- **Deploying the last-success record (ordered).** (1) Apply
  `20261227120000_cron_last_success.sql`; (2) deploy `recalculate-tdee`,
  `weekly-rollover` and `recipe-photo-reap`; (3) deploy `cron-healthcheck`,
  which alerts if the table does not exist. Do the three on the same day: from
  (1) on, a job that does not record its success is on its way to being late.

**Recipe-photo debris reap (R-36b).** A fifth job, `recipe-photo-reap`, watches
the `recipe-photos` Storage bucket (see
[Storage](#storage-recipe-photos-bucket-r-36b) above; full bucket/RLS shape in
`data-model.md`). Weekly it lists every `<recipe_id>` prefix currently in the
bucket, checks which ones still have a matching `recipes` row, and deletes the
`full.webp`/`thumb.webp` pair for any that don't via the storage admin API
(`storage.remove`, never raw `delete from storage.objects` — the latter can
leave the backing object un-reclaimed).

Read that rule literally, because it is narrower than "reaps orphaned photos":

- **What it covers.** Only a prefix with **no** `recipes` row. Recipes are never
  hard-deleted (see the Library Contribution & Lifecycle Model in
  `data-model.md`), so that set is empty today and **every healthy run reaps
  zero** — the job is a tripwire on that invariant, not a garbage collector. A
  non-zero `reaped_count` in the logs means a hard-delete path has appeared and
  the assumption (and the comment trail in the function, the bucket migration
  and here) needs revisiting.
- **What it does not cover, deliberately.** The half-failures
  `photoStorage.ts` can produce all leave the `recipes` row in place: an upload
  that landed while the `photo_url` update failed, or a clear whose removes
  landed while the null failed. "The row exists but doesn't point here" is
  indistinguishable from an upload that is a few hundred milliseconds away from
  committing, and an unattended service-role job guessing wrong deletes a live
  user photo. Those are handled where they happen instead — the object keys are
  stable, so retrying a set overwrites the debris and retrying a clear removes
  it, and a dangling `photo_url` renders as the placeholder. Worst case is one
  ≤2 MB pair per abandoned attempt.
- It also only removes the two keys it knows about; any other object under a
  reaped prefix survives and is unreachable by any code path (nothing writes
  one today).

- **Live since 2026-07-21 (ordered), and the order matters.** The R-36b apply
  ran migrations → edge-function deploy → cron schedule:
  `20260720120000_r36b_recipe_photos_bucket.sql` (the bucket + its
  `storage.objects` policies), then
  ```bash
  supabase functions deploy recipe-photo-reap --project-ref upvraruehzurbetzrxov \
    --use-api --import-map supabase/functions/deno.json
  ```
  then `20260720120100_r36b_recipe_photo_reap_cron.sql` (the `cron.schedule`
  entry, `0 5 * * 0` UTC). Honour that order on any redeploy/rollback:
  scheduling before the function exists is not "harmless but noisy" — it is
  **invisible**. `private.invoke_edge_function` posts via `net.http_post`
  (pg_net), which is asynchronous: it enqueues the request and returns a request
  id, so the cron run commits as a success no matter what the HTTP call later
  does. A 404 from the missing function lands in `net._http_response` and
  nowhere else, never in `cron.job_run_details`. Two manual invocations verified
  the deployed function against the live bucket: empty bucket →
  `checked 0 / reaped 0`, and with one real recipe photo present →
  `checked 1 / reaped 0` (the healthy tripwire result described above).

## Data seeding

System/library seed data is committed as SQL migrations, not as a separate seed
bundle — `supabase/seed/` holds only the R-32 e2e test fixture
(`e2e-fixture.sql`), never applied to prod. The committed seed migrations are
`20260520120000_r01_library_anon_seed.sql` (R-01 library anon owner + founding
seed rows), `20260523120100_f1_whole_foods_seed.sql` (F-1 whole-foods set,
generated by the `scripts/whole-foods/` pipeline),
`20260604120200_b1_catalog_seed.sql` (B1 free-exercise-db catalog — 873
system-row exercises), and `20260606120400_b2a_instructions_backfill.sql` (B2a
bilingual instructions backfill onto those catalog rows). They apply in order with
the rest of the migration history (`supabase start` / the `db-test` job from zero).
Ingredients are inserted as **system seeds** (`created_by_user_id = null`,
`source = 'system'`) so they are immutable and immediately visible to every user
via the shared library (see `data-model.md` Row-Level Security). A future BEDCA
seed of generic Spanish staples is an uncommitted product idea
(`features.md#product-ideas-uncommitted`).

## Backups

The Supabase free tier has **no automatic backups**. For a personal project
this is acceptable, but a weekly safety net is worthwhile until a Pro upgrade
(which adds 7-day PITR):

```bash
supabase db dump --db-url "postgresql://..." > backup-$(date +%F).sql
```

Wire this into the same scheduled GitHub Action that performs the keep-alive
fallback (see [Cron](#cron)) and commit the dump to a private location. Crude
but effective at this scale.

## Auth & privacy

- **Auth methods:** Supabase Auth with email/password **and** Google OAuth.
  The route/gate chain is `RequireAuth → RequireOnboarded → AppLayout`
  (`architecture.md#frontend-layout`).
- **Region:** Supabase EU (Frankfurt) keeps personal data in the EU for GDPR
  (also noted under [Supabase project](#supabase-project)).
- **Right to deletion:** the user-invoked `delete-account` edge function
  (verifies the caller JWT, then `auth.admin.deleteUser`); the
  `auth.users → profiles → user-scoped tables` CASCADE chain erases all user
  data atomically. The ★ Library model (`data-model.md#library-model`, R-01)
  refined this (shipped 2026-05-20): the `delete-account` function calls the
  `reconcile_account_delete` RPC *before* `auth.admin.deleteUser`, reassigning
  the deleted user's shared-pool contributions (ingredients/recipes) to the
  reserved anon id `00000000-0000-0000-0000-00000000a0a0` rather than
  CASCADE-deleting them.
- **Right to export:** a self-service "Download all my data" export (an edge
  function returning a ZIP of per-table JSON) is **specified but not built** —
  the only GDPR action implemented today is account deletion. Tracked as an
  uncommitted product idea (`features.md#product-ideas-uncommitted`).
- **Analytics:** Umami self-hosted at stats.hudsn.app (hudsn-ops): pageviews
  including in-app screens, IDs replaced by `:id` and no query strings
  (`public/stats.js`); no cookies, so no banner. Since 2026-11-06 it also
  records usage events (`src/lib/stats.ts`, `track`): `registrarse`,
  `completar-onboarding`, `registrar-comida`, `registrar-medida`,
  `registrar-entreno`, `guardar-receta`, `escanear-ingrediente` and
  `aplicar-plantilla`, each fired once after the save succeeds and carrying at
  most a fixed `origen`/`resultado` value (never names, emails, ids or health
  values). Every send (pageviews and events) carries a per-account pseudonym,
  the first 16 hex of `sha256("hudsn:hfit:" + user id)`, kept in memory only
  (nothing is stored on the device). A privacy policy is still required before
  a public launch.
- **Pre-launch:** a privacy policy is required before any public launch beyond
  the solo user. No cookie banner: the analytics above sets no cookies.

## Schema-in-migrations status

The live schema is now captured in-repo. The baseline migration
`supabase/migrations/20260508080000_r00_baseline_schema.sql` (R-00) was
reconstructed read-only from `information_schema`/`pg_catalog` and recreates
the full pre-existing `public` schema (15 tables, RLS policies, the 4 user
RPCs, the `handle_new_user`/`mark_week_diverged` triggers, the
`body_measurements_smoothed` view, the `extensions`-schema extensions). The
reproducibility gap is closed in-repo: `supabase/migrations/` is now a
complete history rather than the lone Sprint-9 file.

**Migration sequence (the Wave-3 set was applied 2026-05-18).** Filename-lexicographic order:

```
20260508080000_r00_baseline_schema.sql              # pre-Sprint-9 baseline (R-00)
20260514120000_sprint9_cron_and_jobs.sql            # Sprint 9 cron/RPC/Vault helper
20260518000000_r06_fat_pct_check.sql                # applied 2026-05-18 (R-06)
20260518010000_r18_cron_healthcheck.sql             # applied 2026-05-18 (R-18)
20260518020000_r07_adaptive_tdee_state.sql          # applied 2026-05-18 (R-07)
20260518030000_r03_drop_bone_kg.sql                 # applied 2026-05-18 (R-03)
20260518040000_r14_drop_units.sql                   # applied 2026-05-18 (R-14)
20260518050000_r08_drop_dead_tdee_cols.sql          # applied 2026-05-18 (R-08)
20260518060000_r12_materialize_rpc.sql              # applied 2026-05-18 (R-12)
20260520120000_r01_library_anon_seed.sql            # applied 2026-05-20 (R-01)
20260520120010_r01_user_refs.sql                    # applied 2026-05-20 (R-01)
20260520120020_r01_backfill.sql                     # applied 2026-05-20 (R-01)
20260520120030_r01_drop_deleted_at.sql              # applied 2026-05-20 (R-01)
20260520120040_r01_hide_rpcs.sql                    # applied 2026-05-20 (R-01)
20260520120050_r01_save_recipe_ref.sql              # applied 2026-05-20 (R-01)
20260520120060_r01_account_delete_reconcile.sql     # applied 2026-05-20 (R-01, 2nd sanctioned DEFINER)
20260520120070_r01_rls.sql                          # applied 2026-05-20 (R-01, LAST DDL of the set)
20260520120080_r01_backup_table_rls.sql             # applied 2026-05-20 (R-01 follow-up — RLS-enable the rollback snapshot)
20260522120000_training_exercises.sql               # applied 2026-05-21 (R-19, Training MVP)
20260522120010_training_sessions_sets.sql           # applied 2026-05-21 (R-19)
20260522120020_training_save_workout_rpc.sql        # applied 2026-05-21 (R-19)
20260522120030_training_exercises_rls.sql           # applied 2026-05-21 (R-19, LAST DDL of the set)
20260523120000_f1_ingredients_name_en.sql           # applied 2026-05-23 (F-1): ingredients.name_en
20260523120001_r21_profiles_contribute_to_off.sql   # applied 2026-05-21 (R-21 — later removed)
20260523120050_f1_ingredients_submacro_cols.sql     # applied 2026-05-23 (F-1 / U-1): ingredients sub-macro columns
20260523120100_f1_whole_foods_seed.sql              # applied 2026-05-23 (F-1): whole-foods system seed (scripts/whole-foods/ pipeline)
20260524120000_r21_drop_contribute_to_off.sql       # applied live 2026-05-21 (R-21 REMOVED): drops the column, after the removal reached main
20260525120000_u1_sub_macros.sql                    # applied 2026-05-25 (U-1): sub-macro columns on meal_logs + daily_nutrition_history
20260526120000_u2_recipe_meal_types.sql             # applied 2026-05-26 (U-2): recipes.meal_types text[]
20260527120000_u6_copy_week_meal.sql                # applied 2026-05-27 (U-6): copy-week / copy-meal RPC
20260528120000_f2_routines.sql                      # applied 2026-05-24 (F-2 / R-22): routines + routine_exercises tables + RLS
20260528120010_f2_programs.sql                      # applied 2026-05-24 (F-2 / R-22): programs + program_days tables + RLS; AFTER f2_routines (program_days refs routines)
20260528120020_f2_workout_session_stamps.sql        # applied 2026-05-24 (F-2 / R-22): adds program_id + routine_id stamp columns to workout_sessions; AFTER f2_programs
20260528120030_f2_rpcs.sql                          # applied 2026-05-24 (F-2 / R-22): save_routine, save_program, set_active_program RPCs; replaced 5-arg save_workout with 7-arg; LAST (refs all F-2 tables)
20260529120000_f2b_warmup_sets.sql                  # applied 2026-05-24 (F-2b / R-22): routine_exercises.warmup_sets jsonb + array CHECK; recreated save_routine to persist it (additive, backward-compatible)
20260530120000_f4_secondary_muscles.sql             # applied 2026-05-30 (F-4): exercises.secondary_muscles text[] for the muscle heatmap
20260603120000_r25_hide_drops_ref_only.sql          # applied 2026-06-03 (R-25 fix, #151): hide RPC drops the ref only
20260604120000_fine_muscle_taxonomy.sql             # applied 2026-06-04 (R-26 / D-F11, #155): muscles table + primary_muscles[]; validate trigger
20260604120100_b1_catalog_schema.sql                # Project B1 step 1/2: catalog-ingestion columns + widened equipment/source CHECKs + external_id unique key
20260604120200_b1_catalog_seed.sql                  # Project B1 step 2/2: free-exercise-db catalog seed (873 exercises); generated, idempotent upsert — do not hand-edit
20260604130000_fine_taxonomy_retag_review_fixes.sql # applied 2026-06-04 (R-26 follow-up): anatomical-review retag of 3 system rows
20260605120000_b1_catalog_review.sql                # B1 post-import muscle-tag review: 146 PRIMARY corrections on the low-confidence rows
20260606120000_catalog_full_review.sql              # Project B full-catalog review: 39 PRIMARY corrections on the never-flagged rows
20260606120100_catalog_hold_resolve.sql             # full-review follow-up: resolves the 2 held-ambiguous rows (behind-the-neck push press, vertical swing)
20260606120200_catalog_secondary_dedup.sql          # catalog cleanup: dedupe 32 rows carrying a fine code in both primary_muscles and secondary_muscles
20260606120300_b2a_instructions_columns.sql         # B2a step 1/3: parallel index-aligned instructions_en/instructions_es text[] columns (default '{}')
20260606120400_b2a_instructions_backfill.sql        # B2a step 3/3: generated backfill of instructions_en/instructions_es onto already-seeded rows
20260711120000_r33_template_phase.sql               # applied (R-33 wave 4): nullable phase column on templates (no FK to phases)
20260712120000_r33_recipe_prep_time.sql             # applied (R-33 wave 5): nullable prep-time column on recipes
20260712130000_r33_ingredient_salt.sql              # applied (R-33 wave 6): nullable salt sub-macro on ingredients (mirrors U-1 pattern)
20260718100000_r36_recipe_steps.sql                 # applied live 2026-07-20 (R-36): recipe_steps child table, RLS mirrors recipe_ingredients (sentinel-owner writes blocked)
20260718100100_r36_save_recipe_steps.sql            # applied live 2026-07-20 (R-36): drops recipes.instructions; save_recipe's p_instructions text arg becomes p_steps jsonb — had to land before this frontend deployed, see ordering note below
20260719120000_r22_update_with_check.sql            # applied live 2026-07-20 (R-22 follow-up, #214): ALTERs all fourteen public UPDATE policies to add an explicit WITH CHECK repeating each policy's USING verbatim; closes no hole (Postgres already applied USING to the NEW row), states the intent
20260720120000_r36b_recipe_photos_bucket.sql        # applied live 2026-07-21 (R-36b): recipe-photos Storage bucket (public, 2 MB, image/webp-only) + bucket-scoped SELECT and real-creator INSERT/UPDATE/DELETE RLS on storage.objects — the app's first Storage bucket
20260720120100_r36b_recipe_photo_reap_cron.sql      # applied live 2026-07-21 (R-36b), AFTER deploying the edge function: weekly recipe-photo-reap cron schedule — an early firing would be a silent no-op, not a visible failure (see Cron)
20261009074839_ops_usage.sql                         # applied live 2026-10-09 (hudsn-ops panel, no R-item): ops schema + NOLOGIN hudsn_ops role + SECURITY DEFINER ops.usage(); the role's LOGIN and password were set by hand in production (nothing secret in the repo)
20261227120000_cron_last_success.sql                 # NOT applied yet: cron_last_success table; apply BEFORE deploying the cron functions that use it (see Cron)
```

`supabase/migrations/` in the repo is the canonical source for the full,
authoritative sequence; this list is a curated annotation of it.

**R-36 recipe steps — the two migrations had to be applied before this frontend
deployed** (done 2026-07-20, see the live-deploy entry below; kept here as the
recorded ordering rationale). `20260718100000_r36_recipe_steps.sql` and
`20260718100100_r36_save_recipe_steps.sql` change the table and the RPC
together. Migrations-first is safe: the then-live
frontend `select`s `*` on `recipes` and never names `instructions`, so reads
keep working through the window, and the only breakage is `save_recipe` calls
failing until both migrations land (the RPC signature changes together with
the table). Frontend-first would have been severe: the R-36
`fetchRecipe` names `recipe_steps (...)` in its embed, so PostgREST rejects
that query for EVERY recipe until `recipe_steps` exists, and the detail page
collapses any fetch error into "Receta no encontrada" — every recipe would
read as deleted for every user until the migrations landed. Both were applied
in filename order (the second drops `recipes.instructions` and depends on
`recipe_steps` existing) **before** promoting this branch's build to
production — the same discipline as the Project A/B1/B2a backlog below, which
was learned the hard way.

**R-36 + R-22 deploy (executed 2026-07-20).** The three pending migrations were
applied to the live project **in filename order** via MCP `apply_migration`:
`20260718100000_r36_recipe_steps`, `20260718100100_r36_save_recipe_steps`,
`20260719120000_r22_update_with_check`. Before this the live DB sat at
`r33_ingredient_salt` (`20260712153200`) — the three R-33 column migrations
(`r33_template_phase`, `r33_recipe_prep_time`, `r33_ingredient_salt`) had
already landed on 2026-07-12, so this backlog was three files, not six. The set
is NOT order-free: `r36_save_recipe_steps` drops `recipes.instructions` and
recreates `save_recipe` against `recipe_steps`, so it must follow
`r36_recipe_steps`. Post-apply verified by query: exactly **one** `save_recipe`
overload (the 8-arg one taking `p_steps`, `SECURITY INVOKER`,
`search_path=""`) — no stale `p_instructions` signature left behind;
`recipe_steps` present with its 4 policies; `recipes.instructions` dropped;
**26 of 26** `public` UPDATE policies now carrying `WITH CHECK`; and an
anonymous PostgREST call embedding `recipe_steps` returning HTTP 200 `[]`
instead of `PGRST200` — so the embed resolves and RLS still hides the rows from
anon. Note that `user_recipe_refs.note` already existed live (it predates R-36,
from the R-01 baseline), so the private-notes half of R-36 was never broken in
prod — only the steps half was.

**Project A / B1 / B2a backlog deploy (executed 2026-06-08).** The fine-taxonomy,
B1-catalog, and B2a-instruction migrations had been authored + merged + CI-validated
(Tier-3 from-zero) but were **never applied to the live project** — the live DB sat
at `r25_hide_drops_ref_only` with the old singular `primary_muscle` column and 34
seed rows, while the already-released `main` frontend expected the new schema (so the
catalog/taxonomy/heatmap were silently broken in prod). The 10-migration backlog
(`20260604120000_fine_muscle_taxonomy` … `20260606120400_b2a_instructions_backfill`)
was applied **in filename order**, each in its own transaction (idempotent), by
streaming the files straight to Postgres via a one-off `pg` client on the
session-pooler connection. `supabase db push` is **unusable** against this project:
the remote migration history was built separately (different version stamps/names
than the repo files), so push would try to re-apply the entire 47-migration history;
and MCP `apply_migration` can't carry the 1.25 MB backfill — the `pg`-stream path is
the working one. Post-apply verified: **907 exercises** (34 system + 873 catalog),
all with `primary_muscles`; 868 EN + 868 ES instruction sets; 873 with `category`;
25 muscles. RLS (`Exercises pool readable`, authenticated read-all) makes the catalog
visible in-app immediately — no frontend redeploy (the SPA queries at runtime).

> ⚠ The dated "applied 20XX-XX-XX" notes in the migration list above are **authoring**
> dates, not application dates. For the fine-taxonomy / B1 / B2a set the actual
> application to the live DB was **2026-06-08** (this entry) — don't read the list
> dates as deploy dates. The newer "**applied live** 20XX-XX-XX" notes are the
> exception: those are real application dates, cross-checked against
> `list_migrations` on the live project.

**R-21 OFF contribute-back — REMOVED (2026-05-21).** The feature was pulled as
a product decision before it was ever activated. Removal, executed: (1) the
`off-contribute` edge function + client/core code were deleted in-repo; (2) the
`profiles.contribute_to_off` column was dropped via
`20260524120000_r21_drop_contribute_to_off.sql`, applied live **after the
removal was on `main`** (the Settings toggle WROTE the column; dropping it while
old prod code was live would have broken it, R-01-style); (3) the
`off-contribute` edge function is gone from the project (`list_edge_functions`
returns only the six documented above); (4) remove the `OFF_USER_ID` /
`OFF_PASSWORD` edge secrets — the one step not verifiable from the management
API, and inert either way since nothing reads them.
**Barcode scanning (R-20) is unaffected.**

**R-19 Training MVP Wave-3 apply procedure (executed 2026-05-21).** The
four training migrations were applied **in order** (filename-lexicographic
= build order) via `apply_migration`, after R-01's set (the `exercises`
table follows the post-R-01 ingredient-pool shape verbatim, including the
`LIBRARY_ANON_OWNER_ID` sentinel in the RLS policies). They are NOT
mutually order-free with each other — `training_save_workout_rpc`
references `workout_sessions` and `workout_sets` (Task 2 first);
`training_exercises_rls` references `exercises` (Task 1 first) and is the
LAST DDL of the set. Post-apply check confirmed 34 system-seed exercises,
the two workout tables, the `save_workout` RPC, and 12 RLS policies; the
security advisor flagged nothing new.

**F-2 (R-22) Wave-3 apply procedure (executed 2026-05-24).** The four F-2 migrations were applied **in order** (filename-lexicographic = build order) via `apply_migration` after R-19's four training migrations (already live since 2026-05-21). They are NOT mutually order-free: `f2_programs` references `routines` (after `f2_routines`); `f2_workout_session_stamps` adds FK columns referencing both `programs` and `routines` (after `f2_programs`); `f2_rpcs` references all four F-2 tables and drops/recreates the 5-arg `save_workout` signature (LAST). Post-apply check confirmed the 4 tables RLS-enabled with policies, the two `workout_sessions` stamp columns (`program_id`/`routine_id`, nullable), and the 4 RPCs (all `SECURITY INVOKER` + `search_path=public`, granted to `authenticated`; `save_workout` now 7-arg with the old 5-arg signature dropped). Security advisor flagged nothing new. (The code branch was already merged via #122 before this apply; the 7-arg `save_workout` RPC now backs the live calling code.)

**F-2b warm-up sets Wave-3 apply (executed 2026-05-24).** Single migration `20260529120000_f2b_warmup_sets.sql` applied via `apply_migration` after the F-2 set: adds `routine_exercises.warmup_sets jsonb` (+ array-type CHECK) and recreates `save_routine` to persist it (body otherwise identical to the F-2 version). Additive/backward-compatible — merged via #128 before apply. Post-apply check confirmed the `jsonb` column, the CHECK constraint, and that `save_routine` references `warmup_sets`; security advisor flagged nothing new.

**R-01 Wave-3 apply procedure (executed 2026-05-20).** The eight R-01
migrations were applied **in order** (filename-lexicographic = build
order) via `apply_migration`. They are NOT mutually order-free with each
other — `r01_backfill` reads `recipes.deleted_at` (must run before
`r01_drop_deleted_at`); `r01_hide_rpcs` and `r01_save_recipe_ref`
reference `recipes.created_by_user_id` (must run after the rename in
`r01_drop_deleted_at`); `r01_rls` is the LAST DDL and references both
new tables + the renamed column. Relative to the other 2026-05-* staged
migrations the set is **order-free** (disjoint object surface — see
spec §11). After the eight DB migrations applied, the post-apply security
advisor flagged that `public._r01_recipes_owner_backup` (the rollback
snapshot from migration 3) was exposed to PostgREST without RLS; the
`r01_backup_table_rls` follow-up enables RLS with no policies
(deny-all to anon/authenticated; service_role bypasses RLS for the
rollback procedure). Then the reworked `delete-account` edge function was
redeployed (it calls `reconcile_account_delete` — would fail loudly if
the function wasn't there).

The `20260518*` files were applied **individually** at the Wave-3 checkpoint
(Supabase MCP `apply_migration`), not via `supabase db push` (prod's recorded
migration history uses dashboard-built versions that do not match the repo's
reconstructed baseline/sprint9 files, so `db push` would try to re-apply
them). They are mutually order-free (disjoint object sets). The one special
case was **R-12**: its calling code (client + edge) depends on the RPC, so
the migration was applied **before** the R-12 PR (#38) merged (see the R-12
runbook above).

The baseline deliberately excludes the objects the Sprint-9 migration already
owns (`pg_net`/`pg_cron`, the `private` schema + `invoke_edge_function`,
`apply_template_to_week_admin`, the `tdee_estimates (user_id, computed_on)`
unique constraint, the three cron jobs), so `baseline + sprint9` together
equal the full pre-Wave-3 live schema with no double-create error; the
`20260518*` migrations (applied 2026-05-18) layer their changes on top. The
baseline file itself is a **pre-Wave-3 snapshot** — it intentionally does not
contain the R-06 CHECK, R-18 cron, R-07 `tdee_state`, R-03/R-08/R-14 drops, or
the R-12 RPC; those live in their own `20260518*` files. Current prod =
baseline + sprint9 + all `20260518*` + every later file in the sequence above
(through `20261009074839_ops_usage`).

**Baseline re-apply is a guarded no-op (R-00 verification still open).** CI
never applies migrations to prod (`db-test` applies them only to its throwaway
local stack) and prod already contains every baseline object, so
the baseline file is not applied by its PR; it is written with
`create … if not exists` / guarded DDL so applying it to prod is a safe
no-op. Verifying that no-op against prod via the Supabase CLI
(`supabase db reset` locally + `supabase db diff --linked`) was **not run**
during the Wave-3 apply (the `20260518*` files were applied directly via MCP,
the baseline was untouched); it remains an open R-00 reproducibility check —
the CLI is now available, so it can be performed in a follow-up.

**Regen / verify command.** To regenerate the baseline from a live project (or
to diff the repo migrations against prod), use the Supabase CLI from a machine
that has it installed and is linked to the project:

```bash
# Regenerate a schema-only dump of the live prod schema:
supabase db dump --project-ref upvraruehzurbetzrxov --schema public -f schema.sql

# Reproducibility check (Wave-3): stand up the migration history locally and
# confirm it matches prod (expected: no diff / a clean no-op apply).
supabase db reset            # applies supabase/migrations/* to a local DB
supabase db diff --linked    # diff local migration state vs the linked prod DB
```

**Regenerate `src/types/database.ts` (R-04).** The DB types are generated
from the live schema, not hand-written. After any applied schema change,
regenerate and commit the file:

```bash
supabase gen types typescript --project-id upvraruehzurbetzrxov > src/types/database.ts
```

Then **re-apply the post-generation corrections** (the generator cannot infer
SQL-function argument nullability and emits every text arg as non-null
`string`): restore `string | null` on `save_recipe.Args.{p_recipe_id,
p_description}` (R-36 dropped `p_instructions` — `save_recipe` now takes
`p_steps jsonb` instead, which the generator already types correctly since
it's `Json`, not `text`) and `save_template.Args.p_template_id` (a null id
means "create new"). The marker comment above the `Functions` block in the
file documents this; see `conventions.md` (generated-types caveats). Verify
with `pnpm typecheck && pnpm lint && pnpm build` before committing.

### Tier-3 DB/RLS/RPC tests (R-16, pgTAP)

The `db-test` CI job stands up the real Supabase Postgres image from the full
migration history and runs the pgTAP suite:

```bash
supabase start -x studio,imgproxy,edge-runtime,logflare,vector  # applies all migrations from zero
supabase test db                                                # runs supabase/tests/*.test.sql
supabase stop --no-backup
```

Local runs need Docker + the Supabase CLI; CI uses `supabase/setup-cli`.

**Local ports (563xx).** Since 2026-07-19 `supabase/config.toml` pins the whole
local stack out of the CLI defaults so it can run at the same time as the
`financial-advisor` stack, which sits on the 543xx defaults; without this,
`supabase start` here fails on every port while that project is up, not just
the DB one. The range moved 553xx→563xx on 2026-07-21: Windows reserves
55167–55466 on this machine for Hyper-V, so nothing in the 553xx block could
bind and `supabase start` failed there too.

| service | port |
| --- | --- |
| `[api]` (PostgREST/Kong) | 56321 |
| `[db]` | 56322 (shadow 56320) |
| `[db.pooler]` | 56329 |
| `[studio]` | 56323 |
| `[inbucket]` | 56324 |
| `[analytics]` | 56327 |

Always stop the stack with `supabase stop`, never `docker stop` — the CLI
leaves orphaned containers/networks behind otherwise. Note that on CLI 2.101.0
plain `supabase stop` does **not** drop the volume: the next `start` reuses the
stale local state, so a true from-zero migration rebuild (the thing that makes
`db-test` worth running) needs `supabase stop --no-backup`.

The
suite (`supabase/tests/00_schema`..`10_ops_usage.test.sql` — the CI job globs
`*.test.sql`, so every numbered file is picked up automatically) creates test users by
inserting into `auth.users` (the `handle_new_user` trigger makes the profile)
and switches actor with `set local role authenticated` + a
`request.jwt.claims` GUC, so `auth.uid()` evaluates RLS exactly as in prod.
The suite carries no `todo` tests. It once tracked two: the R-25 hide-RPC bug,
fixed in #151 (`20260603120000_r25_hide_drops_ref_only.sql`), and a supposed
R-22 UPDATE WITH-CHECK gap that never existed (D-F27) — both blocks were
deleted, the second replaced by a catalogue assertion over `pg_policies`.

Because the schema sat on a reproducible baseline (R-00), `supabase start`
applying from zero also validates migration ordering/idempotency — it is what
caught the `ingredients.sugar_g_per_unit` ordering bug
(`20260523120050_f1_ingredients_submacro_cols`).

**Promoting / required check:** `db-test` is a required status check on
`develop`. To re-derive or change it:
`gh api repos/SGT-Hudson/hudsons-fitness/branches/develop/protection/required_status_checks`.

**R-00 reproducibility check** (manual, not wired into CI): link the Supabase
CLI to prod and diff a from-zero `db reset` against the live schema —
`supabase db reset` then `supabase db diff --linked` (see the **Regen / verify
command** block above). There is no dedicated workflow or script for this on
`develop`; the from-zero migration apply is exercised by the `db-test` job in
`.github/workflows/ci.yml`, while the prod-diff confirmation stays a hands-on CLI
step.

### Tier-4 select-string guard (R-32, D-F28)

The same `db-test` job also runs **Tier-4**: the real client fetch helpers
against the stack it already started, so an invalid PostgREST `.select(...)`
string fails CI rather than production. It is a separate Vitest config
(`vitest.integration.config.ts`, files `src/test/integration/*.itest.ts`) and is
**excluded from `pnpm test`** — that suite stays hermetic and stack-free.

```bash
# needs a running local stack (see Tier-3 above)
export SUPABASE_TEST_ANON_KEY="$(supabase status -o env | sed -n 's/^ANON_KEY="\(.*\)"$/\1/p')"
pnpm test:integration
```

Each of the 20 guarded helpers is invoked with ids that match nothing; PostgREST
validates the select before applying filters, so no seed or auth session is
needed. The error policy is an **allow-list — only `PGRST116`** ("0 rows" from a
`.single()`) passes; any other code (`42703` undefined column, `PGRST200` bad
embed, `PGRST100` parse error) fails the build. A coverage meta-test fails when a
helper carrying an explicit column/embed select is missing from the registry.
The tier **refuses to run against a non-local host** (fail-closed host assertion
in the setup file) and, in CI, extracts the anon key with
`eval "$(supabase status -o env | sed -n 's/^ANON_KEY=/SUPABASE_TEST_ANON_KEY=/p')"`.
On Node 20 the setup polyfills `globalThis.WebSocket` from `ws` (a
devDependency) — delete that block when the project moves to Node 22.

### R-32 e2e smoke (Playwright)

The same `db-test` job also runs the e2e half of R-32: a Playwright smoke
suite (Chromium, mobile viewport) that builds the app against the job's own
stack, seeds `supabase/seed/e2e-fixture.sql`, logs in as the seeded QA user,
and sweeps the 12 spine routes asserting each renders an `<h1>` with no
ErrorBoundary fallback and no console/page errors. Failure artifacts (trace +
screenshots) are uploaded as the `playwright-report` workflow artifact. Local
run: `pnpm test:e2e:local` with the stack up (`pnpm test:e2e` alone assumes
the stack and env vars are already set).
