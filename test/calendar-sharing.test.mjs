import test from 'node:test';
import assert from 'node:assert/strict';
import { calculateWork, resolveLocalDateTime, addLocalDays } from '../dist/index.js';
import { prepareAccountingContext, assignmentContext } from '../dist/accounting-context.js';
import { calculatePreparedWork } from '../dist/accounting.js';
import { assignment, record, facts, HOUR } from './fixtures.mjs';

function calculate(input, query, detailed = true) {
  const plan = prepareAccountingContext({
    query,
    arrangements: input.arrangements,
    policies: input.policies,
  });
  const context = assignmentContext(plan, input.exceptions);
  return detailed
    ? calculateWork({ facts: input, query, context })
    : calculatePreparedWork(input, plan, context, false);
}

function compareIndividual(input, query) {
  const combined = calculate(input, query);
  for (const personId of query.personIds) {
    const single = calculate(input, { ...query, personIds: [personId] });
    for (const field of ['entries', 'summaries', 'personSummaries', 'issues'])
      assert.deepEqual(
        combined[field].filter((row) => row.personId === personId),
        single[field],
        field + ': ' + personId,
      );
  }
  const summaryOnly = calculate(input, query, false);
  assert.deepEqual(summaryOnly.entries, []);
  for (const field of ['summaries', 'personSummaries', 'issues', 'inputs'])
    assert.deepEqual(summaryOnly[field], combined[field], field);
  return combined;
}

function makeDay(input, personId, zone, date, from, to, extra = {}) {
  const startMs = resolveLocalDateTime({
    date,
    minute: from,
    timeZone: zone,
    disambiguation: 'earlier',
  });
  const endMs = resolveLocalDateTime({ date, minute: to, timeZone: zone, disambiguation: 'later' });
  const owner = {
    personId,
    engagementId: 'engagement-a',
    timeZone: zone,
    rosterDate: date,
    ...extra,
  };
  const id = personId + '-' + date;
  input.assignments.push(assignment('plan-' + id, startMs, endMs, owner));
  input.records.push(record('record-' + id, startMs, endMs, owner));
}

test('shared calendar metadata preserves each arrangement identity and independent policy quantities', () => {
  const zone = 'Asia/Bangkok',
    date = '2026-12-07';
  const input = facts(
    {},
    {
      dailyOvertime: { thresholdMinutes: 240 },
      periodOvertime: { thresholdMinutes: 1200 },
      windows: [{ code: 'morning', startMinute: 480, endMinute: 720 }],
    },
    { timeZone: zone, calendarId: 'missing-calendar' },
  );
  const original = input.arrangements[0];
  input.arrangements.push({ ...original, id: 'arrangement-b', personId: 'person-b' });
  input.arrangements.push({
    ...original,
    id: 'arrangement-c',
    personId: 'person-c',
    calendarId: 'calendar',
  });
  for (const personId of ['person-a', 'person-b', 'person-c'])
    for (let d = 0; d < 3; d++) makeDay(input, personId, zone, addLocalDays(date, d), 480, 900);
  const query = {
    personIds: ['person-a', 'person-b', 'person-c'],
    startMs: resolveLocalDateTime({ date, minute: 0, timeZone: zone }),
    endMs: resolveLocalDateTime({ date: addLocalDays(date, 3), minute: 0, timeZone: zone }),
  };
  const combined = compareIndividual(input, query);
  for (const summary of combined.summaries) {
    assert.equal(summary.workedMs, 21 * HOUR);
    assert.equal(summary.dailyOvertimeMs, 9 * HOUR);
    assert.equal(summary.byCode.morning, 12 * HOUR);
  }
  for (const [personId, arrangementId] of [
    ['person-a', 'arrangement'],
    ['person-b', 'arrangement-b'],
  ]) {
    const warnings = combined.issues.filter(
      (issue) => issue.personId === personId && issue.code === 'missing-calendar',
    );
    assert.ok(warnings.length > 0);
    for (const issue of warnings) {
      assert.ok(issue.sourceIds.includes(arrangementId));
      assert.ok(
        !issue.sourceIds.includes(personId === 'person-a' ? 'arrangement-b' : 'arrangement'),
      );
    }
  }
  assert.ok(
    !combined.issues.some(
      (issue) => issue.personId === 'person-c' && issue.code === 'missing-calendar',
    ),
  );
});

test('shared dates respect fold windows, mixed fallback zones, partial arrangements and independent effective policies', () => {
  const zone = 'America/New_York',
    date = '2026-11-01';
  const input = facts(
    {},
    {
      dailyOvertime: { thresholdMinutes: 120 },
      periodOvertime: { thresholdMinutes: 600 },
      windows: [{ code: 'night', startMinute: 90, endMinute: 150 }],
    },
    { timeZone: zone, effectiveFrom: '2026-10-01' },
  );
  const original = input.arrangements[0];
  input.arrangements.push({ ...original, id: 'arrangement-b', personId: 'person-b' });
  input.arrangements.push({
    ...original,
    id: 'arrangement-c',
    personId: 'person-c',
    effectiveFrom: '2026-11-02',
  });
  input.arrangements.push({
    ...original,
    id: 'arrangement-d',
    personId: 'person-d',
    effectiveTo: '2026-11-02',
  });
  input.arrangements.push({
    ...original,
    id: 'arrangement-d-next',
    personId: 'person-d',
    effectiveFrom: '2026-11-02',
    policyId: 'next-policy',
  });
  input.policies.push({
    ...input.policies[0],
    id: 'next-policy',
    dailyOvertime: { thresholdMinutes: 180 },
    weekStartsOn: 0,
  });
  for (const personId of ['person-a', 'person-b', 'person-c', 'person-d', 'person-e']) {
    makeDay(
      input,
      personId,
      zone,
      date,
      60,
      240,
      personId === 'person-b' ? { timeZone: 'UTC' } : {},
    );
    makeDay(input, personId, zone, addLocalDays(date, 1), 60, 240);
  }
  const query = {
    personIds: ['person-a', 'person-b', 'person-c', 'person-d', 'person-e'],
    startMs: resolveLocalDateTime({ date, minute: 0, timeZone: zone }),
    endMs: resolveLocalDateTime({ date: addLocalDays(date, 2), minute: 0, timeZone: zone }),
  };
  const combined = compareIndividual(input, query);
  for (const summary of combined.summaries) assert.equal(summary.workedMs, 7 * HOUR);
  // 01:30–02:30 covers 1.5 elapsed hours during the fold, then 1 hour on the next day.
  assert.equal(combined.summaries[0].byCode.night, 2.5 * HOUR);
  assert.ok(
    combined.issues.some(
      (issue) => issue.personId === 'person-c' && issue.code === 'missing-arrangement',
    ),
  );
});

test('calendar reuse is local to a calculation, including changes to existing policy and calendar identities', () => {
  const date = '2026-12-07',
    zone = 'Asia/Bangkok';
  const input = facts({}, { dailyOvertime: { thresholdMinutes: 240 } }, { timeZone: zone });
  input.arrangements.push({ ...input.arrangements[0], id: 'arrangement-b', personId: 'person-b' });
  for (const personId of ['person-a', 'person-b']) makeDay(input, personId, zone, date, 480, 840);
  const query = {
    personIds: ['person-a', 'person-b'],
    startMs: resolveLocalDateTime({ date, minute: 0, timeZone: zone }),
    endMs: resolveLocalDateTime({ date: addLocalDays(date, 1), minute: 0, timeZone: zone }),
  };
  const original = compareIndividual(input, query);
  const updated = {
    ...input,
    policies: [{ ...input.policies[0], revision: 2, dailyOvertime: { thresholdMinutes: 300 } }],
    calendars: [{ ...input.calendars[0], revision: 2, overrides: { [date]: { kind: 'holiday' } } }],
  };
  const changed = compareIndividual(updated, query);
  for (const summary of original.summaries) {
    assert.equal(summary.dailyOvertimeMs, 2 * HOUR);
    assert.equal(summary.byDayKind.workday, 6 * HOUR);
  }
  for (const summary of changed.summaries) {
    assert.equal(summary.dailyOvertimeMs, HOUR);
    assert.equal(summary.byDayKind.holiday, 6 * HOUR);
  }
  assert.ok(changed.inputs.some((ref) => ref.table === 'policies' && ref.revision === 2));
  assert.ok(original.inputs.some((ref) => ref.table === 'policies' && ref.revision === 1));
});
