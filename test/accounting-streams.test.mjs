import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateWork,
  requiredContext,
  localDayInterval,
  expandCalculationContext,
  addLocalDays,
} from '../dist/index.js';
import { AccountingDates } from '../dist/accounting-dates.js';
import { createDayBoundaryResolver, startOfLocalDate } from '../dist/time.js';
import { prepareAccountingContext, assignmentContext } from '../dist/accounting-context.js';
import { calculatePreparedWork } from '../dist/accounting.js';
import { sweepTime } from '../dist/accounting-sweep.js';
import { assignment, record, facts, query, HOUR, MONDAY } from './fixtures.mjs';

test('ordered and overlapping streams share exact half-open boundaries and stable snapshots', () => {
  const spans = [];
  const add = (id, kind, startMs, endMs) =>
    spans.push({ kind, startMs, endMs, source: record(id, startMs, endMs) });
  // Ordered, disjoint work and breaks; nested, out-of-order expected and standby.
  add('a', 'work', 10, 20);
  add('b', 'work', 20, 30);
  add('c', 'work', 100, 120);
  add('break', 'break', 30, 40);
  add('later', 'expected', 24, 26);
  add('outer', 'expected', 5, 50);
  add('tie', 'expected', 5, 18);
  add('nested', 'expected', 7, 9);
  add('standby-late', 'standby', 110, 130);
  add('standby-early', 'standby', 100, 120);
  const cuts = [0, 5, 7, 7, 15, 20, 50, 55, 60, 70, 100, 110, 120, 130, 140];
  const original = [...spans];
  const slices = [...sweepTime(spans, cuts)];
  assert.deepEqual(spans, original);
  const boundaries = [...new Set([...cuts, ...spans.flatMap((s) => [s.startMs, s.endMs])])].sort(
    (a, b) => a - b,
  );
  const expected = [];
  for (let i = 0; i < boundaries.length - 1; i++) {
    const startMs = boundaries[i],
      endMs = boundaries[i + 1];
    const slice = { startMs, endMs };
    let nonempty = false;
    for (const [field, kind] of [
      ['work', 'work'],
      ['standby', 'standby'],
      ['breaks', 'break'],
      ['expected', 'expected'],
      ['exceptions', 'exception'],
    ]) {
      slice[field] = spans
        .filter((s) => s.kind === kind && s.startMs <= startMs && s.endMs >= endMs)
        .sort((a, b) => a.startMs - b.startMs);
      nonempty ||= slice[field].length > 0;
    }
    if (nonempty) expected.push(slice);
  }
  assert.deepEqual(slices, expected);
  assert.ok(!slices.some((s) => s.startMs >= 50 && s.endMs <= 100));
  assert.equal(slices[0].expected[0].source.id, 'outer');
});

test('cached exact midnight resolution preserves skipped days, DST, non-hour offsets and date extremes', () => {
  const cases = [
    ['Asia/Bangkok', '2026-12-07', 4],
    ['America/New_York', '2026-03-07', 4],
    ['America/New_York', '2026-10-31', 4],
    ['Australia/Lord_Howe', '2026-04-04', 4],
    ['Asia/Kathmandu', '2026-12-07', 3],
    ['Pacific/Apia', '2011-12-29', 4],
    ['America/Sao_Paulo', '2018-11-03', 4],
    ['UTC', '0001-01-01', 2],
    ['Asia/Bangkok', '9999-12-30', 2],
  ];
  for (const [zone, first, count] of cases) {
    const resolver = createDayBoundaryResolver(zone);
    const period = localDayInterval(first, zone);
    const cached = new AccountingDates(period);
    for (let i = 0; i < count; i++) {
      const date = addLocalDays(first, i);
      const exact = localDayInterval(date, zone);
      assert.deepEqual(resolver.day(date), exact, zone + ': ' + date);
      assert.equal(resolver.start(date), startOfLocalDate(date, zone));
      assert.deepEqual(cached.day(date, zone), exact);
      assert.equal(cached.start(date, zone), exact.startMs);
      assert.equal(
        cached.rosterDayMatches(date, zone),
        exact.startMs < exact.endMs && exact.startMs < period.endMs && period.startMs < exact.endMs,
      );
      if (exact.startMs < exact.endMs && date >= '1900-01-08' && date <= '9999-12-20') {
        for (const weekly of [true, false]) {
          const period = { startMs: exact.startMs + 1, endMs: exact.endMs - 1 };
          assert.deepEqual(
            cached.expand(period, zone, 1, weekly ? { kind: 'week' } : undefined),
            expandCalculationContext({
              period,
              timeZone: zone,
              weekStartsOn: 1,
              countingPeriod: weekly ? { kind: 'week' } : undefined,
            }),
          );
        }
      }
    }
  }
});

test('direct break-gap emission preserves union, paid-break conflicts and threshold partition', () => {
  const start = MONDAY + 8 * HOUR,
    end = start + 10 * HOUR;
  // Unordered and overlapping breaks are legal inputs to the pure reconciliation
  // path; the ordinary mutation API still validates its canonical records.
  const breaks = [
    { startMs: start + 4 * HOUR, endMs: start + 6 * HOUR, paid: true },
    { startMs: start + 8 * HOUR, endMs: start + 9 * HOUR, paid: false },
    { startMs: start + 3 * HOUR, endMs: start + 5 * HOUR, paid: false },
  ];
  const input = facts(
    {
      assignments: [assignment('plan', start, end, { breaks })],
      records: [
        record('actual', start, end, {
          breaks,
          assignmentId: 'plan',
          activityId: 'opd',
          classificationCodes: ['clinic', 'clinic'],
        }),
      ],
    },
    {
      dailyOvertime: { thresholdMinutes: 240 },
      periodOvertime: { thresholdMinutes: 180 },
      creditPaidBreaks: true,
    },
  );
  const period = query(start, end);
  const plan = prepareAccountingContext({
    query: period,
    arrangements: input.arrangements,
    policies: input.policies,
  });
  const context = assignmentContext(plan, input.exceptions);
  assert.deepEqual(
    context,
    requiredContext({
      query: period,
      arrangements: input.arrangements,
      policies: input.policies,
      exceptions: input.exceptions,
    }),
  );
  const full = calculateWork({ facts: input, query: period, context });
  assert.deepEqual(calculatePreparedWork(input, plan, context, false), { ...full, entries: [] });
  assert.deepEqual(calculatePreparedWork(input, plan, context, false, true), {
    ...full,
    entries: [],
    issues: [],
    inputs: [],
  });
  const s = full.summaries[0];
  assert.equal(s.plannedWorkMs, 6 * HOUR);
  assert.equal(s.workedMs, 6 * HOUR);
  assert.equal(s.breakMs, 4 * HOUR);
  assert.equal(s.paidBreakMs, HOUR);
  assert.equal(s.disputedBreakMs, HOUR);
  assert.equal(s.creditedBreakMs, HOUR);
  assert.equal(s.creditedMs, 7 * HOUR);
  assert.equal(s.regularMs, 3 * HOUR);
  assert.equal(s.periodOvertimeMs, HOUR);
  assert.equal(s.dailyOvertimeMs, 2 * HOUR);
  assert.equal(s.byCode.clinic, 6 * HOUR);
  assert.equal(s.byActivity.opd, 6 * HOUR);
  assert.equal(s.workedDutyCount, 1);
  assert.ok(full.issues.some((i) => i.code === 'break-treatment-conflict'));
  assert.equal(breaks[0].startMs, start + 4 * HOUR);
});
