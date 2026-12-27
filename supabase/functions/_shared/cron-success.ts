// Last-success record of the cron jobs (`public.cron_last_success`), read by
// cron-healthcheck. Runs under Deno (edge) and Node (vitest).
import type { WatchedJob } from '../../../src/core/liveness.ts';

/** The one call used here; typed by hand so the Deno check needs no SDK types. */
interface SuccessStore {
  from(table: 'cron_last_success'): {
    upsert(row: { job: WatchedJob; last_success_at: string }): PromiseLike<{
      error: { message: string } | null;
    }>;
  };
}

/**
 * Whether a per-user run did its job: false when every user that had work
 * failed. Users with nothing to do count as neither, so they cannot hide it.
 */
export function usersRunSucceeded(done: number, failed: number): boolean {
  return failed === 0 || done > 0;
}

/**
 * Call it last, once the work is done. A failed write is only logged: the work
 * itself went well, and cron-healthcheck reports the job if it keeps failing.
 */
export async function recordSuccess(supabase: SuccessStore, job: WatchedJob): Promise<void> {
  const { error } = await supabase
    .from('cron_last_success')
    .upsert({ job, last_success_at: new Date().toISOString() });
  if (error) console.error(`cron_last_success: ${job} not recorded: ${error.message}`);
}
