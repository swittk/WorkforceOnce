import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createWorkforce,
  createMemoryStore,
  calculationInputKey,
  resolveLocalDateTime,
} from '../dist/index.js';

const HOUR = 3_600_000,
  DAY = 24 * HOUR;
const monday = Date.parse('2026-12-07T00:00:00Z');
const utc = (day, hour = 0) => monday + day * DAY + hour * HOUR;
const bangkok = (date, hour) =>
  resolveLocalDateTime({ date, minute: hour * 60, timeZone: 'Asia/Bangkok' });
const period = (day = 0, days = 1, people = ['a']) => ({
  personIds: people,
  startMs: utc(day),
  endMs: utc(day + days),
});
function setup(options = {}) {
  const store = createMemoryStore();
  return {
    store,
    w: createWorkforce({ store, scopeId: 'example', actorId: 'manager', ...options }),
  };
}
async function basicPolicy(w, people = ['a'], weeklyThresholdMinutes) {
  await w.calendars.create({
    commandId: 'calendar',
    id: 'calendar',
    week: Array(7).fill('workday'),
  });
  await w.policies.create({
    commandId: 'policy',
    id: 'policy',
    periodOvertime:
      weeklyThresholdMinutes === undefined
        ? undefined
        : { thresholdMinutes: weeklyThresholdMinutes },
    dailyOvertime: { thresholdMinutes: 480 },
  });
  for (const personId of people)
    await w.arrangements.create({
      commandId: 'arr-' + personId,
      id: 'arr-' + personId,
      personId,
      effectiveFrom: '2026-01-01',
      calendarId: 'calendar',
      policyId: 'policy',
    });
}
const segment = (
  startMinute,
  endMinute,
  startDayOffset = 0,
  endDayOffset = 0,
  kind = 'active',
) => ({ startMinute, endMinute, startDayOffset, endDayOffset, kind });

test('ordinary work needs no HR setup, bound actor and local defaults resolve canonical records', async () => {
  const { w } = setup({ defaultTimeZone: 'Asia/Bangkok', defaultAssignmentState: 'published' });
  const startMs = bangkok('2026-12-07', 1),
    endMs = bangkok('2026-12-07', 5);
  const plan = await w.assignments.create({
    commandId: 'plan',
    id: 'plan',
    personId: 'a',
    startMs,
    endMs,
  });
  assert.equal(plan.rosterDate, '2026-12-07');
  assert.equal(plan.engagementId, 'default');
  assert.equal(plan.timeZone, 'Asia/Bangkok');
  assert.equal(plan.state, 'published');
  const record = await w.attendance.record({
    commandId: 'actual',
    id: 'actual',
    assignmentId: plan.id,
    startMs,
    endMs,
  });
  assert.equal(record.personId, 'a');
  assert.equal(record.assignmentRevision, 1);
  assert.equal(record.rosterDate, plan.rosterDate);
  const query = {
    personIds: ['a'],
    startMs: bangkok('2026-12-07', 0),
    endMs: bangkok('2026-12-08', 0),
  };
  const calculation = await w.time.calculate(query);
  assert.equal(calculation.summaries[0].workedMs, 4 * HOUR);
  assert.equal(calculation.summaries[0].unclassifiedMs, 4 * HOUR);
  assert.equal(calculation.summaries[0].regularMs, 0);
  assert.equal(calculation.entries[0].dayKind, null);
  assert.equal(calculation.entries[0].localDate, '2026-12-07');
  assert.ok(calculation.issues.every((issue) => issue.severity === 'warning'));
  const review = await w.reviews.approve({ commandId: 'review', id: 'review', query });
  assert.equal(review.approvedBy, 'manager');
  assert.equal((await w.attendance.history(record.id))[0].audit.actorId, 'manager');
  assert.deepEqual(
    await w.attendance.record({
      commandId: 'actual',
      actorId: 'manager',
      id: 'actual',
      assignmentId: plan.id,
      startMs,
      endMs,
    }),
    record,
  );
  await assert.rejects(
    w.assignments.create({
      commandId: 'bad-actor',
      actorId: 'other',
      id: 'bad',
      personId: 'a',
      startMs,
      endMs,
    }),
    { code: 'INVALID_RECORD' },
  );
});

test('progressive arrangement without calendar or policy is valid; actual time stays unclassified', async () => {
  const { w } = setup({ defaultTimeZone: 'Asia/Bangkok' });
  const arrangement = await w.arrangements.create({
    commandId: 'arr',
    id: 'arr',
    personId: 'a',
    effectiveFrom: '2026-01-01',
  });
  assert.equal(arrangement.engagementId, 'default');
  assert.equal(arrangement.timeZone, 'Asia/Bangkok');
  assert.equal(arrangement.policyId, undefined);
  await w.attendance.record({
    commandId: 'record',
    id: 'record',
    personId: 'a',
    startMs: utc(0, 1),
    endMs: utc(0, 5),
  });
  const result = await w.time.calculate(period());
  assert.equal(result.summaries[0].unclassifiedMs, 4 * HOUR);
  assert.ok(result.issues.some((issue) => issue.code === 'unconfigured-policy'));
  await w.reviews.approve({ commandId: 'review', id: 'review', query: period() });
});

test('infer unique applicable engagement and timezone; ask only for a real ambiguity', async () => {
  const { w } = setup({ defaultTimeZone: 'UTC' });
  await w.arrangements.create({
    commandId: 'arr1',
    id: 'arr1',
    personId: 'a',
    engagementId: 'contract',
    timeZone: 'Asia/Bangkok',
    effectiveFrom: '2026-01-01',
  });
  const input = { personId: 'a', startMs: utc(0, 1), endMs: utc(0, 5) };
  const first = await w.assignments.create({ commandId: 'one', id: 'one', ...input });
  assert.equal(first.engagementId, 'contract');
  assert.equal(first.timeZone, 'Asia/Bangkok');
  await w.arrangements.create({
    commandId: 'arr2',
    id: 'arr2',
    personId: 'a',
    engagementId: 'other',
    timeZone: 'UTC',
    effectiveFrom: '2026-01-01',
  });
  await assert.rejects(
    w.assignments.create({ commandId: 'ambiguous', id: 'ambiguous', ...input }),
    { code: 'INVALID_RECORD' },
  );
  const explicit = await w.assignments.create({
    commandId: 'explicit',
    id: 'explicit',
    ...input,
    engagementId: 'other',
  });
  assert.equal(explicit.timeZone, 'UTC');
  const newOwner = await w.assignments.copy({
    commandId: 'copy',
    id: 'copy',
    sourceId: first.id,
    personId: 'b',
    startMs: utc(1, 1),
    endMs: utc(1, 5),
  });
  assert.equal(newOwner.engagementId, 'default');
  assert.equal(newOwner.personId, 'b');
});

test('ordinary reschedule and copy preserve deliberately authored overnight roster offset', async () => {
  const { w } = setup({ defaultTimeZone: 'Asia/Bangkok' });
  const a = await w.assignments.create({
    commandId: 'plan',
    id: 'plan',
    personId: 'a',
    rosterDate: '2026-12-07',
    startMs: bangkok('2026-12-08', 2),
    endMs: bangkok('2026-12-08', 6),
  });
  const moved = await w.assignments.reschedule({
    commandId: 'move',
    id: a.id,
    expectedRevision: 1,
    startMs: bangkok('2026-12-15', 2),
    endMs: bangkok('2026-12-15', 6),
    reason: 'Moved week',
  });
  assert.equal(moved.rosterDate, '2026-12-14');
  const copy = await w.assignments.copy({
    commandId: 'copy',
    id: 'copy',
    sourceId: moved.id,
    startMs: bangkok('2026-12-22', 2),
    endMs: bangkok('2026-12-22', 6),
  });
  assert.equal(copy.rosterDate, '2026-12-21');
});

test('reusable activity timing and classifications are inherited; segmented work counts as one duty', async () => {
  const { w } = setup({ defaultAssignmentState: 'published' });
  const activity = await w.activities.create({
    commandId: 'activity',
    id: 'clinic',
    code: 'clinic',
    name: 'Clinical work',
    classificationCodes: ['clinical'],
    defaultSegments: [segment(8 * 60, 10 * 60), segment(12 * 60, 14 * 60)],
  });
  assert.equal(activity.kind, 'active');
  const plan = await w.assignments.createFromActivity({
    commandId: 'template',
    personId: 'a',
    activityId: activity.id,
    date: '2026-12-07',
  });
  assert.equal(plan.length, 2);
  assert.equal(plan[0].dutyId, plan[1].dutyId);
  assert.deepEqual(plan[0].classificationCodes, ['clinical']);
  const values = [];
  for (const assignment of plan)
    values.push({ assignmentId: assignment.id, expectedAssignmentRevision: assignment.revision });
  const actual = await w.attendance.confirmAssignments({ commandId: 'confirm', values });
  assert.equal(actual[0].dutyId, actual[1].dutyId);
  const result = await w.time.calculate(period());
  const summary = result.summaries[0];
  assert.equal(summary.assignmentCount, 2);
  assert.equal(summary.plannedDutyCount, 1);
  assert.equal(summary.workedDutyCount, 1);
  assert.equal(summary.plannedDutiesByActivity.clinic, 1);
  assert.equal(summary.workedDutiesByActivity.clinic, 1);
  assert.equal(summary.workedMs, 4 * HOUR);
  assert.deepEqual(await w.time.summarize(period()), result.summaries);
  const direct = await w.assignments.create({
    commandId: 'direct',
    id: 'direct',
    personId: 'a',
    activityId: 'clinic',
    startMs: utc(1, 8),
    endMs: utc(1, 10),
  });
  assert.deepEqual(direct.classificationCodes, ['clinical']);
});

test('recurring template uses canonical defaults and stable logical duty IDs', async () => {
  const { w } = setup();
  await w.activities.create({
    commandId: 'activity',
    id: 'a1',
    code: 'A',
    name: 'Work',
    defaultSegments: [segment(480, 600), segment(720, 840)],
  });
  const pattern = await w.patterns.create({
    commandId: 'pattern',
    id: 'pattern',
    personId: 'a',
    activityId: 'a1',
    anchorDate: '2026-12-07',
    recurrence: { frequency: 'weekly', weekdays: [1] },
  });
  assert.equal(pattern.recurrence.interval, 1);
  assert.equal(pattern.engagementId, 'default');
  assert.equal(pattern.segments.length, 2);
  const { assignments, createdCount } = await w.patterns.materialize({
    commandId: 'materialize',
    id: pattern.id,
    expectedRevision: pattern.revision,
    window: period(0, 14),
    state: 'published',
  });
  assert.equal(createdCount, 4);
  assert.equal(assignments[0].dutyId, assignments[1].dutyId);
  assert.notEqual(assignments[0].dutyId, assignments[2].dutyId);
  const summary = (await w.time.summarize(period(0, 14)))[0];
  assert.equal(summary.plannedDutyCount, 2);
  assert.equal(summary.assignmentCount, 4);
});

test('actual duty attribution survives a physical day outside its roster date', async () => {
  const { w } = setup({ defaultAssignmentState: 'published' });
  const plan = await w.assignments.create({
    commandId: 'plan',
    id: 'plan',
    personId: 'a',
    rosterDate: '2026-12-07',
    startMs: utc(1, 2),
    endMs: utc(1, 6),
  });
  await w.attendance.confirmAssignment({
    commandId: 'confirm',
    assignmentId: plan.id,
    expectedAssignmentRevision: 1,
  });
  const roster = (await w.time.summarize(period(0)))[0],
    physical = (await w.time.summarize(period(1)))[0];
  assert.equal(roster.plannedDutyCount, 1);
  assert.equal(roster.workedDutyCount, 1);
  assert.equal(roster.workedMs, 0);
  assert.equal(physical.workedMs, 4 * HOUR);
  assert.equal(physical.workedDutyCount, 0);
});

test('bulk create, publish and confirm use bounded reads and reject stale batch without partial mutation', async () => {
  const base = createMemoryStore();
  let reads = 0;
  const store = {
    ...base,
    async read(...args) {
      reads++;
      return base.read(...args);
    },
  };
  const w = createWorkforce({ store, scopeId: 'batch', actorId: 'manager' });
  const values = [];
  for (let i = 0; i < 200; i++)
    values.push({
      id: 'plan-' + i,
      personId: 'person-' + i,
      startMs: utc(0, 8),
      endMs: utc(0, 12),
    });
  const plans = await w.assignments.createMany({ commandId: 'create', values });
  assert.ok(reads <= 4, 'creation reads ' + reads);
  const publication = [];
  for (const plan of plans) publication.push({ id: plan.id, expectedRevision: plan.revision });
  reads = 0;
  await assert.rejects(
    w.assignments.publishMany({
      commandId: 'bad-publish',
      values: [publication[0], { ...publication[1], expectedRevision: 99 }],
    }),
    { code: 'REVISION_CONFLICT' },
  );
  assert.equal((await w.assignments.get(plans[0].id)).state, 'draft');
  reads = 0;
  const published = await w.assignments.publishMany({ commandId: 'publish', values: publication });
  assert.ok(reads <= 2, 'publication reads ' + reads);
  const confirmations = [];
  for (const plan of published)
    confirmations.push({ assignmentId: plan.id, expectedAssignmentRevision: plan.revision });
  reads = 0;
  const records = await w.attendance.confirmAssignments({
    commandId: 'confirm',
    values: confirmations,
  });
  assert.equal(records.length, 200);
  assert.ok(reads <= 4, 'confirmation reads ' + reads);
  assert.deepEqual(
    await w.attendance.confirmAssignments({ commandId: 'confirm-again', values: confirmations }),
    records,
  );
});

test('partial correction retains the pin and actual fields without inventing a checkout', async () => {
  const { w } = setup({ defaultAssignmentState: 'published' });
  const plan = await w.assignments.create({
    commandId: 'plan',
    id: 'plan',
    personId: 'a',
    startMs: utc(0, 8),
    endMs: utc(0, 12),
    locationId: 'branch',
  });
  const open = await w.attendance.record({
    commandId: 'open',
    id: 'open',
    assignmentId: plan.id,
    startMs: utc(0, 8),
  });
  assert.equal(open.endMs, null);
  await w.assignments.reschedule({
    commandId: 'reschedule',
    id: plan.id,
    expectedRevision: 1,
    startMs: utc(0, 9),
    endMs: utc(0, 13),
    reason: 'Plan change',
  });
  const corrected = await w.attendance.correct({
    commandId: 'correct',
    id: open.id,
    expectedRevision: 1,
    value: { endMs: utc(0, 12) },
    reason: 'Observed checkout',
  });
  assert.equal(corrected.startMs, open.startMs);
  assert.equal(corrected.personId, open.personId);
  assert.equal(corrected.assignmentRevision, 1);
  assert.equal(corrected.locationId, 'branch');
  assert.equal((await w.attendance.history(open.id)).length, 2);
  await assert.rejects(
    w.attendance.correct({
      commandId: 'bad',
      id: open.id,
      expectedRevision: 1,
      value: { endMs: utc(0, 13) },
      reason: 'Stale',
    }),
    { code: 'REVISION_CONFLICT' },
  );
});

test('bulk approval processes ready engagements while preserving unresolved evidence and exact acknowledgement', async () => {
  const { w } = setup();
  await basicPolicy(w, ['a', 'b']);
  await w.attendance.recordMany({
    commandId: 'records',
    values: [
      { id: 'ready', personId: 'a', startMs: utc(0, 8), endMs: utc(0, 12) },
      { id: 'missing', personId: 'b', startMs: utc(0, 8) },
    ],
  });
  const batch = await w.reviews.approveMany({
    commandId: 'approve-batch',
    startMs: utc(0),
    endMs: utc(1),
    values: [
      { id: 'review-a', personId: 'a', engagementId: 'default' },
      { id: 'review-b', personId: 'b', engagementId: 'default' },
      { id: 'review-c', personId: 'c', engagementId: 'default' },
    ],
  });
  assert.equal(batch.approved.length, 1);
  assert.equal(batch.approved[0].id, 'review-a');
  assert.equal(batch.skipped.length, 2);
  const blocked = batch.skipped.find((row) => row.id === 'review-b');
  assert.equal(blocked.code, 'REVIEW_BLOCKED');
  assert.ok(blocked.issues.some((issue) => issue.code === 'incomplete-attendance'));
  assert.equal((await w.reviews.status('review-a')).stale, false);
  const q = { ...period(0, 1, ['b']), engagementIds: ['default'] };
  const current = await w.time.calculate(q);
  assert.equal(blocked.inputKey, calculationInputKey(current));
  const acknowledged = await w.reviews.approve({
    commandId: 'ack',
    id: 'review-b',
    query: q,
    acknowledgement: {
      inputKey: blocked.inputKey,
      reason: 'Process observed work only; missing checkout remains unresolved',
    },
  });
  assert.ok(acknowledged.acknowledgement);
  assert.equal(acknowledged.snapshot.summaries[0].workedMs, 0);
  assert.ok(acknowledged.snapshot.issues.some((i) => i.code === 'incomplete-attendance'));
  await w.attendance.correct({
    commandId: 'close',
    id: 'missing',
    expectedRevision: 1,
    value: { endMs: utc(0, 12) },
    reason: 'Observed checkout',
  });
  assert.equal((await w.reviews.status('review-b')).stale, true);
  await assert.rejects(
    w.reviews.approve({
      commandId: 'stale-ack',
      id: 'other-review',
      query: q,
      acknowledgement: { inputKey: blocked.inputKey, reason: 'Old evidence' },
    }),
    { code: 'REVISION_CONFLICT' },
  );
});

test('combined query raw location selectors do not reset weekly overtime history', async () => {
  const { w } = setup({ defaultAssignmentState: 'published' });
  await basicPolicy(w, ['a'], 480);
  const plans = await w.assignments.createMany({
    commandId: 'plans',
    values: [
      { id: 'monday', personId: 'a', locationId: 'one', startMs: utc(0, 8), endMs: utc(0, 16) },
      { id: 'tuesday', personId: 'a', locationId: 'two', startMs: utc(1, 8), endMs: utc(1, 12) },
    ],
  });
  const values = [];
  for (const plan of plans)
    values.push({ assignmentId: plan.id, expectedAssignmentRevision: plan.revision });
  await w.attendance.confirmAssignments({ commandId: 'confirm', values });
  const raw = {
    locationIds: ['two'],
    assignmentStates: ['published'],
    attendanceStates: ['current'],
  };
  const combined = await w.query({
    ...period(1),
    rawFilters: raw,
    include: ['assignments', 'attendance', 'summaries', 'entries', 'issues'],
  });
  const onlyRaw = await w.query({
    ...period(1),
    rawFilters: raw,
    include: ['assignments', 'attendance'],
  });
  assert.deepEqual(combined.assignments, onlyRaw.assignments);
  assert.deepEqual(combined.attendance, onlyRaw.attendance);
  assert.equal(combined.assignments.length, 1);
  assert.equal(combined.attendance.length, 1);
  assert.equal(combined.summaries[0].periodOvertimeMs, 4 * HOUR);
  assert.deepEqual(combined.summaries, await w.time.summarize(period(1)));
  assert.equal(combined.entries[0].timeClass, 'period-overtime');
  const indexed = await w.assignments.find({ locationIds: ['two'], states: ['published'] });
  assert.equal(indexed.items[0].id, 'tuesday');
  await w.assignments.cancel({
    commandId: 'cancel',
    id: 'tuesday',
    expectedRevision: 1,
    reason: 'Plan cancelled',
  });
  assert.deepEqual(
    (await w.assignments.find({ locationIds: ['two'], states: ['published'] })).items,
    [],
  );
  assert.equal(
    (await w.assignments.find({ locationIds: ['two'], states: ['cancelled'] })).items.length,
    1,
  );
});

test('event and leave recording infer owner; authorized manager can record an approved exception directly', async () => {
  const { w } = setup({ defaultTimeZone: 'Asia/Bangkok' });
  const value = {
    id: 'punch',
    personId: 'a',
    atMs: utc(0, 1),
    type: 'check-in',
    source: { system: 'clock', id: 'punch' },
  };
  const event = await w.events.record({ ...value, commandId: 'punch' });
  assert.equal(event.engagementId, 'default');
  assert.deepEqual(await w.events.record({ ...value, commandId: 'retry-punch' }), event);
  const leave = await w.exceptions.record({
    commandId: 'leave',
    id: 'leave',
    personId: 'a',
    type: 'leave',
    state: 'approved',
    period: { kind: 'dates', startDate: '2026-12-07', endDate: '2026-12-08' },
    paid: true,
  });
  assert.equal(leave.engagementId, 'default');
  assert.equal(leave.period.timeZone, 'Asia/Bangkok');
  assert.equal(leave.code, 'leave');
  assert.equal(leave.state, 'approved');
});
