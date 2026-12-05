import test from 'node:test';
import assert from 'node:assert/strict';
import { createWorkforce, createMemoryStore } from '../dist/index.js';

const hour = 3_600_000;
const ms = (value) => Date.parse(value);
const at = (clock) => ms(`2026-12-07T${clock}:00Z`);
const query = { personIds: ['person-a'], startMs: at('00:00'), endMs: ms('2026-12-08T00:00:00Z') };
const errorCode = (expected) => (error) => error.code === expected;
const owner = { personId: 'person-a', engagementId: 'engagement-a' };
const summary = (calculation) => {
  const result = calculation.summaries.find(
    (row) => row.personId === owner.personId && row.engagementId === owner.engagementId,
  );
  assert.ok(result, 'The selected engagement has a summary');
  return result;
};

async function fixture({ weeklyThresholdMinutes } = {}) {
  const store = createMemoryStore();
  let serial = 0;
  let tick = 0;
  const command = (label) => ({ commandId: `${label}-${++serial}`, actorId: 'scheduler-a' });
  const workforce = createWorkforce({
    store,
    scopeId: 'sample',
    clock: () => ms('2026-12-10T12:00:00Z') + tick++,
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
    dailyOvertime: { thresholdMinutes: 480 },
    ...(weeklyThresholdMinutes === undefined
      ? {}
      : { periodOvertime: { thresholdMinutes: weeklyThresholdMinutes } }),
    weekStartsOn: 1,
    creditPaidBreaks: false,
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
  });
  return { workforce, command, store };
}

async function assignment(workforce, command, extra = {}) {
  return workforce.assignments.create({
    ...command('assignment'),
    id: 'assignment-a',
    ...owner,
    startMs: at('09:00'),
    endMs: at('17:00'),
    rosterDate: '2026-12-07',
    timeZone: 'UTC',
    ...extra,
  });
}

test('approval captures exact facts; correction, reopening and reapproval preserve old history', async () => {
  const { workforce, command } = await fixture();
  const original = await workforce.attendance.record({
    ...command('record'),
    id: 'work-a',
    ...owner,
    startMs: at('09:00'),
    endMs: at('17:00'),
  });
  const approved = await workforce.reviews.approve({
    ...command('approve'),
    id: 'review-a',
    query,
  });
  const savedSnapshot = JSON.stringify(approved.snapshot);
  assert.equal(approved.state, 'approved');
  assert.equal(summary(approved.snapshot).workedMs, 8 * hour);
  assert.equal((await workforce.reviews.status(approved.id)).stale, false);

  const corrected = await workforce.attendance.correct({
    ...command('correct'),
    id: original.id,
    expectedRevision: original.revision,
    value: { ...owner, startMs: at('09:00'), endMs: at('18:00') },
    reason: 'Confirmed later finish',
  });
  assert.equal(corrected.revision, 2);
  const status = await workforce.reviews.status(approved.id);
  assert.equal(status.stale, true);
  assert.equal(summary(status.current).workedMs, 9 * hour);
  assert.equal(summary(status.current).dailyOvertimeMs, hour);
  assert.equal(JSON.stringify(status.review.snapshot), savedSnapshot);
  assert.equal(JSON.stringify(approved.snapshot), savedSnapshot);
  const recordHistory = await workforce.attendance.history(original.id);
  assert.equal(recordHistory.length, 2);
  assert.equal(recordHistory[0].value.endMs, at('17:00'));
  assert.equal(recordHistory[1].value.endMs, at('18:00'));
  assert.equal(recordHistory[1].audit.reason, 'Confirmed later finish');

  await assert.rejects(
    workforce.reviews.approve({
      ...command('approve-again'),
      id: approved.id,
      query,
      expectedRevision: approved.revision,
    }),
    errorCode('INVALID_TRANSITION'),
  );
  const reopened = await workforce.reviews.reopen({
    ...command('reopen'),
    id: approved.id,
    expectedRevision: approved.revision,
    reason: 'Review corrected attendance',
  });
  assert.equal(reopened.state, 'reopened');
  const replacement = await workforce.reviews.approve({
    ...command('reapprove'),
    id: reopened.id,
    query,
    expectedRevision: reopened.revision,
  });
  assert.equal(replacement.revision, 3);
  assert.equal(summary(replacement.snapshot).workedMs, 9 * hour);
  assert.equal((await workforce.reviews.status(approved.id)).stale, false);
  const reviewHistory = await workforce.reviews.history(approved.id);
  assert.deepEqual(
    reviewHistory.map((row) => row.value.state),
    ['approved', 'reopened', 'approved'],
  );
  assert.equal(JSON.stringify(reviewHistory[0].value.snapshot), savedSnapshot);
  assert.equal(JSON.stringify(reviewHistory[1].value.snapshot), savedSnapshot);
  assert.equal(summary(reviewHistory[2].value.snapshot).workedMs, 9 * hour);
});

test('review freshness detects late insertions but ignores another person outside the selection', async () => {
  const { workforce, command } = await fixture();
  await workforce.attendance.record({
    ...command('first-work'),
    id: 'work-a',
    ...owner,
    startMs: at('09:00'),
    endMs: at('12:00'),
  });
  const approved = await workforce.reviews.approve({
    ...command('approve'),
    id: 'review-a',
    query,
  });
  await workforce.attendance.record({
    ...command('other-work'),
    id: 'work-other',
    personId: 'person-b',
    engagementId: 'engagement-b',
    startMs: at('13:00'),
    endMs: at('15:00'),
  });
  assert.equal((await workforce.reviews.status(approved.id)).stale, false);
  await workforce.attendance.record({
    ...command('late-work'),
    id: 'work-late',
    ...owner,
    startMs: at('13:00'),
    endMs: at('15:00'),
  });
  const status = await workforce.reviews.status(approved.id);
  assert.equal(status.stale, true);
  assert.equal(summary(status.review.snapshot).workedMs, 3 * hour);
  assert.equal(summary(status.current).workedMs, 5 * hour);
  assert.ok(
    status.current.inputs.some((input) => input.table === 'records' && input.id === 'work-late'),
  );
});

test('a late record outside the report still invalidates its complete weekly context', async () => {
  const { workforce, command } = await fixture({ weeklyThresholdMinutes: 600 });
  const tuesday = {
    ...query,
    startMs: ms('2026-12-08T00:00:00Z'),
    endMs: ms('2026-12-09T00:00:00Z'),
  };
  await workforce.attendance.record({
    ...command('tuesday-work'),
    id: 'work-tuesday',
    ...owner,
    startMs: ms('2026-12-08T09:00:00Z'),
    endMs: ms('2026-12-08T17:00:00Z'),
  });
  const approved = await workforce.reviews.approve({
    ...command('approve-tuesday'),
    id: 'tuesday-review',
    query: tuesday,
  });
  assert.equal(summary(approved.snapshot).regularMs, 8 * hour);
  assert.equal(summary(approved.snapshot).periodOvertimeMs, 0);
  await workforce.attendance.record({
    ...command('late-monday'),
    id: 'work-monday',
    ...owner,
    startMs: at('09:00'),
    endMs: at('17:00'),
  });
  const status = await workforce.reviews.status(approved.id);
  assert.equal(status.stale, true);
  assert.equal(summary(status.current).workedMs, 8 * hour);
  assert.equal(summary(status.current).regularMs, 2 * hour);
  assert.equal(summary(status.current).periodOvertimeMs, 6 * hour);
  assert.equal(summary(status.review.snapshot).periodOvertimeMs, 0);
});

test('confirmation requires a published exact revision and rescheduling leaves actual work intact', async () => {
  const { workforce, command } = await fixture();
  const draft = await assignment(workforce, command, {
    breaks: [{ startMs: at('12:00'), endMs: at('13:00'), paid: false }],
  });
  await assert.rejects(
    workforce.attendance.confirmAssignment({
      ...command('confirm-draft'),
      id: 'actual-a',
      assignmentId: draft.id,
      expectedAssignmentRevision: draft.revision,
    }),
    errorCode('INVALID_TRANSITION'),
  );
  assert.equal((await workforce.attendance.find()).items.length, 0);
  const publishCommand = { ...command('publish'), id: draft.id, expectedRevision: draft.revision };
  const published = await workforce.assignments.publish(publishCommand);
  assert.deepEqual(await workforce.assignments.publish(publishCommand), published);
  await assert.rejects(
    workforce.assignments.publish({ ...publishCommand, expectedRevision: 99 }),
    errorCode('IDEMPOTENCY_CONFLICT'),
  );
  await assert.rejects(
    workforce.attendance.confirmAssignment({
      ...command('confirm-old'),
      id: 'actual-a',
      assignmentId: published.id,
      expectedAssignmentRevision: draft.revision,
    }),
    errorCode('REVISION_CONFLICT'),
  );
  const actual = await workforce.attendance.confirmAssignment({
    ...command('confirm'),
    id: 'actual-a',
    assignmentId: published.id,
    expectedAssignmentRevision: published.revision,
  });
  const repeated = await workforce.attendance.confirmAssignment({
    ...command('confirm-again'),
    id: 'unused-confirmation-id',
    assignmentId: published.id,
    expectedAssignmentRevision: published.revision,
  });
  assert.equal(repeated.id, actual.id);
  assert.equal((await workforce.attendance.find()).items.length, 1);
  assert.equal(actual.assignmentRevision, published.revision);
  assert.equal(actual.evidence.kind, 'confirmation');

  const rescheduled = await workforce.assignments.reschedule({
    ...command('reschedule'),
    id: published.id,
    expectedRevision: published.revision,
    startMs: at('10:00'),
    endMs: at('18:00'),
    rosterDate: '2026-12-07',
    reason: 'Updated plan',
  });
  assert.equal(rescheduled.breaks[0].startMs, at('13:00'));
  assert.deepEqual(await workforce.attendance.get(actual.id), actual);
  assert.equal(actual.startMs, at('09:00'));
  assert.equal(actual.breaks[0].startMs, at('12:00'));
  await assert.rejects(
    workforce.attendance.confirmAssignment({
      ...command('reconfirm'),
      id: 'actual-new',
      assignmentId: rescheduled.id,
      expectedAssignmentRevision: rescheduled.revision,
    }),
    errorCode('INVALID_TRANSITION'),
  );
});

test('a stale second assignment rejects the entire swap; a valid swap preserves recorded owners', async () => {
  const { workforce, command } = await fixture();
  const first = await assignment(workforce, command, { state: 'published' });
  const second = await assignment(workforce, command, {
    id: 'assignment-b',
    personId: 'person-b',
    engagementId: 'engagement-b',
    state: 'published',
  });
  const actual = await workforce.attendance.confirmAssignment({
    ...command('confirm'),
    id: 'actual-a',
    assignmentId: first.id,
    expectedAssignmentRevision: first.revision,
  });
  await assert.rejects(
    workforce.assignments.swap({
      ...command('bad-swap'),
      first: { id: first.id, expectedRevision: first.revision },
      second: { id: second.id, expectedRevision: 0 },
      reason: 'Exchange duties',
    }),
    errorCode('REVISION_CONFLICT'),
  );
  assert.deepEqual(await workforce.assignments.get(first.id), first);
  assert.deepEqual(await workforce.assignments.get(second.id), second);
  assert.equal((await workforce.assignments.history(first.id)).length, 1);
  assert.equal((await workforce.assignments.history(second.id)).length, 1);
  const swapped = await workforce.assignments.swap({
    ...command('swap'),
    first: { id: first.id, expectedRevision: first.revision },
    second: { id: second.id, expectedRevision: second.revision },
    reason: 'Approved exchange',
  });
  assert.equal(swapped.first.personId, second.personId);
  assert.equal(swapped.second.personId, first.personId);
  assert.equal(swapped.first.revision, 2);
  assert.equal(swapped.second.revision, 2);
  assert.deepEqual(await workforce.attendance.get(actual.id), actual);
  assert.equal(actual.personId, first.personId);
});

test('event source identities deduplicate retries and an open record closes through explicit reconciliation', async () => {
  const { workforce, command } = await fixture();
  const arrival = {
    id: 'arrival-a',
    ...owner,
    atMs: at('09:00'),
    type: 'check-in',
    source: { system: 'sample-clock', id: 'arrival-source' },
  };
  const ingested = await workforce.events.recordMany({
    ...command('ingest'),
    values: [arrival, { ...arrival, id: 'duplicate-arrival' }],
  });
  assert.deepEqual(
    ingested.map((row) => row.id),
    ['arrival-a', 'arrival-a'],
  );
  assert.equal((await workforce.events.find()).items.length, 1);
  const repeated = await workforce.events.record({
    ...command('retry-source'),
    ...arrival,
    id: 'another-id',
  });
  assert.equal(repeated.id, arrival.id);
  await assert.rejects(
    workforce.events.record({
      ...command('conflicting-source'),
      ...arrival,
      id: 'changed-id',
      atMs: at('09:05'),
    }),
    errorCode('IDEMPOTENCY_CONFLICT'),
  );

  const incomplete = await workforce.attendance.reconcileEvents({
    ...command('open-reconciliation'),
    eventIds: [arrival.id],
  });
  assert.equal(incomplete.records.length, 1);
  const open = incomplete.records[0];
  assert.equal(open.endMs, null);
  const unreviewable = await workforce.time.calculate(query);
  assert.ok(unreviewable.issues.some((issue) => issue.severity === 'blocking'));
  await assert.rejects(
    workforce.reviews.approve({ ...command('approve-open'), id: 'review-open', query }),
    errorCode('REVIEW_BLOCKED'),
  );

  const departure = await workforce.events.record({
    ...command('departure'),
    id: 'departure-a',
    ...owner,
    atMs: at('17:00'),
    type: 'check-out',
    source: { system: 'sample-clock', id: 'departure-source' },
  });
  const complete = await workforce.attendance.reconcileEvents({
    ...command('closed-reconciliation'),
    eventIds: [arrival.id, departure.id],
  });
  assert.equal(complete.records[0].id, open.id);
  assert.equal(complete.records[0].revision, 2);
  assert.equal(complete.records[0].endMs, at('17:00'));
  assert.equal((await workforce.attendance.history(open.id))[0].value.endMs, null);
  assert.equal((await workforce.events.history(arrival.id)).length, 1);
  const unchanged = await workforce.attendance.reconcileEvents({
    ...command('reconcile-again'),
    eventIds: [arrival.id, departure.id],
  });
  assert.equal(unchanged.records[0].revision, 2);
  assert.equal(summary(await workforce.time.calculate(query)).workedMs, 8 * hour);
  await workforce.reviews.approve({ ...command('approve-closed'), id: 'review-closed', query });
});

test('approved date-based leave credits the published work interval after its breaks', async () => {
  const { workforce, command } = await fixture({});
  await assignment(workforce, command, {
    state: 'published',
    breaks: [{ startMs: at('12:00'), endMs: at('13:00'), paid: false }],
  });
  const leave = await workforce.exceptions.record({
    ...command('request-leave'),
    id: 'leave-a',
    ...owner,
    type: 'leave',
    code: 'annual-leave',
    paid: true,
    period: { kind: 'dates', startDate: '2026-12-07', endDate: '2026-12-08', timeZone: 'UTC' },
  });
  assert.equal(leave.state, 'requested');
  assert.equal(summary(await workforce.time.calculate(query)).paidLeaveMs, 0);
  const approved = await workforce.exceptions.approve({
    ...command('approve-leave'),
    id: leave.id,
    expectedRevision: leave.revision,
    reason: 'Leave approved',
  });
  assert.equal(approved.state, 'approved');
  const calculation = await workforce.time.calculate(query);
  assert.equal(summary(calculation).plannedWorkMs, 7 * hour);
  assert.equal(summary(calculation).workedMs, 0);
  assert.equal(summary(calculation).paidLeaveMs, 7 * hour);
  assert.equal(summary(calculation).creditedMs, 7 * hour);
  assert.equal(summary(calculation).unexplainedMs, 0);
  assert.equal(
    calculation.issues.some((issue) => issue.severity === 'blocking'),
    false,
  );
  assert.deepEqual(await workforce.time.summarize(query), calculation.summaries);
  const review = await workforce.reviews.approve({
    ...command('review-leave'),
    id: 'leave-review',
    query,
  });

  await workforce.attendance.record({
    ...command('work-during-leave'),
    id: 'work-during-leave',
    ...owner,
    startMs: at('09:00'),
    endMs: at('10:00'),
  });
  const conflict = await workforce.time.calculate(query);
  assert.equal(summary(conflict).workedMs, hour);
  assert.ok(conflict.issues.some((issue) => issue.severity === 'blocking'));
  assert.equal((await workforce.reviews.status(review.id)).stale, true);
  await assert.rejects(
    workforce.reviews.approve({ ...command('review-conflict'), id: 'conflict-review', query }),
    errorCode('REVIEW_BLOCKED'),
  );
  const cancelled = await workforce.exceptions.cancel({
    ...command('cancel-leave'),
    id: approved.id,
    expectedRevision: approved.revision,
    reason: 'Withdraw leave after work was confirmed',
  });
  assert.equal(cancelled.state, 'cancelled');
  const afterCancellation = await workforce.time.calculate(query);
  assert.equal(summary(afterCancellation).workedMs, hour);
  assert.equal(summary(afterCancellation).paidLeaveMs, 0);
  assert.deepEqual(
    (await workforce.exceptions.history(leave.id)).map((row) => row.value.state),
    ['requested', 'approved', 'cancelled'],
  );
  assert.equal(summary((await workforce.reviews.get(review.id)).snapshot).paidLeaveMs, 7 * hour);
});
