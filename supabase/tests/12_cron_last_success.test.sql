-- Tier-3 — public.cron_last_success: written by the cron edge functions and
-- read by cron-healthcheck, both with the service role. No app role gets in.

begin;
select * from no_plan();

select ok(
  (select relrowsecurity from pg_class where oid = 'public.cron_last_success'::regclass),
  'RLS is enabled'
);
select is_empty(
  $$ select 1 from pg_policies where schemaname = 'public' and tablename = 'cron_last_success' $$,
  'no policy opens it to an app role'
);
select is_empty(
  $$ select r, p from unnest(array['anon', 'authenticated']) r,
       unnest(array['select', 'insert', 'update', 'delete', 'truncate']) p
      where has_table_privilege(r, 'public.cron_last_success', p) $$,
  'anon and authenticated hold no privilege on it'
);

-- A job scheduled without a row here would be reported from its first check.
select set_eq(
  $$ select job from public.cron_last_success $$,
  $$ select substring(command from 'invoke_edge_function\(''([a-z0-9-]+)''\)') from cron.job
      where jobname not in ('cron-healthcheck', 'daily-nutrition-snapshot') $$,
  'every scheduled job that needs one has its row'
);
select is_empty(
  $$ select job from public.cron_last_success where last_success_at is not null or last_clean_at is not null or watched_since is null $$,
  'the migration starts the count and claims no success'
);

-- What `recordSuccess` does through PostgREST.
set local role service_role;
select lives_ok(
  $$ insert into public.cron_last_success (job, last_success_at)
       values ('recalculate-tdee', '2026-01-02 03:00:00+00')
       on conflict (job) do update set last_success_at = excluded.last_success_at $$,
  'the service role records a success'
);
select is(
  (select last_success_at from public.cron_last_success where job = 'recalculate-tdee'),
  '2026-01-02 03:00:00+00'::timestamptz,
  'and reads it back'
);
-- A run in which some users fail does not send `last_clean_at`: it must stay.
select lives_ok(
  $$ update public.cron_last_success set last_clean_at = '2026-01-01 03:00:00+00' where job = 'recalculate-tdee';
     insert into public.cron_last_success (job, last_success_at)
       values ('recalculate-tdee', '2026-01-03 03:00:00+00')
       on conflict (job) do update set last_success_at = excluded.last_success_at $$,
  'the service role records a run in which some users failed'
);
select is(
  (select last_clean_at from public.cron_last_success where job = 'recalculate-tdee'),
  '2026-01-01 03:00:00+00'::timestamptz,
  'and the last clean run stays'
);
reset role;

select * from finish();
rollback;
