-- Last successful run of each scheduled job, so `cron-healthcheck` can report
-- one that stopped working while the others go on.
--
-- pg_cron cannot tell: a job only queues an HTTP request (pg_net), so
-- cron.job_run_details says "succeeded" whatever the edge function does next.
-- Each function writes `last_success_at` itself once its work is done
-- (supabase/functions/_shared/cron-success.ts). `daily-nutrition-snapshot` is
-- not here: its rows are dated, and the healthcheck already reads them.
--
-- `last_clean_at` is the last success in which no user failed: a job can run
-- every night and still fail for the same person every time.
--
-- `watched_since` is where the count starts for a job with no success yet, so
-- it gets a scheduled run before it can be reported as late.
--
-- Service role only: RLS on with no policies, and no grant to the app roles.
--
-- Order in production: apply this first, then deploy the three job functions,
-- then `cron-healthcheck`, which fails if the table does not exist.
create table public.cron_last_success (
  job text primary key,
  watched_since timestamptz not null default now(),
  last_success_at timestamptz,
  last_clean_at timestamptz
);

alter table public.cron_last_success enable row level security;
revoke all on public.cron_last_success from public, anon, authenticated;
grant select, insert, update on public.cron_last_success to service_role;

insert into public.cron_last_success (job) values
  ('recalculate-tdee'),
  ('weekly-rollover'),
  ('recipe-photo-reap');

-- Rollback (manual, if ever needed): redeploy the previous functions, then
--   drop table public.cron_last_success;
