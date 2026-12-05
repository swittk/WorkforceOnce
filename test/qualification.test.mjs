import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateWork, requiredContext } from '../dist/accounting.js';
import { expandWorkPattern } from '../dist/planning.js';
import { resolveLocalDateTime, localDayInterval } from '../dist/time.js';
import {
  MINUTE,
  HOUR,
  DAY,
  MONDAY,
  at,
  entity,
  record,
  assignment,
  exception,
  facts,
  query,
  pattern,
} from './fixtures.mjs';

function calculate(input, selected = query()) {
  return calculateWork({
    facts: input,
    query: selected,
    context: requiredContext({
      query: selected,
      arrangements: input.arrangements,
      policies: input.policies,
    }),
  });
}
function summary(result, personId = 'person-a', engagementId = 'engagement-a') {
  const found = result.summaries.find(
    (value) => value.personId === personId && value.engagementId === engagementId,
  );
  assert.ok(found, 'Expected a summary for the selected engagement');
  return found;
}
function assertHours(value, expected) {
  for (const [key, hours] of Object.entries(expected)) assert.equal(value[key], hours * HOUR, key);
}
const start = MONDAY + 8 * HOUR;
const finish = MONDAY + 17 * HOUR;
const lunch = { startMs: MONDAY + 12 * HOUR, endMs: MONDAY + 13 * HOUR, paid: false };

test('unpaid break separates presence from work and expected time', () => {
  const input = facts({
    assignments: [assignment('plan', start, finish, { breaks: [lunch] })],
    records: [record('actual', start, finish, { breaks: [lunch] })],
  });
  assertHours(summary(calculate(input)), {
    plannedWorkMs: 8,
    workedMs: 8,
    regularMs: 8,
    creditedMs: 8,
    breakMs: 1,
    paidBreakMs: 0,
    outsidePlanMs: 0,
    unexplainedMs: 0,
  });
});

test('credited paid break never creates physical work or daily overtime', () => {
  const input = facts(
    { records: [record('actual', start, finish, { breaks: [{ ...lunch, paid: true }] })] },
    { creditPaidBreaks: true, dailyOvertime: { thresholdMinutes: 480 } },
  );
  assertHours(summary(calculate(input)), {
    workedMs: 8,
    regularMs: 8,
    creditedMs: 9,
    breakMs: 1,
    paidBreakMs: 1,
    dailyOvertimeMs: 0,
  });
});

test('excluded paid break retains its observed designation', () => {
  const input = facts(
    {
      records: [record('actual', start, finish, { breaks: [{ ...lunch, paid: true }] })],
    },
    { creditPaidBreaks: false },
  );
  assertHours(summary(calculate(input)), {
    workedMs: 8,
    creditedMs: 8,
    paidBreakMs: 1,
    breakMs: 1,
  });
});

test('split actual records never fabricate work between sessions', () => {
  const input = facts({
    records: [
      record('morning', start, MONDAY + 12 * HOUR),
      record('afternoon', MONDAY + 13 * HOUR, finish),
    ],
  });
  assertHours(summary(calculate(input)), { workedMs: 8, creditedMs: 8, regularMs: 8 });
});

test('concurrent duties preserve attribution while counting physical time once', () => {
  const input = facts({
    activities: [
      {
        ...entity('service-a'),
        code: 'A',
        name: 'Service A',
        kind: 'active',
        classificationCodes: [],
      },
      {
        ...entity('service-b'),
        code: 'B',
        name: 'Service B',
        kind: 'active',
        classificationCodes: [],
      },
    ],
    records: [
      record('first', start, MONDAY + 12 * HOUR, { activityId: 'service-a' }),
      record('second', MONDAY + 10 * HOUR, MONDAY + 14 * HOUR, { activityId: 'service-b' }),
    ],
  });
  const total = summary(calculate(input));
  assertHours(total, { workedMs: 6, regularMs: 6 });
  assert.equal(total.byActivity['service-a'], 4 * HOUR);
  assert.equal(total.byActivity['service-b'], 4 * HOUR);
});

test('active work takes precedence over a break on a concurrent record', () => {
  const input = facts({
    records: [
      record('main', start, finish, { breaks: [lunch] }),
      record('coverage', lunch.startMs, lunch.endMs),
    ],
  });
  assertHours(summary(calculate(input)), { workedMs: 9, regularMs: 9 });
});

test('work outside the plan is not automatically overtime', () => {
  const input = facts(
    {
      assignments: [assignment('plan', start, MONDAY + 12 * HOUR)],
      records: [record('actual', start, MONDAY + 14 * HOUR)],
    },
    { dailyOvertime: { thresholdMinutes: 480 } },
  );
  assertHours(summary(calculate(input)), {
    plannedWorkMs: 4,
    workedMs: 6,
    outsidePlanMs: 2,
    regularMs: 6,
    dailyOvertimeMs: 0,
  });
});

test('unscheduled work under an unrestricted arrangement remains ordinary work', () => {
  const input = facts({ records: [record('actual', start, MONDAY + 14 * HOUR)] }, {}, {});
  assertHours(summary(calculate(input)), {
    plannedWorkMs: 0,
    workedMs: 6,
    regularMs: 6,
    dailyOvertimeMs: 0,
    periodOvertimeMs: 0,
  });
});

test('missing attendance is unresolved expected time rather than confirmed absence', () => {
  const result = calculate(
    facts({ assignments: [assignment('plan', start, finish, { breaks: [lunch] })] }),
  );
  assertHours(summary(result), { plannedWorkMs: 8, workedMs: 0, absenceMs: 0, unexplainedMs: 8 });
  assert.ok(result.issues.some((issue) => issue.severity === 'blocking'));
});

test('approved partial leave accounts for an expected gap without adding work', () => {
  const input = facts({
    assignments: [assignment('plan', start, finish, { breaks: [lunch] })],
    records: [
      record('morning', start, MONDAY + 10 * HOUR),
      record('afternoon', lunch.endMs, finish),
    ],
    exceptions: [exception('leave', MONDAY + 10 * HOUR, lunch.startMs)],
  });
  assertHours(summary(calculate(input)), {
    workedMs: 6,
    paidLeaveMs: 2,
    creditedMs: 8,
    unexplainedMs: 0,
  });
});

test('full-day leave uses expected work intervals, never 24 elapsed hours', () => {
  const input = facts({
    assignments: [assignment('plan', start, finish, { breaks: [lunch] })],
    exceptions: [
      exception('leave', 0, 0, {
        period: { kind: 'dates', startDate: '2026-12-07', endDate: '2026-12-08', timeZone: 'UTC' },
      }),
    ],
  });
  assertHours(summary(calculate(input)), {
    plannedWorkMs: 8,
    workedMs: 0,
    paidLeaveMs: 8,
    unexplainedMs: 0,
  });
});

test('requested leave has no credited effect', () => {
  const input = facts({
    assignments: [assignment('plan', start, finish, { breaks: [lunch] })],
    exceptions: [exception('leave', start, finish, { state: 'requested' })],
  });
  assertHours(summary(calculate(input)), { paidLeaveMs: 0, creditedMs: 0, unexplainedMs: 8 });
});

test('work intersecting approved leave is preserved and blocks approval', () => {
  const result = calculate(
    facts({
      records: [record('actual', start, MONDAY + 12 * HOUR)],
      exceptions: [exception('leave', MONDAY + 10 * HOUR, MONDAY + 12 * HOUR)],
    }),
  );
  assert.equal(summary(result).workedMs, 4 * HOUR);
  assert.ok(result.issues.some((issue) => issue.severity === 'blocking'));
});

test('open attendance never invents a checkout for approval', () => {
  const result = calculate(
    facts({
      assignments: [assignment('plan', start, finish, { breaks: [lunch] })],
      records: [record('open', start, null)],
    }),
  );
  assert.equal(summary(result).workedMs, 0);
  assert.ok(
    result.issues.some(
      (issue) => issue.severity === 'blocking' && issue.sourceIds.includes('open'),
    ),
  );
});

test('lateness grace never rounds physical duration', () => {
  const input = facts(
    {
      assignments: [assignment('plan', start, finish, { breaks: [lunch] })],
      records: [record('actual', start + 3 * MINUTE, finish, { breaks: [lunch] })],
    },
    { latenessToleranceMinutes: 5 },
  );
  const result = calculate(input);
  assert.equal(summary(result).workedMs, 477 * MINUTE);
  assert.ok(!result.issues.some((issue) => issue.code === 'late-arrival'));
});

test('daily overtime allocates the last eligible hours', () => {
  const result = calculate(
    facts(
      { records: [record('actual', start, start + 10 * HOUR)] },
      { dailyOvertime: { thresholdMinutes: 480 } },
    ),
  );
  assertHours(summary(result), { workedMs: 10, regularMs: 8, dailyOvertimeMs: 2 });
  const overtime = result.entries.filter((entry) => entry.timeClass === 'daily-overtime');
  assert.equal(overtime[0].startMs, start + 8 * HOUR);
});

test('daily-first weekly accounting does not assess daily overtime twice', () => {
  const records = [];
  for (let day = 0; day < 5; day++) {
    const begin = start + day * DAY;
    records.push(record('day-' + day, begin, begin + (day === 4 ? 5 : 10) * HOUR));
  }
  assertHours(
    summary(
      calculate(
        facts(
          { records },
          { dailyOvertime: { thresholdMinutes: 480 }, periodOvertime: { thresholdMinutes: 2400 } },
        ),
      ),
    ),
    {
      workedMs: 45,
      dailyOvertimeMs: 8,
      periodOvertimeMs: 0,
      regularMs: 37,
    },
  );
});

test('weekly overtime consumes only ordinary time remaining after each day', () => {
  const records = [];
  for (let day = 0; day < 6; day++) {
    const begin = start + day * DAY;
    records.push(record('day-' + day, begin, begin + 9 * HOUR));
  }
  assertHours(
    summary(
      calculate(
        facts(
          { records },
          { dailyOvertime: { thresholdMinutes: 480 }, periodOvertime: { thresholdMinutes: 2400 } },
        ),
      ),
    ),
    {
      workedMs: 54,
      dailyOvertimeMs: 6,
      periodOvertimeMs: 8,
      regularMs: 40,
    },
  );
});

test('partial-week report uses earlier context before clipping', () => {
  const records = [];
  for (let day = 0; day < 5; day++) {
    const begin = start + day * DAY;
    records.push(record('day-' + day, begin, begin + (day === 4 ? 5 : 10) * HOUR));
  }
  const input = facts({ records }, { periodOvertime: { thresholdMinutes: 2400 } });
  const friday = query(MONDAY + 4 * DAY, MONDAY + 5 * DAY);
  const context = requiredContext({
    query: friday,
    arrangements: input.arrangements,
    policies: input.policies,
  });
  assert.ok(context.startMs <= MONDAY);
  assertHours(summary(calculate(input, friday)), {
    workedMs: 5,
    regularMs: 0,
    periodOvertimeMs: 5,
  });
  assert.throws(
    () => calculateWork({ facts: input, query: friday, context: friday }),
    (error) => error?.code === 'INCOMPLETE_CONTEXT',
  );
});

test('earlier-week correction changes later accounting without editing later records', () => {
  const monday = record('mon', start, start + 10 * HOUR);
  const records = [monday];
  for (let day = 1; day < 5; day++) {
    const begin = start + day * DAY;
    records.push(record('day-' + day, begin, begin + (day === 4 ? 5 : 10) * HOUR));
  }
  const input = facts({ records }, { periodOvertime: { thresholdMinutes: 2400 } });
  const friday = query(MONDAY + 4 * DAY, MONDAY + 5 * DAY);
  assert.equal(summary(calculate(input, friday)).periodOvertimeMs, 5 * HOUR);
  const corrected = facts(
    {
      records: [{ ...monday, revision: 2, endMs: monday.endMs - 2 * HOUR }, ...records.slice(1)],
    },
    { periodOvertime: { thresholdMinutes: 2400 } },
  );
  assert.equal(summary(calculate(corrected, friday)).periodOvertimeMs, 3 * HOUR);
});

test('overnight work follows physical holiday boundaries and retains roster attribution', () => {
  const begin = at('2026-12-07T22:00:00+07:00');
  const end = at('2026-12-08T06:00:00+07:00');
  const input = facts(
    {
      calendars: [
        {
          ...entity('calendar'),
          week: ['rest-day', 'workday', 'workday', 'workday', 'workday', 'workday', 'rest-day'],
          overrides: { '2026-12-08': { kind: 'holiday', name: 'Example holiday' } },
        },
      ],
      assignments: [
        assignment('night', begin, end, { rosterDate: '2026-12-07', timeZone: 'Asia/Bangkok' }),
      ],
      records: [record('actual', begin, end, { rosterDate: '2026-12-07' })],
    },
    {},
    { timeZone: 'Asia/Bangkok' },
  );
  const total = summary(
    calculate(input, query(at('2026-12-07T00:00:00+07:00'), at('2026-12-09T00:00:00+07:00'))),
  );
  assert.equal(total.workedMs, 8 * HOUR);
  assert.equal(total.byDayKind.workday, 2 * HOUR);
  assert.equal(total.byDayKind.holiday, 6 * HOUR);
  assert.equal(total.assignmentCount, 1);
});

test('adjacent half-open intervals are not overlapping work', () => {
  const result = calculate(
    facts({
      records: [
        record('one', start, start + 4 * HOUR),
        record('two', start + 4 * HOUR, start + 8 * HOUR),
      ],
    }),
  );
  assertHours(summary(result), { workedMs: 8, regularMs: 8 });
});

test('standby remains separate from actual activation', () => {
  const input = facts({
    assignments: [assignment('standby-plan', MONDAY, MONDAY + DAY, { kind: 'standby' })],
    records: [
      record('standby', MONDAY, MONDAY + DAY, { kind: 'standby' }),
      record('activation', MONDAY + 2 * HOUR, MONDAY + 4 * HOUR),
    ],
  });
  assertHours(summary(calculate(input)), { standbyMs: 24, workedMs: 2, regularMs: 2 });
});

test('voided records and unpublished plans contribute no actual or expected time', () => {
  const result = calculate(
    facts({
      assignments: [
        assignment('draft', start, finish, { state: 'draft' }),
        assignment('cancelled', start, finish, { state: 'cancelled' }),
      ],
      records: [record('void', start, finish, { state: 'voided' })],
    }),
  );
  for (const total of result.summaries)
    assertHours(total, { plannedWorkMs: 0, workedMs: 0, unexplainedMs: 0 });
});

test('time-window labels are additive dimensions, not additional physical time', () => {
  const begin = MONDAY + 22 * HOUR;
  const input = facts(
    { records: [record('night', begin, begin + 8 * HOUR)] },
    { windows: [{ code: 'night', startMinute: 22 * 60, endMinute: 6 * 60 }] },
  );
  const total = summary(calculate(input));
  assertHours(total, { workedMs: 8, regularMs: 8 });
  assert.equal(total.byCode.night, 8 * HOUR);
});

test('midweek weekly-policy changes conflict instead of resetting accumulated hours', () => {
  const initial = facts({}, { periodOvertime: { thresholdMinutes: 2400 } });
  const nextPolicy = {
    ...initial.policies[0],
    id: 'next-policy',
    periodOvertime: { thresholdMinutes: 1800 },
  };
  const first = { ...initial.arrangements[0], effectiveTo: '2026-12-10' };
  const second = {
    ...first,
    id: 'next-arrangement',
    effectiveFrom: '2026-12-10',
    effectiveTo: undefined,
    policyId: 'next-policy',
  };
  const input = {
    ...initial,
    arrangements: [first, second],
    policies: [...initial.policies, nextPolicy],
    records: [
      record('first', start, start + 8 * HOUR),
      record('later', start + 4 * DAY, start + 4 * DAY + 8 * HOUR),
    ],
  };
  const result = calculate(input);
  assert.ok(
    result.issues.some(
      (issue) => issue.code === 'period-policy-conflict' && issue.severity === 'blocking',
    ),
  );
});

test('weekly recurrence stays anchored when a query begins in an off week', () => {
  const result = expandWorkPattern(pattern(), {
    startMs: at('2026-12-07T00:00:00'),
    endMs: at('2026-12-21T00:00:00'),
  });
  assert.deepEqual(
    result.map((value) => value.rosterDate),
    ['2026-12-14'],
  );
});

test('untilDate is exclusive and exclusions suppress complete occurrences', () => {
  const result = expandWorkPattern(
    pattern({
      untilDate: '2026-12-28',
      excludedDates: ['2026-12-14'],
    }),
    { startMs: at('2026-11-30T00:00:00'), endMs: at('2027-01-01T00:00:00') },
  );
  assert.deepEqual(
    result.map((value) => value.rosterDate),
    ['2026-11-30'],
  );
});

test('pattern overrides replace timing without adding unselected dates', () => {
  const short = [
    { startMinute: 600, startDayOffset: 0, endMinute: 720, endDayOffset: 0, kind: 'active' },
  ];
  const result = expandWorkPattern(
    pattern({
      overrides: { '2026-12-14': short },
    }),
    { startMs: at('2026-12-07T00:00:00'), endMs: at('2026-12-21T00:00:00') },
  );
  assert.equal(result.length, 1);
  assert.equal(result[0].startMs, at('2026-12-14T10:00:00'));
  assert.equal(result[0].endMs, at('2026-12-14T12:00:00'));
  assert.throws(
    () =>
      expandWorkPattern(pattern({ overrides: { '2026-12-15': short } }), {
        startMs: at('2026-12-07T00:00:00'),
        endMs: at('2026-12-21T00:00:00'),
      }),
    { code: 'INVALID_POLICY' },
  );
});

test('overlapping pattern query returns the full overnight occurrence', () => {
  const input = pattern({
    anchorDate: '2026-12-07',
    untilDate: '2026-12-08',
    recurrence: { frequency: 'daily', interval: 1 },
    segments: [
      { startMinute: 1320, startDayOffset: 0, endMinute: 360, endDayOffset: 1, kind: 'active' },
    ],
  });
  const result = expandWorkPattern(input, {
    startMs: at('2026-12-08T01:00:00'),
    endMs: at('2026-12-08T02:00:00'),
  });
  assert.equal(result.length, 1);
  assert.equal(result[0].startMs, at('2026-12-07T22:00:00'));
  assert.equal(result[0].endMs, at('2026-12-08T06:00:00'));
});

test('authored daylight-saving gaps require an explicit interpretation', () => {
  const local = { date: '2026-03-08', minute: 150, timeZone: 'America/New_York' };
  assert.throws(
    () => resolveLocalDateTime(local),
    (error) => error?.code === 'AMBIGUOUS_TIME',
  );
  assert.equal(
    resolveLocalDateTime({ ...local, disambiguation: 'earlier' }),
    at('2026-03-08T06:30:00'),
  );
  assert.equal(
    resolveLocalDateTime({ ...local, disambiguation: 'later' }),
    at('2026-03-08T07:30:00'),
  );
});

test('daylight-saving folds are explicit and local days have physical duration', () => {
  const local = { date: '2026-11-01', minute: 90, timeZone: 'America/New_York' };
  assert.throws(
    () => resolveLocalDateTime(local),
    (error) => error?.code === 'AMBIGUOUS_TIME',
  );
  assert.equal(
    resolveLocalDateTime({ ...local, disambiguation: 'earlier' }),
    at('2026-11-01T05:30:00'),
  );
  assert.equal(
    resolveLocalDateTime({ ...local, disambiguation: 'later' }),
    at('2026-11-01T06:30:00'),
  );
  const spring = localDayInterval('2026-03-08', 'America/New_York');
  const autumn = localDayInterval('2026-11-01', 'America/New_York');
  assert.equal(spring.endMs - spring.startMs, 23 * HOUR);
  assert.equal(autumn.endMs - autumn.startMs, 25 * HOUR);
});

test('independent minute oracle verifies conservation and daily-first weekly classification', () => {
  let seed = 0x51f15e;
  const random = (limit) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % limit;
  };
  for (let sample = 0; sample < 48; sample++) {
    const occupancy = new Uint8Array(7 * 1440);
    const records = [];
    const count = 7 + random(18);
    for (let index = 0; index < count; index++) {
      const day = random(7);
      const from = day * 1440 + 360 + random(360);
      const duration = 60 + random(660);
      const to = Math.min(from + duration, (day + 1) * 1440);
      const gapStart = from + Math.floor((to - from) / 3);
      const gapEnd = Math.min(gapStart + random(61), to);
      const breaks =
        gapEnd > gapStart
          ? [{ startMs: MONDAY + gapStart * MINUTE, endMs: MONDAY + gapEnd * MINUTE, paid: false }]
          : [];
      records.push(
        record('sample-' + sample + '-' + index, MONDAY + from * MINUTE, MONDAY + to * MINUTE, {
          breaks,
        }),
      );
      for (let minute = from; minute < to; minute++) {
        if (minute < gapStart || minute >= gapEnd) occupancy[minute] = 1;
      }
    }
    const dailyLimit = 300 + random(301);
    const weeklyLimit = 1200 + random(1201);
    let expectedWork = 0,
      expectedDaily = 0,
      expectedWeekly = 0,
      expectedRegular = 0;
    let weeklyOrdinary = 0;
    for (let day = 0; day < 7; day++) {
      let dayWork = 0;
      for (let minute = day * 1440; minute < (day + 1) * 1440; minute++) {
        if (!occupancy[minute]) continue;
        expectedWork++;
        dayWork++;
        if (dayWork > dailyLimit) expectedDaily++;
        else {
          weeklyOrdinary++;
          if (weeklyOrdinary > weeklyLimit) expectedWeekly++;
          else expectedRegular++;
        }
      }
    }
    const total = summary(
      calculate(
        facts(
          { records },
          {
            dailyOvertime: { thresholdMinutes: dailyLimit },
            periodOvertime: { thresholdMinutes: weeklyLimit },
          },
        ),
      ),
    );
    assert.equal(total.workedMs, expectedWork * MINUTE, 'worked sample ' + sample);
    assert.equal(total.dailyOvertimeMs, expectedDaily * MINUTE, 'daily sample ' + sample);
    assert.equal(total.periodOvertimeMs, expectedWeekly * MINUTE, 'weekly sample ' + sample);
    assert.equal(total.regularMs, expectedRegular * MINUTE, 'regular sample ' + sample);
    assert.equal(total.regularMs + total.dailyOvertimeMs + total.periodOvertimeMs, total.workedMs);
  }
});
