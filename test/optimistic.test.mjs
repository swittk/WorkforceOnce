import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore, createWorkforce, executeCommand } from '../dist/index.js';
import { record, at, HOUR } from './fixtures.mjs';
const start = at('2026-12-07T08:00:00');
const scopeId = 'example';
const command = (commandId) => ({ commandId, actorId: 'manager' });
function facade(store) {
  return createWorkforce({ store, scopeId, actorId: 'manager', clock: () => start });
}
const values = [
  { id: 'first', personId: 'person-a', startMs: start, endMs: start + HOUR },
  { id: 'second', personId: 'person-b', startMs: start, endMs: start + HOUR },
];

test('resume after lost row response preserves the original plan and later corrections', async () => {
  const base = createMemoryStore();
  let fail = true;
  const store = {
    ...base,
    async write(scope, audit, change) {
      await base.write(scope, audit, change);
      if (fail && audit.commandId === 'batch' && change.value.id === 'first') {
        fail = false;
        throw new Error('response lost after row saved');
      }
    },
  };
  const w = facade(store),
    input = { commandId: 'batch', values };
  await assert.rejects(w.attendance.recordMany(input), {
    code: 'WRITE_INTERRUPTED',
    confirmedWrites: 0,
    totalWrites: 2,
  });
  assert.equal((await w.attendance.get('first')).revision, 1);
  assert.equal((await base.command(scopeId, 'batch')).state, 'pending');
  await w.attendance.correct({
    commandId: 'correct',
    id: 'first',
    expectedRevision: 1,
    value: { endMs: start + 2 * HOUR },
    reason: 'Correction',
  });
  const result = await w.attendance.recordMany(input);
  assert.equal(result[0].revision, 1);
  assert.equal((await w.attendance.get('first')).revision, 2);
  assert.equal((await w.attendance.history('first')).length, 2);
  assert.equal((await w.attendance.history('second')).length, 1);
  assert.equal((await base.command(scopeId, 'batch')).state, 'complete');
  await assert.rejects(w.attendance.recordMany({ ...input, values: [] }), {
    code: 'IDEMPOTENCY_CONFLICT',
  });
});

test('lost completion response can be retried without new revisions', async () => {
  const base = createMemoryStore();
  let fail = true;
  const store = {
    ...base,
    async complete(...args) {
      await base.complete(...args);
      if (fail) {
        fail = false;
        throw new Error('lost reply');
      }
    },
  };
  const w = facade(store),
    input = { commandId: 'record', ...values[0] };
  await assert.rejects(w.attendance.record(input), {
    code: 'WRITE_INTERRUPTED',
    confirmedWrites: 1,
    totalWrites: 1,
  });
  assert.equal((await w.attendance.record(input)).revision, 1);
  assert.equal((await w.attendance.history('first')).length, 1);
});

test('a partially completed command does not block an unrelated new command', async () => {
  const base = createMemoryStore();
  let fail = true;
  const store = {
    ...base,
    async write(scope, audit, change) {
      if (fail && audit.commandId === 'batch' && change.value.id === 'second') {
        fail = false;
        throw new Error('offline');
      }
      return base.write(scope, audit, change);
    },
  };
  const w = facade(store);
  await assert.rejects(w.attendance.recordMany({ commandId: 'batch', values }), {
    confirmedWrites: 1,
  });
  await w.attendance.record({ commandId: 'unrelated', ...values[0], id: 'unrelated' });
  await w.attendance.recordMany({ commandId: 'batch', values });
  assert.equal((await w.attendance.find()).items.length, 3);
});

test('concurrent overlapping arrangements are rejected only for the same engagement', async () => {
  const w = facade(createMemoryStore());
  const common = { personId: 'person-a', engagementId: 'default', effectiveFrom: '2026-12-01' };
  const results = await Promise.allSettled([
    w.arrangements.create({ commandId: 'a', id: 'a', ...common }),
    w.arrangements.create({ commandId: 'b', id: 'b', ...common }),
    w.arrangements.create({ commandId: 'c', id: 'c', ...common, personId: 'person-b' }),
  ]);
  assert.equal(results.filter((row) => row.status === 'fulfilled').length, 2);
  assert.equal((await w.arrangements.find()).items.length, 2);
});

test('two exact concurrent command retries share the prepared plan and one revision', async () => {
  const w = facade(createMemoryStore()),
    input = { commandId: 'same', ...values[0] };
  const [a, b] = await Promise.all([w.attendance.record(input), w.attendance.record(input)]);
  assert.deepEqual(a, b);
  assert.equal((await w.attendance.history(a.id)).length, 1);
});
