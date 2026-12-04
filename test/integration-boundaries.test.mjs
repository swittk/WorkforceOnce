import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore, createWorkforce } from '../dist/index.js';

const HOUR = 3_600_000;
const at = (value) => Date.parse(value + 'Z');
const owner = { personId: 'person-a', engagementId: 'engagement-a' };
const queryFor = (date) => ({
  personIds: [owner.personId],
  startMs: at(date + 'T00:00:00'),
  endMs: at(date + 'T00:00:00') + 24 * HOUR,
});
function summary(calculation) {
  const found = calculation.summaries.find(
    (row) => row.personId === owner.personId && row.engagementId === owner.engagementId,
  );
  assert.ok(found, 'The selected engagement has a summary');
  return found;
}
function eventReferences(calculation) {
  return calculation.inputs
    .filter((ref) => ref.table === 'events')
    .map((ref) => ref.id)
    .sort();
}
function noOrphanEvents(calculation) {
  assert.ok(!calculation.issues.some((issue) => issue.code === 'unreconciled-event'));
}
async function fixture() {
  let serial = 0,
    tick = 0;
  const command = (name) => ({ commandId: name + '-' + ++serial, actorId: 'reviewer-a' });
  const workforce = createWorkforce({
    scopeId: 'example',
    store: createMemoryStore(),
    clock: () => at('2026-11-10T12:00:00') + tick++,
  });
  await workforce.calendars.create({
    ...command('calendar'),
    id: 'calendar-a',
    week: Array(7).fill('workday'),
    overrides: {},
  });
  await workforce.policies.create({
    ...command('policy'),
    id: 'policy-a',
    dailyThresholdMinutes: 480,
    weekStartsOn: 1,
    paidBreaks: 'exclude',
    latenessToleranceMinutes: 0,
    windows: [],
  });
  await workforce.arrangements.create({
    ...command('arrangement'),
    id: 'arrangement-a',
    ...owner,
    effectiveFrom: '2026-01-01',
    timeZone: 'UTC',
    calendarId: 'calendar-a',
    policyId: 'policy-a',
    expectation: { kind: 'none' },
  });
  return { workforce, command };
}
async function reconcile(workforce, command, startMs, endMs) {
  const events = await workforce.events.recordMany({
    ...command('events'),
    values: [
      {
        id: 'check-in',
        ...owner,
        atMs: startMs,
        type: 'check-in',
        source: { system: 'clock', id: 'in-a' },
      },
      {
        id: 'check-out',
        ...owner,
        atMs: endMs,
        type: 'check-out',
        source: { system: 'clock', id: 'out-a' },
      },
    ],
  });
  const result = await workforce.attendance.reconcileEvents({
    ...command('reconcile'),
    eventIds: events.map((event) => event.id),
  });
  assert.equal(result.records.length, 1);
  assert.equal(result.issues.length, 0);
  return result.records[0];
}

test('assignment counts use roster dates even when all physical work is on a later day', async () => {
  const { workforce, command } = await fixture();
  const assignment = await workforce.assignments.create({
    ...command('later-segment'),
    id: 'later-segment',
    ...owner,
    rosterDate: '2026-11-02',
    timeZone: 'UTC',
    startMs: at('2026-11-03T01:00:00'),
    endMs: at('2026-11-03T05:00:00'),
    state: 'published',
  });
  const rosterDay = await workforce.time.calculate(queryFor('2026-11-02'));
  assert.equal(summary(rosterDay).assignmentCount, 1);
  assert.equal(summary(rosterDay).plannedMs, 0);
  assert.ok(
    rosterDay.inputs.some((ref) => ref.table === 'assignments' && ref.id === assignment.id),
  );
  const physicalDay = await workforce.time.calculate(queryFor('2026-11-03'));
  assert.equal(summary(physicalDay).assignmentCount, 0);
  assert.equal(summary(physicalDay).plannedMs, 4 * HOUR);
});

test('overnight reconciliation loads both raw events and keeps ownership after voiding', async () => {
  const { workforce, command } = await fixture();
  const actual = await reconcile(
    workforce,
    command,
    at('2026-11-02T22:00:00'),
    at('2026-11-03T06:00:00'),
  );
  const query = queryFor('2026-11-03');
  const result = await workforce.time.calculate(query);
  assert.deepEqual(result.context, { startMs: query.startMs, endMs: query.endMs });
  assert.equal(summary(result).workedMs, 6 * HOUR);
  assert.equal(summary(result).regularMs, 6 * HOUR);
  assert.deepEqual(eventReferences(result), ['check-in', 'check-out']);
  noOrphanEvents(result);
  const review = await workforce.reviews.approve({
    ...command('review'),
    id: 'overnight-review',
    query,
  });
  const savedSnapshot = JSON.stringify(review.snapshot);
  const discarded = await workforce.attendance.void({
    ...command('discard'),
    id: actual.id,
    expectedRevision: actual.revision,
    reason: 'Discard duplicate attendance evidence',
  });
  const after = await workforce.time.calculate(query);
  assert.equal(summary(after).workedMs, 0);
  assert.deepEqual(eventReferences(after), ['check-in', 'check-out']);
  assert.ok(
    after.inputs.some(
      (ref) =>
        ref.table === 'records' && ref.id === discarded.id && ref.revision === discarded.revision,
    ),
  );
  noOrphanEvents(after);
  const status = await workforce.reviews.status(review.id);
  assert.equal(status.stale, true);
  assert.equal(summary(status.current).workedMs, 0);
  assert.equal(summary(status.review.snapshot).workedMs, 6 * HOUR);
  assert.equal(JSON.stringify(status.review.snapshot), savedSnapshot);
  assert.equal((await workforce.events.find()).items.length, 2);
});

test('corrected event attendance retains original-day ownership and counts only on its new day', async () => {
  const { workforce, command } = await fixture();
  const actual = await reconcile(
    workforce,
    command,
    at('2026-11-02T08:00:00'),
    at('2026-11-02T16:00:00'),
  );
  const corrected = await workforce.attendance.correct({
    ...command('correct-date'),
    id: actual.id,
    expectedRevision: actual.revision,
    value: { ...owner, startMs: at('2026-11-04T08:00:00'), endMs: at('2026-11-04T16:00:00') },
    reason: 'Correct the recorded work date',
  });
  const originalDay = await workforce.time.calculate(queryFor('2026-11-02'));
  assert.equal(summary(originalDay).workedMs, 0);
  assert.deepEqual(eventReferences(originalDay), ['check-in', 'check-out']);
  assert.ok(
    originalDay.inputs.some(
      (ref) =>
        ref.table === 'records' && ref.id === corrected.id && ref.revision === corrected.revision,
    ),
  );
  noOrphanEvents(originalDay);
  const correctedDay = await workforce.time.calculate(queryFor('2026-11-04'));
  assert.equal(summary(correctedDay).workedMs, 8 * HOUR);
  assert.equal(summary(correctedDay).regularMs, 8 * HOUR);
  assert.deepEqual(eventReferences(correctedDay), ['check-in', 'check-out']);
  noOrphanEvents(correctedDay);
});

test('materialization preserves existing and cancelled occurrences after pattern revision', async () => {
  const { workforce, command } = await fixture();
  const patternData = {
    ...owner,
    timeZone: 'UTC',
    anchorDate: '2026-11-02',
    untilDate: '2026-11-03',
    recurrence: { frequency: 'daily', interval: 1 },
    segments: [
      { startMinute: 480, startDayOffset: 0, endMinute: 960, endDayOffset: 0, kind: 'active' },
    ],
    classificationCodes: [],
    excludedDates: [],
    overrides: {},
    disambiguation: 'reject',
  };
  const pattern = await workforce.patterns.create({
    ...command('pattern'),
    id: 'daily-pattern',
    ...patternData,
  });
  const window = { startMs: at('2026-11-02T00:00:00'), endMs: at('2026-11-03T00:00:00') };
  const first = await workforce.patterns.materialize({
    ...command('materialize'),
    id: pattern.id,
    expectedRevision: pattern.revision,
    window,
    state: 'published',
  });
  assert.equal(first.createdCount, 1);
  assert.equal(first.existingCount, 0);
  const original = first.assignments[0];
  assert.equal(original.state, 'published');
  assert.equal(original.startMs, at('2026-11-02T08:00:00'));
  const revised = await workforce.patterns.revise({
    ...command('retime-pattern'),
    id: pattern.id,
    expectedRevision: pattern.revision,
    value: {
      ...patternData,
      segments: [
        { startMinute: 540, startDayOffset: 0, endMinute: 1020, endDayOffset: 0, kind: 'active' },
      ],
    },
    reason: 'Use later times for newly materialized work',
  });
  const repeat = await workforce.patterns.materialize({
    ...command('repeat'),
    id: revised.id,
    expectedRevision: revised.revision,
    window,
    state: 'published',
  });
  assert.equal(repeat.createdCount, 0);
  assert.equal(repeat.existingCount, 1);
  assert.deepEqual(repeat.assignments, [original]);
  const cancelled = await workforce.assignments.cancel({
    ...command('cancel'),
    id: original.id,
    expectedRevision: original.revision,
    reason: 'The occurrence is no longer required',
  });
  const afterCancellation = await workforce.patterns.materialize({
    ...command('repeat-after-cancel'),
    id: revised.id,
    expectedRevision: revised.revision,
    window,
    state: 'published',
  });
  assert.equal(afterCancellation.createdCount, 0);
  assert.equal(afterCancellation.existingCount, 1);
  assert.deepEqual(afterCancellation.assignments, [cancelled]);
  assert.equal((await workforce.assignments.find()).items.length, 1);
  assert.deepEqual(
    (await workforce.assignments.history(original.id)).map((row) => row.value.state),
    ['published', 'cancelled'],
  );
});
