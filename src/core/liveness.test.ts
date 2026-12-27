import { describe, it, expect } from 'vitest';
import {
  daysBetweenISO,
  evaluateFreshness,
  evaluateJobs,
  decideAlert,
  JOB_MAX_AGE_HOURS,
  STALE_AFTER_DAYS,
  type FreshnessResult,
} from '@/core/liveness';

// R-18 / D-F5 — deterministic freshness-predicate tests. No wall clock is
// read: every `todayISO` is passed explicitly (frozen-clock pattern).

describe('daysBetweenISO', () => {
  it('counts whole calendar days, to - from', () => {
    expect(daysBetweenISO('2026-05-16', '2026-05-18')).toBe(2);
    expect(daysBetweenISO('2026-05-18', '2026-05-18')).toBe(0);
  });

  it('is negative when "to" precedes "from" (future data)', () => {
    expect(daysBetweenISO('2026-05-20', '2026-05-18')).toBe(-2);
  });

  it('is DST-immune (UTC midnights) across the Madrid spring-forward', () => {
    // Europe/Madrid DST change 2026-03-29; a wall-clock-based diff could be
    // off by an hour and round wrong. UTC-midnight diff stays exact.
    expect(daysBetweenISO('2026-03-28', '2026-03-30')).toBe(2);
  });

  it('counts across month and year boundaries', () => {
    expect(daysBetweenISO('2026-01-30', '2026-02-02')).toBe(3);
    expect(daysBetweenISO('2025-12-31', '2026-01-01')).toBe(1);
  });
});

describe('evaluateFreshness — daily_history (threshold 2d)', () => {
  it('fresh: yesterday (inherent 1-day snapshot lag) is OK', () => {
    const r = evaluateFreshness({
      table: 'daily_history',
      latestISO: '2026-05-17',
      todayISO: '2026-05-18',
    });
    expect(r.ageDays).toBe(1);
    expect(r.stale).toBe(false);
    expect(r.reason).toBe('ok');
  });

  it('one missed daily run (age 2) is exactly at threshold → still OK (anti-flap)', () => {
    const r = evaluateFreshness({
      table: 'daily_history',
      latestISO: '2026-05-16',
      todayISO: '2026-05-18',
    });
    expect(r.ageDays).toBe(2);
    expect(r.stale).toBe(false);
  });

  it('two consecutive missed runs (age 3 > 2) → STALE', () => {
    const r = evaluateFreshness({
      table: 'daily_history',
      latestISO: '2026-05-15',
      todayISO: '2026-05-18',
    });
    expect(r.ageDays).toBe(3);
    expect(r.stale).toBe(true);
    expect(r.reason).toBe('stale');
  });

  it('empty table is treated as stale with reason "empty"', () => {
    const r = evaluateFreshness({
      table: 'daily_history',
      latestISO: null,
      todayISO: '2026-05-18',
    });
    expect(r.stale).toBe(true);
    expect(r.reason).toBe('empty');
    expect(r.ageDays).toBeNull();
  });

  it('future row (clock skew / backfill) is never stale', () => {
    const r = evaluateFreshness({
      table: 'daily_history',
      latestISO: '2026-05-20',
      todayISO: '2026-05-18',
    });
    expect(r.ageDays).toBe(-2);
    expect(r.stale).toBe(false);
  });
});

describe('evaluateFreshness — tdee_estimates (lenient threshold 4d)', () => {
  it('age 4 is at threshold → OK', () => {
    const r = evaluateFreshness({
      table: 'tdee_estimates',
      latestISO: '2026-05-14',
      todayISO: '2026-05-18',
    });
    expect(r.ageDays).toBe(4);
    expect(r.stale).toBe(false);
  });

  it('age 5 > 4 → stale', () => {
    const r = evaluateFreshness({
      table: 'tdee_estimates',
      latestISO: '2026-05-13',
      todayISO: '2026-05-18',
    });
    expect(r.stale).toBe(true);
  });

  it('uses the configured constant, not a literal', () => {
    expect(STALE_AFTER_DAYS.daily_history).toBe(2);
    expect(STALE_AFTER_DAYS.tdee_estimates).toBe(4);
  });
});

describe('decideAlert — rollup', () => {
  const fresh = (table: 'daily_history' | 'tdee_estimates'): FreshnessResult => ({
    table,
    latestISO: '2026-05-17',
    ageDays: 1,
    thresholdDays: STALE_AFTER_DAYS[table],
    stale: false,
    reason: 'ok',
  });
  const stale = (table: 'daily_history' | 'tdee_estimates'): FreshnessResult => ({
    table,
    latestISO: '2026-05-10',
    ageDays: 8,
    thresholdDays: STALE_AFTER_DAYS[table],
    stale: true,
    reason: 'stale',
  });

  it('all fresh → no alert', () => {
    const d = decideAlert([fresh('daily_history'), fresh('tdee_estimates')]);
    expect(d.alert).toBe(false);
    expect(d.message).toContain('cron liveness OK');
  });

  it('stale daily_history → ALERT (primary signal)', () => {
    const d = decideAlert([stale('daily_history'), fresh('tdee_estimates')]);
    expect(d.alert).toBe(true);
    expect(d.message).toContain('CRON LIVENESS ALERT');
  });

  it('stale tdee only (daily fresh) → NO alert, but noted in message', () => {
    const d = decideAlert([fresh('daily_history'), stale('tdee_estimates')]);
    expect(d.alert).toBe(false);
    expect(d.message).toContain('tdee_estimates is stale');
    expect(d.message).not.toContain('CRON LIVENESS ALERT');
  });

  it('both stale → ALERT', () => {
    const d = decideAlert([stale('daily_history'), stale('tdee_estimates')]);
    expect(d.alert).toBe(true);
  });

  it('empty daily_history → ALERT', () => {
    const empty: FreshnessResult = {
      table: 'daily_history',
      latestISO: null,
      ageDays: null,
      thresholdDays: 2,
      stale: true,
      reason: 'empty',
    };
    const d = decideAlert([empty, fresh('tdee_estimates')]);
    expect(d.alert).toBe(true);
    expect(d.message).toContain('daily_history=EMPTY');
  });
});

describe('evaluateJobs — last success per job', () => {
  // 2026-07-13 is a Monday. Schedules (UTC): tdee daily 03:00, rollover Monday
  // 02:00, photo reap Sunday 05:00; the check runs daily at 06:00.
  const check = (day: string) => new Date(`${day}T06:00:00Z`);
  const row = (
    job: string,
    lastSuccessAt: string | null,
    watchedSince = '2026-01-01T00:00:00Z',
    lastCleanAt: string | null = lastSuccessAt,
  ) => ({ job, lastSuccessAt, lastCleanAt, watchedSince });
  const overdue = (rows: ReturnType<typeof row>[], now: Date) =>
    evaluateJobs(rows, now)
      .filter((r) => r.overdue)
      .map((r) => r.job);
  const upToDate = [
    row('recalculate-tdee', '2026-07-19T03:00:05Z'),
    row('weekly-rollover', '2026-07-13T02:00:05Z'),
    row('recipe-photo-reap', '2026-07-19T05:00:05Z'),
  ];

  it('all up to date → none overdue, even the day before the next weekly run', () => {
    expect(overdue(upToDate, check('2026-07-19'))).toEqual([]);
  });

  it('daily: one missed run is tolerated, two are not', () => {
    const rows = [row('recalculate-tdee', '2026-07-17T03:00:05Z'), ...upToDate.slice(1)];
    expect(overdue(rows, check('2026-07-18'))).toEqual([]);
    expect(overdue(rows, check('2026-07-19'))).toEqual(['recalculate-tdee']);
  });

  it('weekly: a missed run is overdue the same morning', () => {
    const daily = row('recalculate-tdee', '2026-07-20T03:00:05Z');
    expect(overdue([daily, ...upToDate.slice(1)], check('2026-07-20'))).toEqual([
      'weekly-rollover',
    ]);
    const reapMissed = [daily, row('weekly-rollover', '2026-07-20T02:00:05Z')];
    expect(
      overdue([...reapMissed, row('recipe-photo-reap', '2026-07-12T05:00:05Z')], check('2026-07-19')),
    ).toEqual(['recipe-photo-reap']);
  });

  it('no success yet: counts from when the job started being watched', () => {
    const rows = Object.keys(JOB_MAX_AGE_HOURS).map((j) => row(j, null, '2026-07-15T20:00:00Z'));
    expect(overdue(rows, check('2026-07-16'))).toEqual([]);
    expect(overdue(rows, check('2026-07-17'))).toEqual([]);
    expect(overdue(rows, check('2026-07-18'))).toEqual(['recalculate-tdee']);
    expect(overdue(rows, check('2026-07-23')).sort()).toEqual(Object.keys(JOB_MAX_AGE_HOURS).sort());
  });

  it('a job with no row, or an unreadable date, is overdue', () => {
    expect(overdue(upToDate.slice(1), check('2026-07-19'))).toEqual(['recalculate-tdee']);
    expect(overdue([row('recalculate-tdee', 'nonsense'), ...upToDate.slice(1)], check('2026-07-19'))).toEqual([
      'recalculate-tdee',
    ]);
  });

  const partial = (rows: ReturnType<typeof row>[], now: Date) =>
    evaluateJobs(rows, now)
      .filter((r) => r.partial)
      .map((r) => r.job);

  it('daily: failing for some users is tolerated one night, not two', () => {
    const tdee = (lastRun: string) => [
      row('recalculate-tdee', lastRun, undefined, '2026-07-17T03:00:05Z'),
      ...upToDate.slice(1),
    ];
    expect(partial(tdee('2026-07-18T03:00:05Z'), check('2026-07-18'))).toEqual([]);
    const second = tdee('2026-07-19T03:00:05Z');
    expect(partial(second, check('2026-07-19'))).toEqual(['recalculate-tdee']);
    expect(overdue(second, check('2026-07-19'))).toEqual([]);
  });

  it('weekly: failing for some users is reported the same morning', () => {
    const rows = [
      row('recalculate-tdee', '2026-07-20T03:00:05Z'),
      row('weekly-rollover', '2026-07-20T02:00:05Z', undefined, '2026-07-13T02:00:05Z'),
      upToDate[2],
    ];
    expect(partial(rows, check('2026-07-20'))).toEqual(['weekly-rollover']);
  });

  it('a job that stopped is reported once, as stopped', () => {
    const rows = [row('recalculate-tdee', '2026-07-10T03:00:05Z'), ...upToDate.slice(1)];
    expect(overdue(rows, check('2026-07-19'))).toEqual(['recalculate-tdee']);
    expect(partial(rows, check('2026-07-19'))).toEqual([]);
  });

  it('no clean run yet: counts from when the job started being watched', () => {
    const rows = [
      row('recalculate-tdee', '2026-07-18T03:00:05Z', '2026-07-15T20:00:00Z', null),
      ...upToDate.slice(1),
    ];
    expect(partial(rows, check('2026-07-16'))).toEqual([]);
    expect(partial(rows, check('2026-07-18'))).toEqual(['recalculate-tdee']);
  });

  it('decideAlert alerts on a job that keeps failing for some users', () => {
    const fresh = evaluateFreshness({
      table: 'daily_history',
      latestISO: '2026-07-18',
      todayISO: '2026-07-19',
    });
    const since = (lastCleanAt: string | null) =>
      decideAlert(
        [fresh],
        evaluateJobs(
          [
            row('recalculate-tdee', '2026-07-19T03:00:05Z', '2026-07-01T00:00:00Z', lastCleanAt),
            ...upToDate.slice(1),
          ],
          check('2026-07-19'),
        ),
      );
    expect(since('2026-07-17T03:00:05Z').alert).toBe(true);
    expect(since('2026-07-17T03:00:05Z').message).toContain(
      'CRON LIVENESS ALERT: recalculate-tdee keeps failing for some users since 2026-07-17T03:00:05Z',
    );
    expect(since(null).message).toContain(
      'recalculate-tdee keeps failing for some users since it is watched',
    );
  });

  it('decideAlert alerts on an overdue job with fresh tables, and names it', () => {
    const fresh = evaluateFreshness({
      table: 'daily_history',
      latestISO: '2026-07-18',
      todayISO: '2026-07-19',
    });
    const ok = decideAlert([fresh], evaluateJobs(upToDate, check('2026-07-19')));
    expect(ok.alert).toBe(false);
    expect(ok.message).toContain('cron liveness OK');

    const never = [row('recalculate-tdee', null, '2026-07-01T00:00:00Z'), ...upToDate.slice(1)];
    const d = decideAlert([fresh], evaluateJobs(never, check('2026-07-19')));
    expect(d.alert).toBe(true);
    expect(d.message).toContain('CRON LIVENESS ALERT: recalculate-tdee has never succeeded');
    expect(d.message).not.toContain('daily_nutrition_history is stale');
  });
});
