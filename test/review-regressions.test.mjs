import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../dist/memory-store.js';
import { createRunner } from '../dist/session.js';
import { eventResource, reconcileWorkEvents } from '../dist/events.js';
import { attendanceResource } from '../dist/attendance.js';
import { assignmentResource } from '../dist/assignments.js';
import { configResource } from '../dist/resources.js';
import { reviewResource } from '../dist/reviews.js';
import { at, entity, facts, query, record, HOUR, DAY } from './fixtures.mjs';

const start = at('2026-12-07T08:00:00');
const command = (commandId) => ({ commandId, actorId: 'reviewer-a' });
function event(id, atMs, type) {
  return {
    id,
    personId: 'person-a',
    engagementId: 'engagement-a',
    atMs,
    type,
    source: { system: 'clock', id },
  };
}
function setup() {
  const store = createMemoryStore();
  const runner = createRunner({ store, scopeId: 'example', clock: () => start + 10 * HOUR });
  return {
    store,
    events: eventResource(runner),
    attendance: attendanceResource(runner),
    assignments: assignmentResource(runner),
  };
}

test('a check-out and the next check-in at one instant preserve two adjacent records', () => {
  const values = [
    event('in-first', start, 'check-in'),
    event('out-first', start + 4 * HOUR, 'check-out'),
    event('in-next', start + 4 * HOUR, 'check-in'),
    event('out-next', start + 9 * HOUR, 'check-out'),
  ];
  const result = reconcileWorkEvents(values.map((value) => ({ ...entity(value.id), ...value })));
  assert.deepEqual(result.issues, []);
  assert.deepEqual(
    result.records.map((record) => [record.startMs, record.endMs]),
    [
      [start, start + 4 * HOUR],
      [start + 4 * HOUR, start + 9 * HOUR],
    ],
  );
  assert.deepEqual(
    result.records.map((record) => record.evidence.eventIds),
    [
      ['in-first', 'out-first'],
      ['in-next', 'out-next'],
    ],
  );
});

test('reconciliation cannot silently reuse a closing event from another current record', async () => {
  const { events, attendance } = setup();
  await events.recordMany({
    ...command('ingest'),
    values: [
      event('original-in', start, 'check-in'),
      event('shared-out', start + 9 * HOUR, 'check-out'),
      event('different-in', start + HOUR, 'check-in'),
    ],
  });
  const first = await attendance.reconcileEvents({
    ...command('first-reconciliation'),
    eventIds: ['original-in', 'shared-out'],
  });
  await assert.rejects(
    attendance.reconcileEvents({
      ...command('reuse-out'),
      eventIds: ['different-in', 'shared-out'],
    }),
    { code: 'INVALID_TRANSITION' },
  );
  const after = await attendance.find();
  assert.deepEqual(after.items, first.records);
});

test('late events cannot leave two current records claiming the same earlier evidence', async () => {
  const { events, attendance } = setup();
  await events.recordMany({
    ...command('ingest-existing'),
    values: [
      event('existing-in', start + HOUR, 'check-in'),
      event('existing-out', start + 9 * HOUR, 'check-out'),
    ],
  });
  await attendance.reconcileEvents({
    ...command('initial-reconciliation'),
    eventIds: ['existing-in', 'existing-out'],
  });
  await events.record({
    ...command('ingest-late'),
    ...event('late-earlier-in', start, 'check-in'),
  });
  try {
    await attendance.reconcileEvents({
      ...command('complete-reconciliation'),
      eventIds: ['late-earlier-in', 'existing-in', 'existing-out'],
    });
  } catch (error) {
    assert.ok(
      ['INVALID_RECORD', 'INVALID_TRANSITION'].includes(error.code),
      'Only an explicit domain conflict can reject reconciliation',
    );
  }
  const current = (await attendance.find()).items.filter((record) => record.state === 'current');
  const owner = new Map();
  for (const record of current)
    for (const eventId of record.evidence.eventIds ?? []) {
      assert.equal(
        owner.has(eventId),
        false,
        'Each raw event must belong to at most one current derived record',
      );
      owner.set(eventId, record.id);
    }
  assert.ok(owner.has('existing-in'));
  assert.ok(owner.has('existing-out'));
});

test('a correction validates any newly attached assignment identity, owner and revision', async () => {
  const { assignments, attendance } = setup();
  const common = {
    startMs: start,
    endMs: start + HOUR,
    rosterDate: '2026-12-07',
    timeZone: 'UTC',
    state: 'published',
  };
  await assignments.create({
    ...command('plan-a'),
    id: 'plan-a',
    personId: 'person-a',
    engagementId: 'engagement-a',
    ...common,
  });
  await assignments.create({
    ...command('plan-b'),
    id: 'plan-b',
    personId: 'person-b',
    engagementId: 'engagement-b',
    ...common,
  });
  const original = await attendance.record({
    ...command('capture'),
    id: 'actual',
    personId: 'person-a',
    engagementId: 'engagement-a',
    startMs: start,
    endMs: start + HOUR,
  });
  for (const [name, link, code] of [
    ['missing', { assignmentId: 'missing', assignmentRevision: 1 }, 'NOT_FOUND'],
    ['owner', { assignmentId: 'plan-b', assignmentRevision: 1 }, 'INVALID_RECORD'],
    ['revision', { assignmentId: 'plan-a', assignmentRevision: 99 }, 'REVISION_CONFLICT'],
  ]) {
    await assert.rejects(
      attendance.correct({
        ...command('attach-' + name),
        id: original.id,
        expectedRevision: original.revision,
        reason: 'Attach a work assignment',
        value: {
          personId: original.personId,
          engagementId: original.engagementId,
          startMs: start,
          endMs: start + HOUR,
          ...link,
        },
      }),
      { code },
    );
    assert.deepEqual(await attendance.get(original.id), original);
    assert.equal((await attendance.history(original.id)).length, 1);
  }
});

async function reviewSetup(store = createMemoryStore()) {
  const runner = createRunner({ store, scopeId: 'example', clock: () => start + 12 * HOUR });
  const initial = facts(
    {},
    { dailyThresholdMinutes: 480, weeklyThresholdMinutes: 2400 },
    { expectation: { kind: 'none' } },
  );
  for (const table of ['calendars', 'policies', 'arrangements']) {
    for (const entity of initial[table]) {
      const { scopeId, revision, createdAtMs, updatedAtMs, ...value } = entity;
      await configResource(runner, table).create({ ...command('seed-' + table), ...value });
    }
  }
  return {
    store,
    attendance: attendanceResource(runner),
    reviews: reviewResource(runner),
    policies: configResource(runner, 'policies'),
  };
}
const reviewQuery = () => query(at('2026-12-07T00:00:00'), at('2026-12-08T00:00:00'));
async function capture(attendance) {
  return attendance.record({
    ...command('capture'),
    id: 'actual',
    personId: 'person-a',
    engagementId: 'engagement-a',
    startMs: start,
    endMs: start + 9 * HOUR,
  });
}

test('approved history stays reproducible after correction, reopening and a new approval', async () => {
  const { attendance, reviews } = await reviewSetup();
  const original = await capture(attendance);
  const approved = await reviews.approve({
    ...command('approve'),
    id: 'review',
    query: reviewQuery(),
  });
  const originalSnapshot = JSON.stringify(approved.snapshot);
  assert.equal((await reviews.status('review')).stale, false);
  await attendance.correct({
    ...command('correct'),
    id: original.id,
    expectedRevision: original.revision,
    reason: 'Corrected checkout',
    value: {
      personId: original.personId,
      engagementId: original.engagementId,
      startMs: start,
      endMs: start + 10 * HOUR,
    },
  });
  const status = await reviews.status('review');
  assert.equal(status.stale, true);
  assert.equal(status.current.summaries[0].workedMs, 10 * HOUR);
  assert.equal(JSON.stringify(status.review.snapshot), originalSnapshot);
  const reopened = await reviews.reopen({
    ...command('reopen'),
    id: 'review',
    expectedRevision: approved.revision,
    reason: 'Review corrected checkout',
  });
  const reapproved = await reviews.approve({
    ...command('reapprove'),
    id: 'review',
    expectedRevision: reopened.revision,
    query: reviewQuery(),
  });
  assert.equal(reapproved.snapshot.summaries[0].workedMs, 10 * HOUR);
  assert.equal((await reviews.status('review')).stale, false);
  const history = await reviews.history('review');
  assert.deepEqual(
    history.map((item) => item.value.state),
    ['approved', 'reopened', 'approved'],
  );
  assert.equal(JSON.stringify(history[0].value.snapshot), originalSnapshot);
});

test('inserting a previously absent relevant fact makes an approved result stale', async () => {
  const { attendance, reviews } = await reviewSetup();
  const approved = await reviews.approve({
    ...command('approve-empty'),
    id: 'review',
    query: reviewQuery(),
  });
  assert.equal((await reviews.status('review')).stale, false);
  await capture(attendance);
  const status = await reviews.status('review');
  assert.equal(status.stale, true);
  assert.equal(status.current.summaries[0].workedMs, 9 * HOUR);
  assert.deepEqual(status.review.snapshot, approved.snapshot);
});

test('policy revisions make an approval stale even when the attendance revision is unchanged', async () => {
  const { attendance, reviews, policies } = await reviewSetup();
  const actual = await capture(attendance);
  await reviews.approve({ ...command('approve'), id: 'review', query: reviewQuery() });
  const policy = await policies.get('policy');
  const { id, scopeId, revision, createdAtMs, updatedAtMs, ...value } = policy;
  await policies.revise({
    ...command('revise-policy'),
    id,
    expectedRevision: revision,
    reason: 'Changed accounting threshold',
    value: { ...value, dailyThresholdMinutes: 600 },
  });
  const status = await reviews.status('review');
  assert.equal(status.stale, true);
  assert.equal(status.current.summaries[0].dailyOvertimeMs, 0);
  assert.equal((await attendance.get(actual.id)).revision, actual.revision);
});

test('blocking attendance evidence prevents approval without publishing a partial review', async () => {
  const { attendance, reviews, store } = await reviewSetup();
  await attendance.record({
    ...command('open-record'),
    id: 'open',
    personId: 'person-a',
    engagementId: 'engagement-a',
    startMs: start,
    endMs: null,
  });
  await assert.rejects(
    reviews.approve({ ...command('blocked-approval'), id: 'review', query: reviewQuery() }),
    { code: 'REVIEW_BLOCKED' },
  );
  assert.deepEqual((await reviews.find()).items, []);
  assert.deepEqual(await reviews.history('review'), []);
  assert.equal(await store.command('example', 'blocked-approval'), undefined);
});

test('approval cannot publish after a relevant fact arrives between calculation and commit', async () => {
  const base = createMemoryStore();
  let armed = false;
  const store = {
    read: (...args) => base.read(...args),
    command: (...args) => base.command(...args),
    history: (...args) => base.history(...args),
    async commit(input) {
      if (armed && input.changes.some((change) => change.table === 'reviews')) {
        armed = false;
        const snapshot = await base.read('example', {});
        const arrival = record('late-arrival', start + DAY, start + DAY + HOUR);
        await base.commit({
          scopeId: 'example',
          expectedSnapshot: snapshot.snapshotToken,
          audit: {
            commandId: 'concurrent-arrival',
            actorId: 'reviewer-b',
            atMs: start + DAY + HOUR,
          },
          payloadKey: 'late-arrival',
          changes: [{ table: 'records', expectedRevision: null, value: arrival }],
          result: arrival,
        });
      }
      return base.commit(input);
    },
  };
  const { attendance, reviews } = await reviewSetup(store);
  await capture(attendance);
  armed = true;
  await assert.rejects(
    reviews.approve({ ...command('racing-approval'), id: 'review', query: reviewQuery() }),
    { code: 'SNAPSHOT_CONFLICT' },
  );
  assert.deepEqual((await reviews.find()).items, []);
  assert.deepEqual(await reviews.history('review'), []);
  assert.equal(await store.command('example', 'racing-approval'), undefined);
  assert.equal((await attendance.get('late-arrival')).endMs, start + DAY + HOUR);
});

async function storeRecords(store, commandId, changes, scopeId = 'example') {
  const snapshot = await store.read(scopeId, {});
  return store.commit({
    scopeId,
    expectedSnapshot: snapshot.snapshotToken,
    audit: { commandId, actorId: 'reviewer-a', atMs: start },
    payloadKey: JSON.stringify(changes),
    changes: changes.map((change) => ({ table: 'records', ...change })),
    result: { commandId },
  });
}
const derived = (id, eventIds, extra = {}) =>
  record(id, start, start + HOUR, {
    evidence: { kind: 'events', eventIds },
    ...extra,
  });

test('record event selectors match any requested event and combine with other selectors', async () => {
  const store = createMemoryStore();
  await storeRecords(store, 'seed', [
    { expectedRevision: null, value: derived('first', ['event-a', 'event-b']) },
    {
      expectedRevision: null,
      value: derived('second', ['event-c'], { personId: 'person-b', engagementId: 'engagement-b' }),
    },
    { expectedRevision: null, value: record('manual', start, start + HOUR) },
  ]);
  const read = await store.read('example', {
    any: { table: 'records', eventIds: ['event-b', 'event-c'] },
    person: { table: 'records', eventIds: ['event-b', 'event-c'], personIds: ['person-a'] },
    empty: { table: 'records', eventIds: [] },
    missing: { table: 'records', eventIds: ['missing'] },
  });
  assert.deepEqual(
    read.pages.any.items.map((row) => row.id),
    ['first', 'second'],
  );
  assert.deepEqual(
    read.pages.person.items.map((row) => row.id),
    ['first'],
  );
  assert.deepEqual(read.pages.empty.items, []);
  assert.deepEqual(read.pages.missing.items, []);
});

test('record event ownership follows revisions and remains reserved after a void', async () => {
  const store = createMemoryStore();
  const initial = derived('actual', ['event-a']);
  await storeRecords(store, 'seed', [{ expectedRevision: null, value: initial }]);
  const revised = derived('actual', ['event-a', 'event-b'], { revision: 2 });
  await storeRecords(store, 'extend-evidence', [{ expectedRevision: 1, value: revised }]);
  await storeRecords(store, 'void', [
    { expectedRevision: 2, value: { ...revised, revision: 3, state: 'voided' } },
  ]);
  const read = await store.read('example', {
    selected: { table: 'records', eventIds: ['event-b'] },
  });
  assert.deepEqual(
    read.pages.selected.items.map((row) => [row.id, row.state]),
    [['actual', 'voided']],
  );
  await assert.rejects(
    storeRecords(store, 'reuse-after-void', [
      { expectedRevision: null, value: derived('replacement', ['event-b']) },
    ]),
    { code: 'IDEMPOTENCY_CONFLICT' },
  );
  assert.equal(await store.command('example', 'reuse-after-void'), undefined);
  assert.deepEqual(await store.history('example', 'records', 'replacement'), []);
  await storeRecords(
    store,
    'separate-scope',
    [{ expectedRevision: null, value: derived('actual', ['event-a'], { scopeId: 'other-scope' }) }],
    'other-scope',
  );
});

test('event ownership conflicts reject a complete batch before either record is published', async () => {
  const store = createMemoryStore();
  const snapshot = (await store.read('example', {})).snapshotToken;
  await assert.rejects(
    storeRecords(store, 'duplicate-event-batch', [
      { expectedRevision: null, value: derived('first', ['shared']) },
      { expectedRevision: null, value: derived('second', ['shared']) },
    ]),
    { code: 'IDEMPOTENCY_CONFLICT' },
  );
  const after = await store.read('example', { records: { table: 'records' } });
  assert.equal(after.snapshotToken, snapshot);
  assert.deepEqual(after.pages.records.items, []);
  assert.equal(await store.command('example', 'duplicate-event-batch'), undefined);
  assert.deepEqual(await store.history('example', 'records', 'first'), []);
});

test('later checkout completes the same event-derived record without replacing its identity', async () => {
  const { events, attendance } = setup();
  await events.record({ ...command('in'), ...event('in', start, 'check-in') });
  const initial = await attendance.reconcileEvents({ ...command('open'), eventIds: ['in'] });
  assert.equal(initial.records[0].endMs, null);
  await events.record({ ...command('out'), ...event('out', start + HOUR, 'check-out') });
  const closed = await attendance.reconcileEvents({ ...command('close'), eventIds: ['in', 'out'] });
  assert.equal(closed.records[0].id, initial.records[0].id);
  assert.equal(closed.records[0].revision, 2);
  assert.equal(closed.records[0].endMs, start + HOUR);
  assert.deepEqual(closed.records[0].evidence.eventIds, ['in', 'out']);
  const history = await attendance.history(initial.records[0].id);
  assert.equal(history.length, 2);
  assert.equal(history[0].value.endMs, null);
});

test('correction preserves an unchanged historical assignment link after rescheduling and swapping', async () => {
  const { assignments, attendance } = setup();
  const common = {
    startMs: start,
    endMs: start + HOUR,
    rosterDate: '2026-12-07',
    timeZone: 'UTC',
    state: 'published',
  };
  const plan = await assignments.create({
    ...command('plan-a'),
    id: 'plan-a',
    personId: 'person-a',
    engagementId: 'engagement-a',
    ...common,
  });
  const other = await assignments.create({
    ...command('plan-b'),
    id: 'plan-b',
    personId: 'person-b',
    engagementId: 'engagement-b',
    ...common,
  });
  const actual = await attendance.confirm({
    ...command('confirm'),
    id: 'actual',
    assignmentId: plan.id,
    expectedAssignmentRevision: plan.revision,
  });
  const rescheduled = await assignments.reschedule({
    ...command('reschedule'),
    id: plan.id,
    expectedRevision: plan.revision,
    startMs: start + 2 * HOUR,
    endMs: start + 3 * HOUR,
    rosterDate: '2026-12-07',
    reason: 'Changed planned timing',
  });
  await assignments.swap({
    ...command('swap'),
    first: { id: plan.id, expectedRevision: rescheduled.revision },
    second: { id: other.id, expectedRevision: other.revision },
    reason: 'Exchanged planned owners',
  });
  const corrected = await attendance.correct({
    ...command('correct-actual'),
    id: actual.id,
    expectedRevision: actual.revision,
    reason: 'Corrected actual checkout',
    value: {
      personId: actual.personId,
      engagementId: actual.engagementId,
      startMs: actual.startMs,
      endMs: start + 2 * HOUR,
      assignmentId: plan.id,
      assignmentRevision: plan.revision,
    },
  });
  assert.equal((await assignments.get(plan.id)).personId, 'person-b');
  assert.equal(corrected.personId, 'person-a');
  assert.equal(corrected.assignmentRevision, 1);
  assert.equal(corrected.evidence.source.id, plan.id);
  const history = await attendance.history(actual.id);
  assert.equal(history[0].value.evidence.kind, 'confirmation');
  assert.equal(history[0].value.endMs, start + HOUR);
});
