// Last-success record of the cron jobs (`public.cron_last_success`), read by
// cron-healthcheck. Runs under Deno (edge) and Node (vitest).
import type { WatchedJob } from '../../../src/core/liveness.ts';

/** The one call used here; typed by hand so the Deno check needs no SDK types. */
interface SuccessStore {
  from(table: 'cron_last_success'): {
    upsert(row: {
      job: WatchedJob;
      last_success_at: string;
      last_clean_at?: string;
    }): PromiseLike<{ error: { message: string } | null }>;
  };
}

/**
 * Whether a per-user run did its job: false when every user that had work
 * failed. Users with nothing to do count as neither, so they cannot hide it.
 */
export function usersRunSucceeded(done: number, failed: number): boolean {
  return failed === 0 || done > 0;
}

/** The errors supabase-js returns are plain objects, not `Error`s. */
export function errorMessage(err: unknown): string {
  const message = (err as { message?: unknown } | null)?.message;
  return typeof message === 'string' ? message : String(err);
}

/**
 * Call it last, once the work is done. The run is also a clean one unless some
 * users `failed`; if not, `last_clean_at` keeps its old value. A failed write is
 * only logged: the work itself went well, and cron-healthcheck reports the job
 * if it keeps failing.
 */
export async function recordSuccess(
  supabase: SuccessStore,
  job: WatchedJob,
  failed = 0,
): Promise<void> {
  const now = new Date().toISOString();
  const { error } = await supabase
    .from('cron_last_success')
    .upsert({ job, last_success_at: now, ...(failed === 0 && { last_clean_at: now }) });
  if (error) console.error(`cron_last_success: ${job} not recorded: ${error.message}`);
}
