# Last success of each scheduled job

**Date:** 2026-12-27
**Thread:** operations (extends R-18, cron liveness)
**Type:** schema (one operational table) + edge functions

## Problem

`cron-healthcheck` alerts when `daily_nutrition_history` goes stale, which
covers what every job shares (Vault key, pg_cron, pg_net) and the snapshot
itself. If only `recalculate-tdee`, `weekly-rollover` or `recipe-photo-reap`
breaks, nothing alerts, and calorie targets quietly go out of date.

Nothing that exists can be reused. `cron.job_run_details` only knows that the
HTTP request was queued. `tdee_estimates` goes stale for legitimate reasons.
The other two jobs leave no trace on a healthy run with nothing to do.

## Decisions

1. **One table, one row per job** (`cron_last_success`), service role only.
   Only the last success is kept: a run history has no reader.
2. **The function records it, at the end.** Per-user jobs do not record a run
   in which every user that had work failed. Reads whose error was ignored
   (and so looked like "nothing to do") now fail that user.
3. **Same healthcheck, same ping.** The alert names the late jobs; no new check
   in Healthchecks.io.
4. **Limits:** 36 h for the daily job (one missed run is tolerated, as for the
   snapshot) and 7 days for the weekly ones (the next chance is a week away).
5. **First day:** the migration inserts the rows with `watched_since = now()`
   and no success. The count starts there, and since no limit is shorter than
   the job's period, a job always gets a run before it can be reported.
6. **Failing for some users only** is reported too, by a second date in the same
   row: the last run in which nobody failed. Same limits, so one bad night is
   tolerated. The alert carries no user id; the function's logs do.
