// The per-job success record end to end, without a stack: the real handlers
// run in Node with a stubbed `Deno` and a fake Supabase client. What is
// checked is whether each job says "done" only when it did its work, and
// whether cron-healthcheck names the job that stopped.
import { readdirSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JOB_MAX_AGE_HOURS, type WatchedJob } from '@/core/liveness';
import { usersRunSucceeded } from './cron-success.ts';

interface Query {
  table: string;
  op: 'select' | 'upsert' | 'rpc' | 'list' | 'remove';
  eq: Record<string, unknown>;
  row?: Record<string, unknown>;
}
interface Reply {
  data?: unknown;
  error?: { message: string } | null;
  count?: number;
}

const FAIL: Reply = { data: null, error: { message: 'boom' } };
const NOW = new Date('2026-07-15T06:00:00Z'); // a Wednesday, healthcheck time

let respond: (q: Query) => Reply = () => ({ data: [] });
let queries: Query[] = [];

function run(q: Query): Reply {
  queries.push(q);
  return { data: null, error: null, ...respond(q) };
}

/** Chainable stand-in for a PostgREST query: every filter returns itself. */
function builder(table: string) {
  const q: Query = { table, op: 'select', eq: {} };
  const b: Record<string, unknown> = {
    eq: (col: string, v: unknown) => ((q.eq[col] = v), b),
    upsert: (row: Record<string, unknown>) => ((q.op = 'upsert'), (q.row = row), b),
    then: (ok: (r: Reply) => unknown, ko: (e: unknown) => unknown) =>
      Promise.resolve(run(q)).then(ok, ko),
  };
  for (const m of ['select', 'not', 'in', 'lt', 'lte', 'gte', 'order', 'limit', 'maybeSingle']) {
    b[m] = () => b;
  }
  return b;
}

vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: builder,
    rpc: (name: string, args: Record<string, unknown>) =>
      Promise.resolve(run({ table: name, op: 'rpc', eq: args })),
    storage: {
      from: (bucket: string) => ({
        list: () => Promise.resolve(run({ table: bucket, op: 'list', eq: {} })),
        remove: () => Promise.resolve(run({ table: bucket, op: 'remove', eq: {} })),
      }),
    },
  }),
}));

const env: Record<string, string> = {
  SUPABASE_URL: 'http://localhost',
  SUPABASE_SECRET_KEYS: '{"default":"sb_secret_test"}',
  HC_PING_URL: 'https://hc.example/key',
};

async function invoke(load: () => Promise<unknown>): Promise<Response> {
  let handler: ((req: Request) => Promise<Response>) | undefined;
  vi.stubGlobal('Deno', {
    env: { get: (name: string) => env[name] },
    serve: (h: typeof handler) => (handler = h),
  });
  vi.resetModules();
  await load();
  return handler!(
    new Request('http://localhost', {
      method: 'POST',
      headers: { apikey: 'sb_secret_test' },
      body: '{}',
    }),
  );
}

const jobs: Record<WatchedJob, () => Promise<unknown>> = {
  'recalculate-tdee': () => import('../recalculate-tdee/index.ts'),
  'weekly-rollover': () => import('../weekly-rollover/index.ts'),
  'recipe-photo-reap': () => import('../recipe-photo-reap/index.ts'),
};
const healthcheck = () => import('../cron-healthcheck/index.ts');

const recorded = () =>
  queries.filter((q) => q.table === 'cron_last_success' && q.op === 'upsert').map((q) => q.row);

/** What a run in which nobody failed writes. */
const clean = (job: WatchedJob) => ({
  job,
  last_success_at: NOW.toISOString(),
  last_clean_at: NOW.toISOString(),
});

let ping: ReturnType<typeof vi.fn>;

beforeEach(() => {
  queries = [];
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
  ping = vi.fn(() => Promise.resolve(new Response()));
  vi.stubGlobal('fetch', ping);
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockReturnValue();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('usersRunSucceeded', () => {
  it('fails only when every user that had work failed', () => {
    expect(usersRunSucceeded(2, 0)).toBe(true);
    expect(usersRunSucceeded(1, 1)).toBe(true);
    expect(usersRunSucceeded(0, 0)).toBe(true); // nobody had work
    expect(usersRunSucceeded(0, 1)).toBe(false);
  });
});

describe('recalculate-tdee records a success only when it did its work', () => {
  const profiles = ['a', 'b', 'idle'].map((id) => ({ id, initial_weight_kg: 80 }));
  /** `a` and `b` have a phase, `idle` has none. `broken` queries fail. */
  const db = (broken: (q: Query) => boolean) => (q: Query): Reply => {
    if (broken(q)) return FAIL;
    if (q.table === 'profiles') return { data: profiles };
    if (q.table === 'phases') return { count: q.eq.user_id === 'idle' ? 0 : 1 };
    if (q.table === 'tdee_state' || q.table === 'body_measurements') return { data: null };
    return { data: [] };
  };

  it('records it', async () => {
    respond = db(() => false);
    await invoke(jobs['recalculate-tdee']);
    expect(recorded()).toEqual([clean('recalculate-tdee')]);
  });

  it('records it, but not as a clean run, when one of two users fails, and logs that user', async () => {
    respond = db((q) => q.table === 'tdee_state' && q.eq.user_id === 'a');
    await invoke(jobs['recalculate-tdee']);
    expect(recorded()).toEqual([
      { job: 'recalculate-tdee', last_success_at: NOW.toISOString() },
    ]);
    expect(vi.mocked(console.error).mock.calls).toEqual([
      ['recalculate-tdee failed for user a: boom'],
    ]);
  });

  it.each([
    ['the estimates cannot be written', (q: Query) => q.table === 'tdee_estimates'],
    ['the phases cannot be read', (q: Query) => q.table === 'phases'],
    ['the weigh-ins cannot be read', (q: Query) => q.table === 'body_measurements'],
    ['the profiles cannot be read', (q: Query) => q.table === 'profiles'],
  ])('does not record it when %s for anyone', async (_, broken) => {
    respond = db(broken);
    await invoke(jobs['recalculate-tdee']);
    expect(recorded()).toEqual([]);
  });

  it('does not record it when the weigh-ins fail on a restart after a long gap', async () => {
    const state = { last_updated_on: '2025-01-01', trend_weight_kg: 80, expenditure_kcal: 2500 };
    respond = (q) =>
      q.table === 'tdee_state' && q.op === 'select'
        ? { data: { ...state, cov_ww: 1, cov_we: 0, cov_ee: 1, observations_count: 9 } }
        : db((x) => x.table === 'body_measurements')(q);
    await invoke(jobs['recalculate-tdee']);
    expect(recorded()).toEqual([]);
  });
});

describe('weekly-rollover records a success only when it did its work', () => {
  /** `planned` already has the week; `a` and `b` need it from their template. */
  const db = (broken: (q: Query) => boolean) => (q: Query): Reply => {
    if (broken(q)) return FAIL;
    if (q.table === 'profiles') return { data: [{ id: 'planned' }, { id: 'a' }, { id: 'b' }] };
    if (q.table === 'meal_plan_weeks') {
      if ('week_start' in q.eq) return { data: q.eq.user_id === 'planned' ? { id: 'w' } : null };
      return { data: { source_template_id: 't' } };
    }
    return { data: 'new-week' };
  };

  it('records it', async () => {
    respond = db(() => false);
    await invoke(jobs['weekly-rollover']);
    expect(recorded()).toEqual([clean('weekly-rollover')]);
  });

  it('records it, but not as a clean run, when one of two users fails, and logs that user', async () => {
    respond = db((q) => q.op === 'rpc' && q.eq.p_user_id === 'a');
    await invoke(jobs['weekly-rollover']);
    expect(recorded()).toEqual([{ job: 'weekly-rollover', last_success_at: NOW.toISOString() }]);
    expect(vi.mocked(console.error).mock.calls).toEqual([
      ['weekly-rollover failed for user a: boom'],
    ]);
  });

  it.each([
    ['no week can be created', (q: Query) => q.op === 'rpc'],
    ['existing weeks cannot be read', (q: Query) => 'week_start' in q.eq],
    [
      'the previous template cannot be read',
      (q: Query) => q.table === 'meal_plan_weeks' && !('week_start' in q.eq),
    ],
    ['the profiles cannot be read', (q: Query) => q.table === 'profiles'],
  ])('does not record it when %s', async (_, broken) => {
    respond = db(broken);
    await invoke(jobs['weekly-rollover']);
    expect(recorded()).toEqual([]);
  });
});

describe('recipe-photo-reap records a success only when it did its work', () => {
  const orphan = [{ name: '00000000-0000-4000-8000-000000000001' }];
  const db = (broken: Query['op'] | null) => (q: Query): Reply => {
    if (q.op === broken) return FAIL;
    return { data: q.op === 'list' ? orphan : [] };
  };

  it('records it', async () => {
    respond = db(null);
    await invoke(jobs['recipe-photo-reap']);
    expect(recorded()).toEqual([clean('recipe-photo-reap')]);
  });

  it.each(['list', 'select', 'remove'] as const)('does not record it when %s fails', async (op) => {
    respond = db(op);
    await invoke(jobs['recipe-photo-reap']);
    expect(recorded()).toEqual([]);
  });
});

describe('cron-healthcheck watches each job', () => {
  type Row = {
    job: string;
    last_success_at: string | null;
    last_clean_at: string | null;
    watched_since: string;
  };
  const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();
  /** Normal ages on a Wednesday at 06:00 UTC. */
  const healthy: Record<WatchedJob, number> = {
    'recalculate-tdee': 3,
    'weekly-rollover': 52,
    'recipe-photo-reap': 73,
  };
  const rows = (ages: Record<string, number>): Row[] =>
    Object.entries(ages).map(([job, h]) => ({
      job,
      last_success_at: hoursAgo(h),
      last_clean_at: hoursAgo(h),
      watched_since: hoursAgo(5000),
    }));
  const db = (jobRows: Row[] | null) => (q: Query): Reply => {
    if (q.table === 'cron_last_success') return jobRows ? { data: jobRows } : FAIL;
    return { data: { logged_on: '2026-07-14', computed_on: '2026-07-14' } };
  };
  const pinged = () => ping.mock.calls.map(([url, init]) => ({ url, body: String(init.body) }));

  it('is healthy with every job up to date, and pings once', async () => {
    respond = db(rows(healthy));
    const res = await invoke(healthcheck);
    expect(res.status).toBe(200);
    expect(pinged().map((p) => p.url)).toEqual(['https://hc.example/key']);
  });

  it.each(Object.keys(JOB_MAX_AGE_HOURS) as WatchedJob[])(
    'fails on the same check and names %s when only that one stopped',
    async (stopped) => {
      respond = db(rows({ ...healthy, [stopped]: 24 * 9 }));
      const res = await invoke(healthcheck);
      expect(res.status).toBe(503);
      expect(pinged()).toHaveLength(1);
      expect(pinged()[0].url).toBe('https://hc.example/key/fail');
      const { message } = JSON.parse(pinged()[0].body);
      const headline = message.split('[')[0];
      expect(headline).toContain(stopped);
      for (const other of Object.keys(healthy)) {
        if (other !== stopped) expect(headline).not.toContain(other);
      }
    },
  );

  it('fails and says so when a job runs but keeps failing for some users', async () => {
    respond = db(
      rows(healthy).map((r) =>
        r.job === 'recalculate-tdee' ? { ...r, last_clean_at: hoursAgo(51) } : r,
      ),
    );
    expect((await invoke(healthcheck)).status).toBe(503);
    const { message } = JSON.parse(pinged()[0].body);
    expect(message.split('[')[0]).toContain('recalculate-tdee keeps failing for some users');
  });

  it('is healthy right after the deploy, with no success recorded yet', async () => {
    respond = db(
      Object.keys(healthy).map((job) => ({
        job,
        last_success_at: null,
        last_clean_at: null,
        watched_since: hoursAgo(10),
      })),
    );
    expect((await invoke(healthcheck)).status).toBe(200);
  });

  it('fails when the record itself cannot be read', async () => {
    respond = db(null);
    expect((await invoke(healthcheck)).status).toBe(503);
    expect(pinged()[0].url).toBe('https://hc.example/key/fail');
  });
});

describe('every scheduled job is watched', () => {
  const root = new URL('../../../', import.meta.url);
  const schedules = new Map<string, string>();
  for (const file of readdirSync(new URL('supabase/migrations/', root)).sort()) {
    const sql = readFileSync(new URL(`supabase/migrations/${file}`, root), 'utf8');
    const re =
      /cron\.schedule\(\s*'[^']+',\s*'([^']+)',[^;]*?invoke_edge_function\('([a-z0-9-]+)'\)/g;
    for (const m of sql.matchAll(re)) schedules.set(m[2], m[1]);
  }

  it('through its own success, except the snapshot (dated rows) and the check itself', () => {
    const others = ['cron-healthcheck', 'daily-nutrition-snapshot'];
    expect([...schedules.keys()].filter((fn) => !others.includes(fn)).sort()).toEqual(
      Object.keys(JOB_MAX_AGE_HOURS).sort(),
    );
  });

  // A limit of at least one period means a job always gets a scheduled run
  // before it can be reported, counting from its row's `watched_since`.
  it.each(Object.entries(JOB_MAX_AGE_HOURS))('%s gets a full period first', (job, maxHours) => {
    const cron = schedules.get(job)!;
    const period = /^\d+ \d+ \* \* \*$/.test(cron) ? 24 : /^\d+ \d+ \* \* \d$/.test(cron) ? 168 : NaN;
    expect(maxHours).toBeGreaterThanOrEqual(period);
    expect(maxHours).toBeLessThan(period * 2);
  });
});
