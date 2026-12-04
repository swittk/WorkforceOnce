import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createMemoryStore,
  createWorkforce,
  calculateWork,
  requiredContext,
} from '../dist/index.js';

const HOUR = 3_600_000;
const at = (value) => Date.parse(value + 'Z');
const owner = { personId: 'person-a', engagementId: 'engagement-a' };
const queryFor = (start, end) => ({
  personIds: [owner.personId],
  startMs: at(start),
  endMs: at(end),
});
const week = { startMs: at('2026-12-07T00:00:00'), endMs: at('2026-12-14T00:00:00') };
const summary = (result) => result.summaries.find((row) => row.engagementId === owner.engagementId);
const hasConflict = (result) =>
  result.issues.some(
    (issue) => issue.code === 'weekly-policy-conflict' && issue.severity === 'blocking',
  );

async function fixture() {
  let serial = 0,
    tick = 0;
  const command = (name) => ({ commandId: name + '-' + ++serial, actorId: 'reviewer-a' });
  const workforce = createWorkforce({
    scopeId: 'example',
    store: createMemoryStore(),
    clock: () => at('2026-12-20T12:00:00') + tick++,
  });
  const calendar = await workforce.calendars.create({
    ...command('calendar'),
    id: 'calendar-a',
    week: Array(7).fill('workday'),
    overrides: {},
  });
  const commonPolicy = {
    dailyThresholdMinutes: 480,
    weekStartsOn: 1,
    paidBreaks: 'exclude',
    latenessToleranceMinutes: 0,
    windows: [],
  };
  const predecessorPolicy = await workforce.policies.create({
    ...command('weekly-policy'),
    id: 'weekly-policy',
    ...commonPolicy,
    weeklyThresholdMinutes: 600,
  });
  const successorPolicy = await workforce.policies.create({
    ...command('daily-policy'),
    id: 'daily-policy',
    ...commonPolicy,
  });
  const commonArrangement = {
    ...owner,
    timeZone: 'UTC',
    calendarId: calendar.id,
    expectation: { kind: 'none' },
  };
  const predecessor = await workforce.arrangements.create({
    ...command('predecessor'),
    id: 'predecessor',
    ...commonArrangement,
    policyId: predecessorPolicy.id,
    effectiveFrom: '2026-12-07',
    effectiveTo: '2026-12-10',
  });
  const successor = await workforce.arrangements.create({
    ...command('successor'),
    id: 'successor',
    ...commonArrangement,
    policyId: successorPolicy.id,
    effectiveFrom: '2026-12-10',
  });
  const records = await workforce.attendance.recordMany({
    ...command('work'),
    values: ['2026-12-07', '2026-12-08', '2026-12-10', '2026-12-11', '2026-12-14'].map((date) => ({
      id: 'work-' + date,
      ...owner,
      startMs: at(date + 'T08:00:00'),
      endMs: at(date + 'T16:00:00'),
    })),
  });
  const facts = {
    activities: [],
    calendars: [calendar],
    policies: [predecessorPolicy, successorPolicy],
    arrangements: [predecessor, successor],
    records,
    assignments: [],
    patterns: [],
    events: [],
    exceptions: [],
  };
  return { workforce, command, facts, predecessor, predecessorPolicy };
}

for (const [label, query, expectedHours] of [
  ['Thursday', queryFor('2026-12-10T00:00:00', '2026-12-11T00:00:00'), 8],
  ['later Friday slice', queryFor('2026-12-11T13:00:00', '2026-12-11T17:00:00'), 3],
]) {
  test(label + ' includes the expired weekly predecessor and cannot be approved', async () => {
    const { workforce, command, predecessor, predecessorPolicy } = await fixture();
    const result = await workforce.time.calculate(query);
    assert.deepEqual(result.context, week);
    assert.equal(summary(result).workedMs, expectedHours * HOUR);
    assert.ok(hasConflict(result));
    assert.ok(
      result.inputs.some((ref) => ref.table === 'arrangements' && ref.id === predecessor.id),
    );
    assert.ok(
      result.inputs.some((ref) => ref.table === 'policies' && ref.id === predecessorPolicy.id),
    );
    await assert.rejects(
      workforce.reviews.approve({
        ...command('approve'),
        id: 'conflicting-review',
        query,
      }),
      (error) => error.code === 'REVIEW_BLOCKED',
    );
    assert.equal((await workforce.reviews.find()).items.length, 0);
  });
}

test('a predecessor that ended in the previous week does not extend or block the next week', async () => {
  const { workforce, command, facts, predecessor, predecessorPolicy } = await fixture();
  const query = queryFor('2026-12-14T00:00:00', '2026-12-15T00:00:00');
  const expectedContext = { startMs: query.startMs, endMs: query.endMs };
  assert.deepEqual(
    requiredContext({ query, arrangements: facts.arrangements, policies: facts.policies }),
    expectedContext,
  );
  const result = await workforce.time.calculate(query);
  assert.deepEqual(result.context, expectedContext);
  assert.equal(summary(result).workedMs, 8 * HOUR);
  assert.equal(hasConflict(result), false);
  assert.ok(
    !result.inputs.some((ref) => ref.table === 'arrangements' && ref.id === predecessor.id),
  );
  assert.ok(
    !result.inputs.some((ref) => ref.table === 'policies' && ref.id === predecessorPolicy.id),
  );
  const review = await workforce.reviews.approve({
    ...command('approve-next-week'),
    id: 'next-week-review',
    query,
  });
  assert.equal(review.state, 'approved');
  assert.equal((await workforce.reviews.status(review.id)).stale, false);
});

test('explicit complete predecessor context matches facade calculation while truncated context is rejected', async () => {
  const { workforce, facts } = await fixture();
  const query = queryFor('2026-12-10T00:00:00', '2026-12-11T00:00:00');
  const direct = calculateWork({ facts, query, context: week });
  const composed = await workforce.time.calculate(query);
  assert.deepEqual(composed, direct);
  assert.ok(hasConflict(direct));
  assert.throws(
    () =>
      calculateWork({
        facts,
        query,
        context: { startMs: query.startMs, endMs: query.endMs },
      }),
    (error) => error.code === 'INCOMPLETE_CONTEXT',
  );
});
