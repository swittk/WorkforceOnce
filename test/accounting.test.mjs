import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateWork, requiredContext, calculationInputKey } from '../dist/accounting.js';
import { localDayInterval, resolveLocalDateTime } from '../dist/time.js';

const HOUR = 3_600_000,
  DAY = 24 * HOUR,
  MONDAY = Date.parse('2026-12-07T00:00:00Z');
const entity = (id) => ({ id, scopeId: 'example', revision: 1, createdAtMs: 0, updatedAtMs: 0 });
const record = (id, startMs, endMs, extra = {}) => ({
  ...entity(id),
  personId: 'person',
  engagementId: 'engagement',
  startMs,
  endMs,
  kind: 'active',
  breaks: [],
  classificationCodes: [],
  evidence: { kind: 'manual' },
  state: 'current',
  ...extra,
});
function facts(extra = {}, policy = {}, arrangement = {}) {
  return {
    activities: [],
    patterns: [],
    assignments: [],
    exceptions: [],
    records: [],
    events: [],
    calendars: [{ ...entity('calendar'), week: Array(7).fill('workday'), overrides: {} }],
    policies: [
      {
        ...entity('policy'),
        weekStartsOn: 1,
        paidBreaks: 'exclude',
        latenessToleranceMinutes: 0,
        windows: [],
        ...policy,
      },
    ],
    arrangements: [
      {
        ...entity('arrangement'),
        personId: 'person',
        engagementId: 'engagement',
        effectiveFrom: '2026-01-01',
        timeZone: 'UTC',
        calendarId: 'calendar',
        policyId: 'policy',
        expectation: { kind: 'none' },
        ...arrangement,
      },
    ],
    ...extra,
  };
}
function calculate(input, window = { startMs: MONDAY, endMs: MONDAY + DAY }) {
  const query = { ...window, personIds: ['person'] };
  return calculateWork({
    facts: input,
    query,
    context: requiredContext({ query, arrangements: input.arrangements, policies: input.policies }),
  });
}
const summary = (result) => result.summaries[0];

test('classification uses full daily history before clipping', () => {
  const input = facts(
    {
      records: [
        record('morning', MONDAY + 8 * HOUR, MONDAY + 12 * HOUR),
        record('afternoon', MONDAY + 13 * HOUR, MONDAY + 17 * HOUR),
      ],
    },
    { dailyThresholdMinutes: 240 },
  );
  const result = calculate(input, { startMs: MONDAY + 13 * HOUR, endMs: MONDAY + 17 * HOUR });
  assert.equal(summary(result).workedMs, 4 * HOUR);
  assert.equal(summary(result).dailyOvertimeMs, 4 * HOUR);
  assert.equal(summary(result).regularMs, 0);
  assert.ok(result.entries.every((entry) => entry.startMs >= MONDAY + 13 * HOUR));
});

test('threshold cuts preserve milliseconds without rounding', () => {
  const result = calculate(
    facts(
      { records: [record('actual', MONDAY + 8 * HOUR, MONDAY + 8 * HOUR + 60_001)] },
      { dailyThresholdMinutes: 1 },
    ),
  );
  assert.equal(summary(result).regularMs, 60_000);
  assert.equal(summary(result).dailyOvertimeMs, 1);
});

test('overlapping attribution for one activity or code is counted once', () => {
  const result = summary(
    calculate(
      facts({
        records: [
          record('first', MONDAY + 8 * HOUR, MONDAY + 12 * HOUR, {
            activityId: 'care',
            classificationCodes: ['constructor', '__proto__'],
          }),
          record('second', MONDAY + 10 * HOUR, MONDAY + 14 * HOUR, {
            activityId: 'care',
            classificationCodes: ['constructor', '__proto__'],
          }),
        ],
      }),
    ),
  );
  assert.equal(result.workedMs, 6 * HOUR);
  assert.equal(result.byActivity.care, 6 * HOUR);
  assert.equal(result.byCode.constructor, 6 * HOUR);
  assert.equal(result.byCode.__proto__, 6 * HOUR);
});

test('unreconciled events and open records remain blocking', () => {
  const event = {
    ...entity('punch'),
    personId: 'person',
    engagementId: 'engagement',
    atMs: MONDAY + 8 * HOUR,
    type: 'check-in',
    source: { system: 'clock', id: 'punch-1' },
  };
  const orphan = calculate(facts({ events: [event] }));
  assert.ok(
    orphan.issues.some(
      (issue) => issue.code === 'unreconciled-event' && issue.severity === 'blocking',
    ),
  );
  const reconciled = calculate(
    facts({
      events: [event],
      records: [
        record('open', event.atMs, null, { evidence: { kind: 'events', eventIds: ['punch'] } }),
      ],
    }),
  );
  assert.equal(summary(reconciled).workedMs, 0);
  assert.equal(summary(reconciled).absenceMs, 0);
  assert.ok(reconciled.issues.some((issue) => issue.code === 'incomplete-attendance'));
  assert.ok(!reconciled.issues.some((issue) => issue.code === 'unreconciled-event'));
});

test('late insertion changes review identity even when totals stay equal', () => {
  const original = facts({ records: [record('one', MONDAY + 8 * HOUR, MONDAY + 16 * HOUR)] });
  const before = calculate(original);
  const after = calculate({
    ...original,
    records: [...original.records, record('two', MONDAY + 9 * HOUR, MONDAY + 10 * HOUR)],
  });
  assert.equal(summary(before).workedMs, summary(after).workedMs);
  assert.notEqual(calculationInputKey(before), calculationInputKey(after));
  assert.equal(
    before.inputs.some((input) => input.id === 'two'),
    false,
  );
});

test('input ordering does not change output or dependency identity', () => {
  const input = facts({
    records: [
      record('b', MONDAY + 10 * HOUR, MONDAY + 14 * HOUR, { activityId: 'b' }),
      record('a', MONDAY + 8 * HOUR, MONDAY + 12 * HOUR, { activityId: 'a' }),
    ],
  });
  const before = calculate(input);
  const after = calculate({ ...input, records: [...input.records].reverse() });
  assert.deepEqual(after, before);
  assert.equal(calculationInputKey(after), calculationInputKey(before));
});

test('different overlapping exception codes cannot double credit time', () => {
  const exceptions = ['personal', 'medical'].map((code) => ({
    ...entity(code),
    personId: 'person',
    engagementId: 'engagement',
    type: 'leave',
    code,
    paid: true,
    state: 'approved',
    period: { kind: 'interval', startMs: MONDAY + 8 * HOUR, endMs: MONDAY + 12 * HOUR },
  }));
  const result = calculate(facts({ exceptions }));
  assert.equal(summary(result).creditedMs, 0);
  assert.ok(result.issues.some((issue) => issue.code === 'overlapping-exceptions'));
});

test('fold labeling includes both occurrences and the offset boundary', () => {
  const timeZone = 'America/New_York',
    date = '2026-11-01';
  const startMs = resolveLocalDateTime({ date, minute: 0, timeZone });
  const endMs = resolveLocalDateTime({ date, minute: 240, timeZone });
  const result = calculate(
    facts(
      { records: [record('fall', startMs, endMs)] },
      { windows: [{ code: 'window', startMinute: 90, endMinute: 150 }] },
      { timeZone },
    ),
    localDayInterval(date, timeZone),
  );
  assert.equal(summary(result).workedMs, 5 * HOUR);
  assert.equal(summary(result).byCode.window, 1.5 * HOUR);
});

test('nonexistent local clock portions contribute no window duration', () => {
  const timeZone = 'America/New_York',
    date = '2026-03-08';
  const startMs = resolveLocalDateTime({ date, minute: 0, timeZone });
  const endMs = resolveLocalDateTime({ date, minute: 240, timeZone });
  const result = calculate(
    facts(
      { records: [record('spring', startMs, endMs)] },
      { windows: [{ code: 'window', startMinute: 135, endMinute: 195 }] },
      { timeZone },
    ),
    localDayInterval(date, timeZone),
  );
  assert.equal(summary(result).workedMs, 3 * HOUR);
  assert.equal(summary(result).byCode.window, HOUR / 4);
});

for (const [name, recordChanges] of [
  ['voided attendance', { state: 'voided' }],
  [
    'attendance corrected outside the report',
    { startMs: MONDAY + DAY + 8 * HOUR, endMs: MONDAY + DAY + 16 * HOUR },
  ],
]) {
  test(name + ' retains ownership and revision references for raw evidence', () => {
    const events = [
      {
        ...entity('in'),
        personId: 'person',
        engagementId: 'engagement',
        atMs: MONDAY + 8 * HOUR,
        type: 'check-in',
        source: { system: 'clock', id: 'in-1' },
      },
      {
        ...entity('out'),
        personId: 'person',
        engagementId: 'engagement',
        atMs: MONDAY + 16 * HOUR,
        type: 'check-out',
        source: { system: 'clock', id: 'out-1' },
      },
    ];
    const actual = record('actual', events[0].atMs, events[1].atMs, {
      revision: 2,
      evidence: { kind: 'events', eventIds: ['in', 'out'] },
      ...recordChanges,
    });
    const input = facts({ events, records: [actual] });
    const result = calculate(input);
    assert.equal(summary(result).workedMs, 0);
    assert.ok(!result.issues.some((issue) => issue.code === 'unreconciled-event'));
    assert.ok(
      result.inputs.some(
        (ref) => ref.table === 'records' && ref.id === 'actual' && ref.revision === 2,
      ),
    );
    assert.ok(result.inputs.some((ref) => ref.table === 'events' && ref.id === 'in'));
    const revised = calculate({ ...input, records: [{ ...actual, revision: 3 }] });
    assert.notEqual(calculationInputKey(result), calculationInputKey(revised));
  });
}
