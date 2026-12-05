import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore, createWorkforce, executeCommand } from '../dist/index.js';
import { assignment, record, at, HOUR } from './fixtures.mjs';

const scopeId = 'example';
const start = at('2026-12-07T08:00:00');
const command = (commandId) => ({ commandId, actorId: 'manager' });
const change = (table, value, expectedRevision = null) => ({ table, value, expectedRevision });
function plan(commandId, changes, result = { commandId }, scope = scopeId) {
  return {
    scopeId: scope,
    audit: { ...command(commandId), atMs: start },
    payloadKey: JSON.stringify([changes, result]),
    changes,
    result,
  };
}
function facade(store) {
  return createWorkforce({
    store,
    scopeId,
    actorId: 'manager',
    clock: () => start,
    defaultAssignmentState: 'published',
  });
}
async function rows(store, table, query = {}) {
  return (await store.read(scopeId, { selected: { table, ...query } })).pages.selected.items;
}
async function workflow(store) {
  const w = facade(store);
  const plans = await w.assignments.createMany({
    commandId: 'roster',
    values: [
      { id: 'a', personId: 'person-a', startMs: start, endMs: start + 4 * HOUR },
      { id: 'b', personId: 'person-b', startMs: start, endMs: start + 2 * HOUR },
    ],
  });
  const confirmed = await w.attendance.confirmAssignments({
    commandId: 'confirm',
    values: [
      { assignmentId: 'a', expectedAssignmentRevision: plans[0].revision },
      { assignmentId: 'b', expectedAssignmentRevision: plans[1].revision },
    ],
  });
  const query = { personIds: ['person-a', 'person-b'], startMs: start, endMs: start + 8 * HOUR };
  const review = await w.reviews.approve({ commandId: 'review', id: 'review', query });
  const corrected = await w.attendance.correct({
    commandId: 'correct',
    id: confirmed[0].id,
    expectedRevision: 1,
    value: { endMs: start + 5 * HOUR },
    reason: 'Later checkout',
  });
  return {
    plans,
    confirmed,
    review,
    corrected,
    status: await w.reviews.status(review.id),
    history: await w.attendance.history(confirmed[0].id),
  };
}

test('atomic mode is opt-in and shares the complete domain workflow without optimistic methods', async () => {
  const optimistic = createMemoryStore();
  const atomic = createMemoryStore({ guarantee: 'atomic' });
  assert.equal(optimistic.guarantee, 'optimistic');
  assert.equal(atomic.guarantee, 'atomic');
  assert.equal(atomic.prepare, undefined);
  assert.equal(atomic.write, undefined);
  assert.equal(atomic.complete, undefined);
  assert.deepEqual(await workflow(atomic), await workflow(optimistic));
});

test('atomic failure rolls back inserted rows, revisions, source and event indexes and receipt', async () => {
  const store = createMemoryStore({ guarantee: 'atomic' });
  const old = record('actual', start, start + HOUR, {
    evidence: { kind: 'events', eventIds: ['old-event'] },
  });
  const originalPlan = assignment('plan', start, start + HOUR, {
    source: { system: 'importer', id: 'old' },
  });
  await executeCommand(
    store,
    plan('seed', [change('records', old), change('assignments', originalPlan)]),
  );
  const updated = {
    ...old,
    revision: 2,
    endMs: start + 2 * HOUR,
    evidence: { kind: 'events', eventIds: ['old-event', 'new-event'] },
  };
  const moved = { ...originalPlan, revision: 2, source: { system: 'importer', id: 'new' } };
  const fresh = record('fresh', start, start + HOUR);
  const conflict = record('conflict', start, start + HOUR, {
    evidence: { kind: 'events', eventIds: ['old-event'] },
  });
  await assert.rejects(
    executeCommand(
      store,
      plan('failed', [
        change('records', updated, 1),
        change('assignments', moved, 1),
        change('records', fresh),
        change('records', conflict),
      ]),
    ),
    { code: 'IDEMPOTENCY_CONFLICT' },
  );
  assert.deepEqual(await rows(store, 'records'), [old]);
  assert.deepEqual(await rows(store, 'assignments'), [originalPlan]);
  assert.deepEqual(await rows(store, 'records', { eventIds: ['old-event'] }), [old]);
  assert.deepEqual(await rows(store, 'records', { eventIds: ['new-event'] }), []);
  assert.deepEqual(await rows(store, 'assignments', { source: originalPlan.source }), [
    originalPlan,
  ]);
  assert.deepEqual(await rows(store, 'assignments', { source: moved.source }), []);
  assert.equal((await store.history(scopeId, 'records', 'actual')).length, 1);
  assert.equal((await store.history(scopeId, 'assignments', 'plan')).length, 1);
  assert.deepEqual(await store.history(scopeId, 'records', 'fresh'), []);
  assert.equal(await store.command(scopeId, 'failed'), undefined);
  await executeCommand(
    store,
    plan('later', [
      change('records', updated, 1),
      change('assignments', moved, 1),
      change('records', fresh),
    ]),
  );
  assert.equal((await store.history(scopeId, 'records', 'actual')).length, 2);
  assert.deepEqual(await rows(store, 'records', { eventIds: ['new-event'] }), [updated]);
});

test('atomic plan rejects stale revision without publishing its otherwise valid prefix', async () => {
  const store = createMemoryStore({ guarantee: 'atomic' });
  const original = record('a', start, start + HOUR);
  await executeCommand(store, plan('seed', [change('records', original)]));
  const current = { ...original, revision: 2, endMs: start + 2 * HOUR };
  await executeCommand(store, plan('correct', [change('records', current, 1)]));
  const batch = plan('failed', [
    change('records', record('new', start, start + HOUR)),
    change('records', { ...original, revision: 2, endMs: start + 3 * HOUR }, 1),
  ]);
  await assert.rejects(executeCommand(store, batch), { code: 'REVISION_CONFLICT' });
  assert.deepEqual(await rows(store, 'records'), [current]);
  assert.equal(await store.command(scopeId, 'failed'), undefined);
  assert.deepEqual(await store.history(scopeId, 'records', 'new'), []);
});

test('lost atomic response recovers exact committed result, even after a later correction', async () => {
  const base = createMemoryStore({ guarantee: 'atomic' });
  let armed = true,
    executions = 0;
  const store = {
    ...base,
    async executeAtomic(plan) {
      executions++;
      const receipt = await base.executeAtomic(plan);
      if (armed) {
        armed = false;
        throw new Error('Response lost after commit');
      }
      return receipt;
    },
  };
  const w = facade(store),
    input = {
      commandId: 'record',
      id: 'actual',
      personId: 'person-a',
      startMs: start,
      endMs: start + HOUR,
    };
  await assert.rejects(w.attendance.record(input), /Response lost/);
  const committed = (await base.command(scopeId, input.commandId)).result;
  await w.attendance.correct({
    commandId: 'correct',
    id: input.id,
    expectedRevision: 1,
    value: { endMs: start + 2 * HOUR },
    reason: 'Correction',
  });
  assert.deepEqual(await w.attendance.record(input), committed);
  assert.equal(executions, 2);
  assert.equal((await w.attendance.get(input.id)).revision, 2);
  assert.equal((await w.attendance.history(input.id)).length, 2);
  await assert.rejects(w.attendance.record({ ...input, endMs: start + 3 * HOUR }), {
    code: 'IDEMPOTENCY_CONFLICT',
  });
});

test('atomic concurrent identical commands publish once while unrelated records remain independent', async () => {
  const w = facade(createMemoryStore({ guarantee: 'atomic' }));
  const input = {
    commandId: 'same',
    id: 'actual',
    personId: 'person-a',
    startMs: start,
    endMs: start + HOUR,
  };
  const [a, b, c] = await Promise.all([
    w.attendance.record(input),
    w.attendance.record(input),
    w.attendance.record({ ...input, commandId: 'other', id: 'other' }),
  ]);
  assert.deepEqual(a, b);
  assert.equal(c.id, 'other');
  assert.equal((await w.attendance.history(a.id)).length, 1);
  assert.equal((await w.attendance.find()).items.length, 2);
});

test('atomic rollback restores engagement-local arrangement indexes', async () => {
  const store = createMemoryStore({ guarantee: 'atomic' });
  const w = facade(store);
  const common = { personId: 'person-a', engagementId: 'default', effectiveFrom: '2026-12-01' };
  const initial = await w.arrangements.create({ commandId: 'initial', id: 'a', ...common });
  const shortened = { ...initial, revision: 2, effectiveTo: '2026-12-10' };
  const next = { ...initial, id: 'b', effectiveFrom: '2026-12-10' };
  const overlapping = { ...next, id: 'c' };
  await assert.rejects(
    executeCommand(
      store,
      plan('overlap', [
        change('arrangements', shortened, 1),
        change('arrangements', next),
        change('arrangements', overlapping),
      ]),
    ),
    { code: 'INVALID_RECORD' },
  );
  assert.deepEqual((await w.arrangements.find()).items, [initial]);
  assert.equal((await w.arrangements.history(initial.id)).length, 1);
  await executeCommand(
    store,
    plan('split', [change('arrangements', shortened, 1), change('arrangements', next)]),
  );
  assert.equal((await w.arrangements.find()).items.length, 2);
});
