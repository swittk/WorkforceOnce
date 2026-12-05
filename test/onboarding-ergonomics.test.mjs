import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createWorkforce,
  createMemoryStore,
  calculationInputKey,
  WorkforceReviewError,
  WorkforceError,
  groupWorkIssues,
} from '../dist/index.js';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HOUR = 3600000,
  start = Date.parse('2026-12-07T08:00:00Z');
const query = { personIds: ['staff'], startMs: start - HOUR, endMs: start + 12 * HOUR };
function setup() {
  const store = createMemoryStore();
  return { store, w: createWorkforce({ store, scopeId: 'example', actorId: 'manager' }) };
}

test('constraint findings report work/rest evidence but never prevent publication or review', async () => {
  const { w } = setup();
  const plan = await w.assignments.create({
    commandId: 'plan',
    id: 'plan',
    personId: 'staff',
    startMs: start,
    endMs: start + 8 * HOUR,
  });
  const check = {
    ...query,
    rules: {
      maximumDailyWorkMinutes: 420,
      minimumBreak: { afterWorkMinutes: 360, breakMinutes: 30 },
    },
  };
  const planned = await w.constraints.check({ ...check, source: 'planned' });
  assert.equal(planned.complete, true);
  assert.equal(planned.findings.length, 2);
  const day = planned.findings.find((f) => f.code === 'maximum-daily-work');
  const pause = planned.findings.find((f) => f.code === 'minimum-break');
  assert.deepEqual(day.sourceIds, ['plan']);
  assert.equal(day.observedMs, 8 * HOUR);
  assert.equal(day.limitMs, 7 * HOUR);
  assert.deepEqual(pause.sourceIds, ['plan']);
  assert.equal(pause.requiredBreakMs, HOUR / 2);
  for (const finding of planned.findings) assert.equal('severity' in finding, false);
  const published = await w.assignments.publish({
    commandId: 'publish',
    id: plan.id,
    expectedRevision: plan.revision,
  });
  const actual = await w.attendance.confirmAssignment({
    commandId: 'actual',
    assignmentId: published.id,
    expectedAssignmentRevision: published.revision,
  });
  const observed = await w.constraints.check({ ...check, source: 'actual' });
  assert.equal(observed.findings.length, 2);
  assert.deepEqual(observed.findings[0].sourceIds, [actual.id]);
  const review = await w.reviews.approve({ commandId: 'review', id: 'review', query });
  assert.equal(review.state, 'approved');
  assert.equal(review.snapshot.summaries[0].workedMs, 8 * HOUR);
  assert.equal((await w.reviews.status(review.id)).stale, false);
});

test('minimum-break and streak findings retain supporting work outside the displayed violating slice', async () => {
  const { w } = setup();
  await w.assignments.createMany({
    commandId: 'plans',
    values: [
      { id: 'prior', personId: 'staff', startMs: start - 24 * HOUR, endMs: start - 23 * HOUR },
      { id: 'a', personId: 'staff', dutyId: 'split', startMs: start, endMs: start + 4 * HOUR },
      {
        id: 'b',
        personId: 'staff',
        dutyId: 'split',
        startMs: start + 4.25 * HOUR,
        endMs: start + 8.25 * HOUR,
      },
      { id: 'other', personId: 'staff', startMs: start + 9 * HOUR, endMs: start + 10 * HOUR },
    ],
  });
  const checked = await w.constraints.check({
    ...query,
    source: 'planned',
    rules: {
      maximumConsecutiveWorkDays: 1,
      minimumBreak: { afterWorkMinutes: 360, breakMinutes: 30 },
    },
  });
  const pause = checked.findings.find((f) => f.code === 'minimum-break');
  assert.equal(pause.observedMs, 8 * HOUR);
  assert.deepEqual(pause.sourceIds, ['a', 'b']);
  const streak = checked.findings.find((f) => f.code === 'maximum-consecutive-days');
  assert.equal(streak.observedDays, 2);
  assert.deepEqual(streak.sourceIds, ['a', 'b', 'other', 'prior']);
});

test('review rejection exposes current issues and the exact acknowledgement key without another read', async () => {
  const { w, store } = setup();
  await w.assignments.create({
    commandId: 'plan',
    id: 'plan',
    personId: 'staff',
    startMs: start,
    endMs: start + 8 * HOUR,
    state: 'published',
  });
  const displayed = await w.time.calculate(query);
  let rejection;
  await assert.rejects(
    w.reviews.approve({
      commandId: 'reject',
      id: 'review',
      query,
      expectedInputKey: calculationInputKey(displayed),
    }),
    (error) => {
      assert.ok(error instanceof WorkforceReviewError);
      assert.ok(error instanceof WorkforceError);
      assert.equal(error.code, 'REVIEW_BLOCKED');
      assert.deepEqual(error.issues, displayed.issues);
      assert.equal(error.inputKey, calculationInputKey(displayed));
      rejection = error;
      return true;
    },
  );
  assert.equal(await store.command('example', 'reject'), undefined);
  const acknowledged = await w.reviews.approve({
    commandId: 'accept',
    id: 'review',
    query,
    expectedInputKey: rejection.inputKey,
    acknowledgement: {
      inputKey: rejection.inputKey,
      reason: 'Supervisor accepts unresolved evidence',
    },
  });
  assert.equal(acknowledged.acknowledgement.inputKey, rejection.inputKey);
});

test('expectedInputKey rejects a changed calculation and exact completed-command retry remains idempotent', async () => {
  const { w } = setup();
  const first = await w.attendance.record({
    commandId: 'record',
    id: 'actual',
    personId: 'staff',
    startMs: start,
    endMs: start + 4 * HOUR,
  });
  const displayed = await w.time.calculate(query);
  await w.attendance.correct({
    commandId: 'change',
    id: first.id,
    expectedRevision: first.revision,
    value: { endMs: start + 5 * HOUR },
    reason: 'Observed checkout',
  });
  const current = await w.time.calculate(query);
  await assert.rejects(
    w.reviews.approve({
      commandId: 'stale',
      id: 'review',
      query,
      expectedInputKey: calculationInputKey(displayed),
    }),
    (error) => {
      assert.ok(error instanceof WorkforceReviewError);
      assert.equal(error.code, 'REVISION_CONFLICT');
      assert.equal(error.inputKey, calculationInputKey(current));
      assert.deepEqual(error.issues, current.issues);
      return true;
    },
  );
  const command = {
    commandId: 'approve',
    id: 'review',
    query,
    expectedInputKey: calculationInputKey(current),
  };
  const review = await w.reviews.approve(command);
  await w.attendance.correct({
    commandId: 'later',
    id: first.id,
    expectedRevision: 2,
    value: { endMs: start + 6 * HOUR },
    reason: 'Updated checkout',
  });
  assert.deepEqual(await w.reviews.approve(command), review);
  const status = await w.reviews.status(review.id);
  assert.equal(status.stale, true);
  assert.equal(status.currentInputKey, calculationInputKey(status.current));
});

test('bulk displayed keys use individual engagement calculations and expose stale evidence', async () => {
  const { w } = setup();
  for (const id of ['staff', 'other'])
    await w.attendance.record({
      commandId: 'rec-' + id,
      id: 'rec-' + id,
      personId: id,
      startMs: start,
      endMs: start + HOUR,
    });
  const a = { ...query, engagementIds: ['default'] };
  const b = { ...a, personIds: ['other'] };
  const aKey = calculationInputKey(await w.time.calculate(a)),
    bKey = calculationInputKey(await w.time.calculate(b));
  await w.attendance.correct({
    commandId: 'correct',
    id: 'rec-staff',
    expectedRevision: 1,
    value: { endMs: start + 2 * HOUR },
    reason: 'Correct',
  });
  const result = await w.reviews.approveMany({
    commandId: 'bulk',
    startMs: query.startMs,
    endMs: query.endMs,
    values: [
      { id: 'a', personId: 'staff', engagementId: 'default', expectedInputKey: aKey },
      { id: 'b', personId: 'other', engagementId: 'default', expectedInputKey: bKey },
    ],
  });
  assert.equal(result.approved.length, 1);
  assert.equal(result.approved[0].id, 'b');
  assert.equal(result.skipped[0].code, 'REVISION_CONFLICT');
  assert.equal(result.skipped[0].inputKey, calculationInputKey(await w.time.calculate(a)));
});

test('single and bulk empty review targets reject consistently; configured zero-hour target remains valid', async () => {
  const { w, store } = setup();
  const empty = await w.time.calculate(query);
  assert.equal(empty.summaries.length, 0);
  await assert.rejects(w.reviews.approve({ commandId: 'empty', id: 'empty', query }), (error) => {
    assert.ok(error instanceof WorkforceReviewError);
    assert.equal(error.code, 'NO_WORK_FACTS');
    assert.equal(error.inputKey, calculationInputKey(empty));
    return true;
  });
  assert.equal(await store.command('example', 'empty'), undefined);
  const batch = await w.reviews.approveMany({
    commandId: 'empty-batch',
    startMs: query.startMs,
    endMs: query.endMs,
    values: [{ id: 'empty', personId: 'staff', engagementId: 'default' }],
  });
  assert.equal(batch.approved.length, 0);
  assert.equal(batch.skipped[0].code, 'NO_WORK_FACTS');
  await w.arrangements.create({
    commandId: 'arrange',
    id: 'arrange',
    personId: 'staff',
    effectiveFrom: '2026-12-07',
  });
  const configured = await w.reviews.approve({ commandId: 'configured', id: 'configured', query });
  assert.equal(configured.snapshot.summaries[0].workedMs, 0);
  const next = await w.reviews.approveMany({
    commandId: 'configured-bulk',
    startMs: query.startMs,
    endMs: query.endMs,
    values: [{ id: 'next', personId: 'staff', engagementId: 'default' }],
  });
  assert.equal(next.approved.length, 1);
});

test('groupWorkIssues groups by person and code without losing interval or engagement evidence', () => {
  const make = (personId, engagementId, code, severity, startMs) => ({
    personId,
    engagementId,
    code,
    severity,
    message: code,
    sourceIds: [engagementId],
    interval: { startMs, endMs: startMs + HOUR },
  });
  const a = make('staff', 'a', 'missing-arrangement', 'warning', start);
  const b = make('staff', 'b', 'missing-arrangement', 'warning', start + HOUR);
  const c = make('staff', 'b', 'incomplete-attendance', 'blocking', start + 2 * HOUR);
  const d = make('other', 'a', 'missing-arrangement', 'warning', start);
  const global = {
    code: 'UNPAIRED_EVENT',
    severity: 'blocking',
    message: 'event',
    sourceIds: ['e'],
  };
  const groups = groupWorkIssues([a, c, b, d, global]);
  assert.equal(groups.length, 4);
  assert.deepEqual(groups[0].issues, [a, b]);
  assert.equal(groups[0].issues[0], a);
  assert.deepEqual(groups[1].issues, [c]);
  assert.deepEqual(groups[2].issues, [d]);
  assert.deepEqual(groups[3].issues, [global]);
  assert.deepEqual(groupWorkIssues([]), []);
});

test('literal and default query views are returned even on empty data; dynamic arrays stay conditional', async () => {
  const { w } = setup();
  const ordinary = await w.query(query);
  for (const field of [
    'assignments',
    'attendance',
    'exceptions',
    'summaries',
    'personSummaries',
    'issues',
    'inputs',
  ])
    assert.deepEqual(ordinary[field], []);
  assert.ok(ordinary.context);
  const selected = await w.query({ ...query, include: ['assignments', 'entries'] });
  assert.deepEqual(selected.assignments, []);
  assert.deepEqual(selected.entries, []);
  assert.deepEqual(selected.inputs, []);
  assert.ok(selected.context);
  assert.equal(selected.attendance, undefined);
  const raw = await w.query({ ...query, include: ['assignments'] });
  assert.deepEqual(raw, { assignments: [] });
});

test('published TypeScript declarations infer guaranteed query views and typed issue/constraint codes', () => {
  const tsc = fileURLToPath(new URL('../node_modules/typescript/bin/tsc', import.meta.url));
  const fixture = fileURLToPath(new URL('./onboarding-types.mts', import.meta.url));
  const result = spawnSync(
    process.execPath,
    [
      tsc,
      '--noEmit',
      '--strict',
      '--skipLibCheck',
      '--target',
      'ES2022',
      '--module',
      'NodeNext',
      '--moduleResolution',
      'NodeNext',
      '--lib',
      'ES2022',
      fixture,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
