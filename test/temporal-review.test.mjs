import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateWork, requiredContext } from '../dist/accounting.js';
import { expandWorkPattern } from '../dist/planning.js';
import { localDayInterval } from '../dist/time.js';

const hour = 3_600_000;
const ms = (value) => Date.parse(value);
const entity = (id) => ({ id, scopeId: 'sample', revision: 1, createdAtMs: 0, updatedAtMs: 0 });
const owner = { personId: 'person-a', engagementId: 'engagement-a' };
const query = {
  personIds: ['person-a'],
  startMs: ms('2026-12-07T00:00Z'),
  endMs: ms('2026-12-08T00:00Z'),
};
const record = (id, start, end) => ({
  ...entity(id),
  ...owner,
  startMs: ms(start),
  endMs: ms(end),
  kind: 'active',
  breaks: [],
  classificationCodes: [],
  state: 'current',
  evidence: { kind: 'manual' },
});
function facts({ records, start = '2026-12-06T22:00Z', end = '2026-12-07T06:00Z', breaks = [] }) {
  return {
    activities: [],
    patterns: [],
    events: [],
    exceptions: [],
    records,
    calendars: [{ ...entity('calendar'), week: Array(7).fill('workday'), overrides: {} }],
    policies: [
      {
        ...entity('policy'),
        dailyThresholdMinutes: 480,
        weekStartsOn: 1,
        paidBreaks: 'exclude',
        latenessToleranceMinutes: 30,
        windows: [],
      },
    ],
    arrangements: [
      {
        ...entity('arrangement'),
        ...owner,
        effectiveFrom: '2026-01-01',
        timeZone: 'UTC',
        calendarId: 'calendar',
        policyId: 'policy',
        expectation: { kind: 'assignments' },
      },
    ],
    assignments: [
      {
        ...entity('assignment'),
        ...owner,
        startMs: ms(start),
        endMs: ms(end),
        timeZone: 'UTC',
        rosterDate: start.slice(0, 10),
        kind: 'active',
        breaks,
        classificationCodes: [],
        state: 'published',
      },
    ],
  };
}
function calculate(
  input,
  context = requiredContext({ query, arrangements: input.arrangements, policies: input.policies }),
) {
  return calculateWork({ facts: input, query, context });
}
const late = (calculation) => calculation.issues.filter((issue) => issue.code === 'late-arrival');

test('overnight arrival evidence outside context does not become a new arrival at midnight', () => {
  const input = facts({
    records: [
      record('on-time', '2026-12-06T22:00Z', '2026-12-06T23:00Z'),
      record('return', '2026-12-07T01:00Z', '2026-12-07T06:00Z'),
    ],
  });
  const result = calculate(input);
  assert.deepEqual(late(result), []);
  assert.equal(result.summaries[0].workedMs, 5 * hour);
  assert.equal(result.summaries[0].unexplainedMs, hour);
  assert.ok(
    result.issues.some(
      (issue) =>
        issue.code === 'unexplained-attendance' &&
        issue.severity === 'blocking' &&
        issue.interval.startMs === query.startMs &&
        issue.interval.endMs === ms('2026-12-07T01:00Z'),
    ),
  );
  assert.deepEqual(
    late(calculate(input, { startMs: ms('2026-12-06T00:00Z'), endMs: query.endMs })),
    [],
  );
});

test('late arrival is concluded only when its original required start is in the relevant accounting context', () => {
  const input = facts({ records: [record('late', '2026-12-07T01:00Z', '2026-12-07T06:00Z')] });
  assert.deepEqual(late(calculate(input)), []);
  const complete = calculate(input, { startMs: ms('2026-12-06T00:00Z'), endMs: query.endMs });
  assert.deepEqual(late(complete), []);
  const fullQuery = { ...query, startMs: ms('2026-12-06T00:00Z') };
  const whole = calculateWork({
    facts: input,
    query: fullQuery,
    context: requiredContext({
      query: fullQuery,
      arrangements: input.arrangements,
      policies: input.policies,
    }),
  });
  assert.deepEqual(
    late(whole).map((issue) => issue.interval),
    [{ startMs: ms('2026-12-06T22:00Z'), endMs: ms('2026-12-07T01:00Z') }],
  );
  const withinDay = facts({
    start: '2026-12-07T09:00Z',
    end: '2026-12-07T17:00Z',
    records: [record('day-late', '2026-12-07T10:00Z', '2026-12-07T17:00Z')],
  });
  assert.deepEqual(
    late(calculate(withinDay)).map((issue) => issue.interval),
    [{ startMs: ms('2026-12-07T09:00Z'), endMs: ms('2026-12-07T10:00Z') }],
  );
});

test('an initial planned break can put the original required start inside context', () => {
  const input = facts({
    breaks: [{ startMs: ms('2026-12-06T22:00Z'), endMs: query.startMs, paid: false }],
    records: [record('after-break', '2026-12-07T01:00Z', '2026-12-07T06:00Z')],
  });
  const result = calculate(input);
  assert.deepEqual(
    late(result).map((issue) => issue.interval),
    [{ startMs: query.startMs, endMs: ms('2026-12-07T01:00Z') }],
  );
  assert.equal(result.summaries[0].unexplainedMs, hour);
});

const gapPattern = (endMinute) => ({
  ...entity('pattern'),
  ...owner,
  timeZone: 'America/New_York',
  anchorDate: '2026-03-08',
  recurrence: { frequency: 'daily', interval: 1 },
  segments: [{ startMinute: 150, startDayOffset: 0, endMinute, endDayOffset: 0, kind: 'active' }],
  classificationCodes: [],
  excludedDates: [],
  overrides: {},
  disambiguation: 'later',
});

test('a gap-inverted occurrence outside the query does not prevent another date from expanding', () => {
  const pattern = gapPattern(195);
  assert.deepEqual(
    expandWorkPattern(pattern, localDayInterval('2026-03-07', pattern.timeZone)),
    [],
  );
  const result = expandWorkPattern(pattern, localDayInterval('2026-03-09', pattern.timeZone));
  assert.deepEqual(
    result.map((row) => [row.rosterDate, row.endMs - row.startMs]),
    [['2026-03-09', 45 * 60_000]],
  );
  assert.throws(
    () => expandWorkPattern(pattern, localDayInterval('2026-03-08', pattern.timeZone)),
    (error) => error.code === 'INVALID_INTERVAL',
  );
});

test('a gap-collapsed occurrence is rejected inside its query and ignored outside it', () => {
  const pattern = gapPattern(210);
  const result = expandWorkPattern(pattern, localDayInterval('2026-03-09', pattern.timeZone));
  assert.deepEqual(
    result.map((row) => [row.rosterDate, row.endMs - row.startMs]),
    [['2026-03-09', hour]],
  );
  assert.throws(
    () => expandWorkPattern(pattern, localDayInterval('2026-03-08', pattern.timeZone)),
    (error) => error.code === 'INVALID_INTERVAL',
  );
});
