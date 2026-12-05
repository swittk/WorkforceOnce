import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateWork,
  requiredContext,
  expandCalculationContext,
  localDayInterval,
  createWorkforce,
  createMemoryStore,
  executeCommand,
} from '../dist/index.js';
import { calculatePreparedWork } from '../dist/accounting.js';
import { prepareAccountingContext, assignmentContext } from '../dist/accounting-context.js';
import {
  assignment,
  record,
  exception,
  facts,
  query,
  HOUR,
  DAY,
  MINUTE,
  MONDAY,
  at,
} from './fixtures.mjs';

const monday = MONDAY,
  start = monday + 8 * HOUR;
const work = { category: 'work' },
  paidBreak = { category: 'paid-break' },
  standby = { category: 'standby' };
function run(input, selected = query()) {
  const plan = prepareAccountingContext({
    query: selected,
    arrangements: input.arrangements,
    policies: input.policies,
  });
  const context = assignmentContext(plan, input.exceptions);
  assert.deepEqual(
    context,
    requiredContext({
      query: selected,
      arrangements: input.arrangements,
      policies: input.policies,
      exceptions: input.exceptions,
    }),
  );
  const full = calculateWork({ facts: input, query: selected, context });
  assert.deepEqual(calculatePreparedWork(input, plan, context, false), { ...full, entries: [] });
  assert.deepEqual(calculatePreparedWork(input, plan, context, false, true), {
    ...full,
    entries: [],
    issues: [],
    inputs: [],
  });
  for (const s of full.summaries) {
    assert.equal(s.workedMs, s.regularMs + s.unclassifiedMs + s.workedOvertimeMs);
    assert.equal(s.overtimeMs, s.dailyOvertimeMs + s.periodOvertimeMs + s.designatedOvertimeMs);
    assert.equal(
      s.overtimeMs,
      Object.values(s.overtimeByCategory).reduce((a, b) => a + b, 0),
    );
    assert.equal(s.workedOvertimeMs, s.overtimeByCategory.work ?? 0);
    assert.equal(s.creditedMs, s.workedMs + s.creditedBreakMs + s.paidLeaveMs + s.paidAbsenceMs);
    const entries = full.entries.filter(
      (e) => e.personId === s.personId && e.engagementId === s.engagementId,
    );
    assert.equal(
      s.overtimeMs,
      entries
        .filter((e) => e.timeClass?.endsWith('-overtime'))
        .reduce((a, e) => a + e.quantityMs, 0),
    );
    const tierTotals = Object.create(null);
    for (const e of entries)
      if (e.overtimeTier !== undefined)
        tierTotals[e.overtimeTier] = (tierTotals[e.overtimeTier] ?? 0) + e.quantityMs;
    assert.deepEqual(s.overtimeByTier, tierTotals);
    // No two different overtime allocations overlap within an engagement.
    const overtime = entries
      .filter((e) => e.timeClass?.endsWith('-overtime'))
      .sort((a, b) => a.startMs - b.startMs);
    for (let i = 1; i < overtime.length; i++)
      assert.ok(overtime[i - 1].endMs <= overtime[i].startMs);
  }
  return full;
}
const oneDay = query(monday, monday + DAY);

test('paid breaks can count without earning overtime, or be explicitly eligible', () => {
  const pause = { startMs: start + 4 * HOUR, endMs: start + 5 * HOUR, paid: true };
  const input = facts(
    { records: [record('a', start, start + 9 * HOUR, { breaks: [pause] })] },
    { dailyOvertime: { thresholdMinutes: 480, count: [work, paidBreak] } },
  );
  let s = run(input, oneDay).summaries[0];
  assert.equal(s.workedMs, 8 * HOUR);
  assert.equal(s.regularMs, 7 * HOUR);
  assert.equal(s.dailyOvertimeMs, HOUR);
  assert.equal(s.creditedMs, 9 * HOUR);
  assert.deepEqual({ ...s.overtimeByCategory }, { work: HOUR });
  // Break after crossing the threshold is itself eligible when requested.
  input.records = [
    record('a', start, start + 9 * HOUR, {
      breaks: [{ startMs: start + 8 * HOUR, endMs: start + 9 * HOUR, paid: true }],
    }),
  ];
  input.policies = [
    {
      ...input.policies[0],
      dailyOvertime: {
        thresholdMinutes: 480,
        count: [work, paidBreak],
        eligible: [work, paidBreak],
      },
    },
  ];
  s = run(input, oneDay).summaries[0];
  assert.equal(s.regularMs, 8 * HOUR);
  assert.equal(s.workedOvertimeMs, 0);
  assert.equal(s.dailyOvertimeMs, HOUR);
  assert.deepEqual({ ...s.overtimeByCategory }, { 'paid-break': HOUR });
});

test('selected paid leave reserves quota regardless of placement; chronological is an explicit alternative', () => {
  const records = [];
  for (let d = 0; d < 4; d++)
    records.push(record('day-' + d, start + d * DAY, start + d * DAY + 9 * HOUR));
  const input = facts(
    {
      records,
      exceptions: [
        exception('vacation', start + 4 * DAY, start + 4 * DAY + 8 * HOUR, {
          code: 'vacation',
          paid: true,
        }),
        exception('unselected', start + 5 * DAY, start + 5 * DAY + 8 * HOUR, {
          code: 'training',
          paid: true,
        }),
      ],
    },
    {
      periodOvertime: {
        thresholdMinutes: 2400,
        count: [work, { category: 'paid-leave', codes: ['vacation'] }],
      },
    },
  );
  let full = run(input);
  assert.equal(full.summaries[0].workedMs, 36 * HOUR);
  assert.equal(full.summaries[0].paidLeaveMs, 16 * HOUR);
  assert.equal(full.summaries[0].periodOvertimeMs, 4 * HOUR);
  assert.equal(full.entries.filter((e) => e.kind === 'leave' && e.timeClass !== null).length, 0);
  input.policies = [
    {
      ...input.policies[0],
      periodOvertime: { ...input.policies[0].periodOvertime, countOnlyOrder: 'chronological' },
    },
  ];
  assert.equal(run(input).summaries[0].periodOvertimeMs, 0);
});

test('daily allocation is removed before period quota preparation and period allocation', () => {
  const input = facts(
    {
      records: [
        record('a', start, start + 10 * HOUR),
        record('b', start + DAY, start + DAY + 10 * HOUR),
      ],
      exceptions: [exception('leave', start + 2 * DAY, start + 2 * DAY + 4 * HOUR, { paid: true })],
    },
    {
      dailyOvertime: { thresholdMinutes: 480 },
      periodOvertime: { thresholdMinutes: 1080, count: [work, { category: 'paid-leave' }] },
    },
  );
  const s = run(input).summaries[0];
  assert.equal(s.workedMs, 20 * HOUR);
  assert.equal(s.dailyOvertimeMs, 4 * HOUR);
  assert.equal(s.periodOvertimeMs, 2 * HOUR);
  assert.equal(s.regularMs, 14 * HOUR);
});

test('daily and longer-period count-only-first seeds interact without double counting', () => {
  const pause = { startMs: start + 4 * HOUR, endMs: start + 5 * HOUR, paid: true };
  const input = facts(
    {
      records: [record('a', start, start + 9 * HOUR, { breaks: [pause] })],
      exceptions: [exception('leave', start + DAY, start + DAY + 2 * HOUR)],
    },
    {
      dailyOvertime: { thresholdMinutes: 480, count: [work, paidBreak] },
      periodOvertime: {
        thresholdMinutes: 480,
        count: [work, paidBreak, { category: 'paid-leave' }],
      },
    },
  );
  const s = run(input).summaries[0];
  assert.equal(s.workedMs, 8 * HOUR);
  assert.equal(s.dailyOvertimeMs, HOUR);
  assert.equal(s.periodOvertimeMs, 2 * HOUR);
  assert.equal(s.regularMs, 5 * HOUR);
  assert.equal(s.overtimeMs, 3 * HOUR);
});

test('planned threshold uses complete published active union excluding breaks and standby', () => {
  const input = facts(
    {
      assignments: [
        assignment('a', start, start + 6 * HOUR, {
          breaks: [{ startMs: start + 2 * HOUR, endMs: start + 3 * HOUR, paid: false }],
        }),
        assignment('b', start + 4 * HOUR, start + 6 * HOUR),
        assignment('standby', start, start + 12 * HOUR, { kind: 'standby' }),
        assignment('draft', start, start + 12 * HOUR, { state: 'draft' }),
      ],
      records: [record('actual', start, start + 8 * HOUR)],
    },
    { dailyOvertime: { thresholdMinutes: 'planned' } },
  );
  const full = run(input, oneDay),
    s = full.summaries[0];
  assert.equal(s.plannedWorkMs, 5 * HOUR);
  assert.equal(s.plannedStandbyMs, 12 * HOUR);
  assert.equal(s.regularMs, 5 * HOUR);
  assert.equal(s.dailyOvertimeMs, 3 * HOUR);
  const clipped = run(input, query(start + 6 * HOUR, start + 8 * HOUR)).summaries[0];
  assert.equal(clipped.dailyOvertimeMs, 2 * HOUR);
  assert.equal(clipped.regularMs, 0);
  input.assignments = [];
  assert.equal(run(input, oneDay).summaries[0].dailyOvertimeMs, 8 * HOUR);
});

test('period planned quota includes future scheduled work even in a partial report', () => {
  const input = facts(
    {
      assignments: [assignment('plan', start + 4 * DAY, start + 4 * DAY + 6 * HOUR)],
      records: [record('a', start, start + 8 * HOUR)],
    },
    { periodOvertime: { thresholdMinutes: 'planned' } },
  );
  const s = run(input, oneDay).summaries[0];
  assert.equal(s.periodOvertimeMs, 2 * HOUR);
  assert.equal(s.regularMs, 6 * HOUR);
  const result = run(input, oneDay);
  assert.ok(result.inputs.some((x) => x.table === 'assignments' && x.id === 'plan'));
  assert.deepEqual(result.context, { startMs: monday, endMs: monday + 7 * DAY });
});

test('designated authored labels take precedence without consuming automatic quota', () => {
  const input = facts(
    {
      records: [
        record('designated', start, start + 2 * HOUR, { classificationCodes: ['manual-ot'] }),
        record('normal', start + 2 * HOUR, start + 7 * HOUR),
        record('overlap', start + HOUR, start + 2 * HOUR),
      ],
    },
    {
      dailyOvertime: { thresholdMinutes: 240 },
      periodOvertime: { thresholdMinutes: 240 },
      designatedOvertime: { codes: ['manual-ot'], tierCode: 'manual' },
      windows: [{ code: 'manual-ot', startMinute: 600, endMinute: 900 }],
    },
  );
  const s = run(input, oneDay).summaries[0];
  assert.equal(s.workedMs, 7 * HOUR);
  assert.equal(s.designatedOvertimeMs, 2 * HOUR);
  assert.equal(s.dailyOvertimeMs, HOUR);
  assert.equal(s.periodOvertimeMs, 0);
  assert.equal(s.regularMs, 4 * HOUR);
  assert.deepEqual({ ...s.overtimeByTier }, { manual: 2 * HOUR });
});

test('configured tiers split overtime chronologically and retain full-context tier counters', () => {
  const input = facts(
    {
      records: [
        record('a', start, start + 12 * HOUR),
        record('b', start + DAY, start + DAY + 8 * HOUR),
      ],
    },
    {
      dailyOvertime: {
        thresholdMinutes: 480,
        tiers: [{ code: 'daily-first', upToMinutes: 120 }, { code: 'daily-rest' }],
      },
      periodOvertime: {
        thresholdMinutes: 600,
        tiers: [{ code: 'period-first', upToMinutes: 180 }, { code: 'period-rest' }],
      },
    },
  );
  const full = run(input),
    s = full.summaries[0];
  assert.equal(s.dailyOvertimeMs, 4 * HOUR);
  assert.equal(s.periodOvertimeMs, 6 * HOUR);
  assert.deepEqual(
    { ...s.overtimeByTier },
    {
      'daily-first': 2 * HOUR,
      'daily-rest': 2 * HOUR,
      'period-first': 3 * HOUR,
      'period-rest': 3 * HOUR,
    },
  );
  const late = run(input, query(start + 11 * HOUR, start + 12 * HOUR)).summaries[0];
  assert.deepEqual({ ...late.overtimeByTier }, { 'daily-rest': HOUR });
  const friday = run(input, query(start + DAY + 6 * HOUR, start + DAY + 8 * HOUR)).summaries[0];
  assert.deepEqual({ ...friday.overtimeByTier }, { 'period-rest': 2 * HOUR });
});

test('code selectors count only relevant slices and may use window labels', () => {
  const input = facts(
    { records: [record('a', start, start + 8 * HOUR)] },
    {
      windows: [{ code: 'night', startMinute: 600, endMinute: 840 }],
      dailyOvertime: {
        thresholdMinutes: 120,
        count: [{ category: 'work', codes: ['night'] }],
        eligible: [work],
      },
    },
  );
  const full = run(input, oneDay),
    s = full.summaries[0];
  assert.equal(s.workedMs, 8 * HOUR);
  assert.equal(s.dailyOvertimeMs, 2 * HOUR);
  assert.equal(s.regularMs, 6 * HOUR);
  for (const e of full.entries.filter((e) => e.timeClass === 'daily-overtime'))
    assert.ok(e.codes.includes('night'));
});

test('overlapping standby, paid breaks, exceptions and active work value an instant once', () => {
  const input = facts(
    {
      records: [
        record('standby', start, start + 8 * HOUR, { kind: 'standby' }),
        record('work', start + 2 * HOUR, start + 6 * HOUR, {
          breaks: [{ startMs: start + 3 * HOUR, endMs: start + 4 * HOUR, paid: true }],
        }),
      ],
      exceptions: [exception('leave', start + 3 * HOUR, start + 4 * HOUR, { paid: true })],
    },
    {
      dailyOvertime: {
        thresholdMinutes: 0,
        count: [work, standby, paidBreak, { category: 'paid-leave' }],
        eligible: [work, standby, paidBreak, { category: 'paid-leave' }],
      },
    },
  );
  const s = run(input, oneDay).summaries[0];
  assert.equal(s.workedMs, 3 * HOUR);
  assert.equal(s.standbyMs, 8 * HOUR);
  assert.equal(s.paidBreakMs, HOUR);
  assert.equal(s.paidLeaveMs, HOUR);
  assert.equal(s.overtimeMs, 8 * HOUR);
  assert.deepEqual(
    { ...s.overtimeByCategory },
    { standby: 4 * HOUR, work: 3 * HOUR, 'paid-leave': HOUR },
  );
});

test('disputed break evidence never advances an overtime counter', () => {
  const pause = { startMs: start + 4 * HOUR, endMs: start + 5 * HOUR, paid: true };
  const input = facts(
    {
      records: [
        record('a', start, start + 9 * HOUR, { breaks: [pause] }),
        record('b', start, start + 9 * HOUR, { breaks: [{ ...pause, paid: false }] }),
      ],
    },
    {
      dailyOvertime: {
        thresholdMinutes: 480,
        count: [work, paidBreak],
        eligible: [work, paidBreak],
      },
    },
  );
  const full = run(input, oneDay);
  assert.equal(full.summaries[0].overtimeMs, 0);
  assert.equal(full.summaries[0].disputedBreakMs, HOUR);
  assert.ok(full.issues.some((i) => i.code === 'break-treatment-conflict'));
});

test('anchored fortnight includes preceding week and resets at its exact boundary', () => {
  const input = facts(
    {
      records: [
        record('week1', start, start + 8 * HOUR),
        record('week2', start + 7 * DAY, start + 7 * DAY + 8 * HOUR),
        record('next', start + 14 * DAY, start + 14 * DAY + 8 * HOUR),
      ],
    },
    {
      periodOvertime: {
        thresholdMinutes: 600,
        period: { kind: 'fixed-weeks', weeks: 2, anchorDate: '2026-12-07' },
      },
    },
  );
  const week2 = run(input, query(monday + 7 * DAY, monday + 8 * DAY));
  assert.deepEqual(week2.context, { startMs: monday, endMs: monday + 14 * DAY });
  assert.equal(week2.summaries[0].periodOvertimeMs, 6 * HOUR);
  const next = run(input, query(monday + 14 * DAY, monday + 15 * DAY));
  assert.equal(next.summaries[0].periodOvertimeMs, 0);
  assert.deepEqual(next.context, { startMs: monday + 14 * DAY, endMs: monday + 28 * DAY });
});

test('month buckets use local Gregorian boundaries, including DST and leap days', () => {
  const zone = 'America/New_York';
  const begin = localDayInterval('2026-03-01', zone).startMs;
  const finish = localDayInterval('2026-04-01', zone).startMs;
  const report = localDayInterval('2026-03-15', zone);
  assert.deepEqual(
    expandCalculationContext({ period: report, timeZone: zone, countingPeriod: { kind: 'month' } }),
    { startMs: begin, endMs: finish },
  );
  assert.equal(finish - begin, 31 * DAY - HOUR);
  const feb = localDayInterval('2028-02-29', 'UTC');
  assert.deepEqual(
    expandCalculationContext({ period: feb, timeZone: 'UTC', countingPeriod: { kind: 'month' } }),
    { startMs: at('2028-02-01T00:00:00'), endMs: at('2028-03-01T00:00:00') },
  );
  const input = facts(
    {
      records: [
        record('first', begin + 8 * HOUR, begin + 16 * HOUR),
        record('second', report.startMs + 8 * HOUR, report.startMs + 16 * HOUR),
      ],
    },
    { periodOvertime: { thresholdMinutes: 600, period: { kind: 'month' } } },
    { timeZone: zone },
  );
  const full = run(input, { ...report, personIds: ['person-a'] });
  assert.deepEqual(full.context, { startMs: begin, endMs: finish });
  assert.equal(full.summaries[0].periodOvertimeMs, 6 * HOUR);
});

test('monthly policy transition blocks review; identical explicit/default weekly rules do not conflict', () => {
  const input = facts({}, { periodOvertime: { thresholdMinutes: 600, period: { kind: 'month' } } });
  input.policies.push({
    ...input.policies[0],
    id: 'next',
    periodOvertime: { thresholdMinutes: 1200, period: { kind: 'month' } },
  });
  const old = input.arrangements[0];
  input.arrangements = [
    { ...old, effectiveTo: '2026-12-10' },
    { ...old, id: 'next-arr', effectiveFrom: '2026-12-10', policyId: 'next' },
  ];
  assert.ok(run(input, oneDay).issues.some((i) => i.code === 'period-policy-conflict'));
  input.policies[0] = { ...input.policies[0], periodOvertime: { thresholdMinutes: 600 } };
  input.policies[1] = {
    ...input.policies[1],
    periodOvertime: {
      thresholdMinutes: 600,
      period: { kind: 'week' },
      count: [work],
      eligible: [work],
    },
  };
  assert.ok(!run(input, oneDay).issues.some((i) => i.code === 'period-policy-conflict'));
});

test('future count-only leave stales an earlier partial review', async () => {
  const w = createWorkforce({ store: createMemoryStore(), scopeId: 'example', actorId: 'manager' });
  await w.policies.create({
    commandId: 'policy',
    id: 'p',
    periodOvertime: { thresholdMinutes: 480, count: [work, { category: 'paid-leave' }] },
  });
  await w.arrangements.create({
    commandId: 'arrangement',
    id: 'a',
    personId: 'person-a',
    effectiveFrom: '2026-12-07',
    policyId: 'p',
  });
  await w.attendance.record({
    commandId: 'actual',
    id: 'r',
    personId: 'person-a',
    startMs: start,
    endMs: start + 8 * HOUR,
  });
  const approved = await w.reviews.approve({ commandId: 'review', id: 'review', query: oneDay });
  assert.equal(approved.snapshot.summaries[0].periodOvertimeMs, 0);
  await w.exceptions.record({
    commandId: 'leave',
    id: 'leave',
    personId: 'person-a',
    type: 'leave',
    paid: true,
    state: 'approved',
    period: { kind: 'interval', startMs: start + DAY, endMs: start + DAY + 2 * HOUR },
  });
  const status = await w.reviews.status('review');
  assert.equal(status.stale, true);
  assert.equal(status.current.summaries[0].periodOvertimeMs, 2 * HOUR);
  assert.equal(status.review.snapshot.summaries[0].periodOvertimeMs, 0);
});

test('invalid tier, period, category and threshold definitions reject at facade boundary', async () => {
  const w = createWorkforce({ store: createMemoryStore(), scopeId: 'example', actorId: 'manager' });
  const bad = [
    { dailyOvertime: { thresholdMinutes: -1 } },
    { dailyOvertime: { thresholdMinutes: 60, count: [work], eligible: [paidBreak] } },
    { dailyOvertime: { thresholdMinutes: 60, tiers: [{ code: 'a', upToMinutes: 30 }] } },
    {
      dailyOvertime: {
        thresholdMinutes: 60,
        tiers: [{ code: 'a', upToMinutes: 30 }, { code: 'a' }],
      },
    },
    { dailyOvertime: { thresholdMinutes: 60, tiers: [{ code: 'a', upToMinutes: Infinity }] } },
    {
      periodOvertime: {
        thresholdMinutes: 60,
        period: { kind: 'fixed-weeks', weeks: 0, anchorDate: '2026-12-07' },
      },
    },
    { designatedOvertime: { codes: [] } },
    { dailyOvertime: { thresholdMinutes: 60, count: [{ category: 'unknown' }] } },
    { dailyOvertime: { thresholdMinutes: 60, countOnlyOrder: 'other' } },
  ];
  for (let i = 0; i < bad.length; i++)
    await assert.rejects(
      w.policies.create({ commandId: 'bad-' + i, id: 'bad-' + i, ...bad[i] }),
      (e) => e.code === 'INVALID_POLICY',
    );
  assert.equal((await w.policies.find()).items.length, 0);
});

test('a newly published plan in the same counting period changes a planned-limit review', async () => {
  const w = createWorkforce({
    store: createMemoryStore(),
    scopeId: 'example',
    actorId: 'manager',
    defaultAssignmentState: 'published',
  });
  await w.policies.create({
    commandId: 'policy',
    id: 'p',
    periodOvertime: { thresholdMinutes: 'planned' },
  });
  await w.arrangements.create({
    commandId: 'arrangement',
    id: 'a',
    personId: 'person-a',
    effectiveFrom: '2026-12-07',
    policyId: 'p',
  });
  await w.attendance.record({
    commandId: 'actual',
    id: 'r',
    personId: 'person-a',
    startMs: start,
    endMs: start + 8 * HOUR,
  });
  const approved = await w.reviews.approve({ commandId: 'review', id: 'review', query: oneDay });
  assert.equal(approved.snapshot.summaries[0].periodOvertimeMs, 8 * HOUR);
  await w.assignments.create({
    commandId: 'plan',
    id: 'plan',
    personId: 'person-a',
    startMs: start + DAY,
    endMs: start + DAY + 6 * HOUR,
  });
  const status = await w.reviews.status('review');
  assert.equal(status.stale, true);
  assert.equal(status.current.summaries[0].periodOvertimeMs, 2 * HOUR);
  assert.equal(status.review.snapshot.summaries[0].periodOvertimeMs, 8 * HOUR);
});

test('advanced valuation matches an independent minute-grid oracle for 120 combinations', () => {
  let seed = 91827;
  const rand = (n) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 8) % n;
  };
  const kinds = ['work', 'paid-break', 'paid-leave', 'standby'];
  const selectors = (xs) => xs.map((category) => ({ category }));
  for (let sample = 0; sample < 120; sample++) {
    const input = facts();
    const grid = [],
      planned = [];
    for (let day = 0; day < 7; day++) {
      const begin = start + day * DAY;
      const planLength = rand(30);
      planned.push(planLength);
      if (planLength)
        input.assignments.push(assignment('plan-' + day, begin, begin + planLength * MINUTE));
      let cursor = 0;
      for (let j = 0; j < 7; j++) {
        const category = kinds[rand(kinds.length)];
        const length = 1 + rand(7);
        const a = begin + cursor * MINUTE,
          b = a + length * MINUTE,
          id = day + '-' + j;
        const designated = category === 'work' && rand(5) === 0;
        if (category === 'paid-leave')
          input.exceptions.push(exception('e-' + id, a, b, { paid: true }));
        else
          input.records.push(
            record('r-' + id, a, b, {
              kind: category === 'standby' ? 'standby' : 'active',
              breaks: category === 'paid-break' ? [{ startMs: a, endMs: b, paid: true }] : [],
              classificationCodes: designated ? ['manual-ot'] : [],
            }),
          );
        for (let m = 0; m < length; m++)
          grid.push({
            day,
            at: a + m * MINUTE,
            category,
            classification: designated ? 'designated-overtime' : null,
          });
        cursor += length + rand(3);
      }
    }
    // A single daily fixed threshold or the day's actual plan, and an
    // independent longer fixed/planned threshold. Count and eligibility
    // subsets are varied independently of chronological versus reserved quota.
    const rule = (isDaily) => {
      const count = kinds.filter(() => rand(2) === 0);
      if (!count.length) count.push('work');
      const eligible = count.filter(() => rand(2) === 0);
      const planned = rand(3) === 0;
      const threshold = planned ? 'planned' : rand(isDaily ? 22 : 100);
      return {
        thresholdMinutes: threshold,
        count: selectors(count),
        eligible: selectors(eligible),
        countOnlyOrder: rand(2) ? 'first' : 'chronological',
      };
    };
    const daily = rule(true),
      period = rule(false);
    input.policies = [
      {
        ...input.policies[0],
        dailyOvertime: daily,
        periodOvertime: period,
        designatedOvertime: { codes: ['manual-ot'] },
      },
    ];
    function allocate(cells, rule, limit, timeClass) {
      const counts = new Set(rule.count.map((s) => s.category));
      const qualifies = new Set(rule.eligible.map((s) => s.category));
      let used = 0;
      if (rule.countOnlyOrder === 'first')
        for (const cell of cells)
          if (!cell.classification && counts.has(cell.category) && !qualifies.has(cell.category))
            used++;
      for (const cell of cells) {
        if (cell.classification || !counts.has(cell.category)) continue;
        if (qualifies.has(cell.category)) {
          if (used >= limit) cell.classification = timeClass;
          used++;
        } else if (rule.countOnlyOrder === 'chronological') used++;
      }
    }
    for (let day = 0; day < 7; day++)
      allocate(
        grid.filter((c) => c.day === day),
        daily,
        daily.thresholdMinutes === 'planned' ? planned[day] : daily.thresholdMinutes,
        'daily-overtime',
      );
    allocate(
      grid,
      period,
      period.thresholdMinutes === 'planned'
        ? planned.reduce((a, b) => a + b, 0)
        : period.thresholdMinutes,
      'period-overtime',
    );
    // Report a partial slice; all earlier/later quota inputs still matter.
    const from = start + rand(7) * DAY + rand(20) * MINUTE;
    const to = Math.min(monday + 7 * DAY, from + (1 + rand(5)) * DAY);
    const full = run(input, query(from, to)),
      s = full.summaries[0];
    const expected = {
      dailyOvertimeMs: 0,
      periodOvertimeMs: 0,
      designatedOvertimeMs: 0,
      workedMs: 0,
      regularMs: 0,
      workedOvertimeMs: 0,
    };
    const byCategory = Object.create(null);
    for (const cell of grid) {
      if (cell.at < from || cell.at >= to) continue;
      if (cell.category === 'work') {
        expected.workedMs += MINUTE;
        if (cell.classification) expected.workedOvertimeMs += MINUTE;
        else expected.regularMs += MINUTE;
      }
      if (cell.classification) {
        const key =
          cell.classification === 'daily-overtime'
            ? 'dailyOvertimeMs'
            : cell.classification === 'period-overtime'
              ? 'periodOvertimeMs'
              : 'designatedOvertimeMs';
        expected[key] += MINUTE;
        byCategory[cell.category] = (byCategory[cell.category] ?? 0) + MINUTE;
      }
    }
    for (const [key, value] of Object.entries(expected))
      assert.equal(s[key], value, 'sample ' + sample + ' ' + key);
    assert.deepEqual(s.overtimeByCategory, byCategory, 'category sample ' + sample);
    for (const cell of grid) {
      if (cell.at < from || cell.at >= to || !cell.classification) continue;
      const entry = full.entries.find(
        (e) => e.startMs <= cell.at && e.endMs > cell.at && e.timeClass === cell.classification,
      );
      assert.ok(entry, 'missing classified minute ' + sample);
    }
  }
});
