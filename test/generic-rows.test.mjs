import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createWorkforceFromRows,
  createWorkforceStoreFromRows,
  workforceRowColumns,
  workforceRowIndexes,
  workforceJournalRowColumns,
  workforceJournalRowIndexes,
  workforceRowRole,
  workforceRowKey,
  workforceHistoryKey,
  WorkforceError,
} from '../dist/index.js';
import { runWorkforceStoreConformance } from '../dist/conformance.js';

// A small row-provider fixture, not a second workforce implementation.
// Only native-like AND predicates, row identity/version and key locks.
function rowProvider() {
  const buckets = new Map(),
    locks = new Map();
  const key = (scope, kind) => JSON.stringify([scope, kind]);
  const bucket = (scope, kind) => {
    const id = key(scope, kind);
    if (!buckets.has(id)) buckets.set(id, new Map());
    return buckets.get(id);
  };
  const matches = (row, where = {}) => {
    for (const [name, predicate] of Object.entries(where)) {
      const value = row[name];
      if (value === undefined) return false;
      if (typeof predicate !== 'object') {
        if (value !== predicate) return false;
        continue;
      }
      if (predicate.in !== undefined) {
        const found = Array.isArray(value)
          ? value.some((v) => predicate.in.includes(v))
          : predicate.in.includes(value);
        if (!found) return false;
      }
      if (predicate.gt !== undefined && !(value > predicate.gt)) return false;
      if (predicate.gte !== undefined && !(value >= predicate.gte)) return false;
      if (predicate.lt !== undefined && !(value < predicate.lt)) return false;
    }
    return true;
  };
  const list = async ({ scopeId, kind, where, limit }) => {
    assert.ok(limit >= 1 && limit <= 1000);
    const result = [];
    for (const row of bucket(scopeId, kind).values()) if (matches(row, where)) result.push(row);
    result.sort((a, b) => (a.rowKey < b.rowKey ? -1 : a.rowKey > b.rowKey ? 1 : 0));
    return result.slice(0, limit);
  };
  const unit = {
    list,
    async insert(row) {
      const current = bucket(row.scopeId, row.kind);
      if (current.has(row.rowKey))
        throw new WorkforceError('REVISION_CONFLICT', 'Duplicate row identity.');
      current.set(row.rowKey, row);
    },
    async replace(previous, next) {
      assert.equal(next.scopeId, previous.scopeId);
      assert.equal(next.kind, previous.kind);
      assert.equal(next.rowKey, previous.rowKey);
      assert.equal(next.version, previous.version + 1);
      const current = bucket(previous.scopeId, previous.kind);
      if (current.get(previous.rowKey)?.version !== previous.version)
        throw new WorkforceError('REVISION_CONFLICT', 'Row version changed.');
      current.set(next.rowKey, next);
    },
  };
  return {
    unit,
    buckets,
    list,
    async runLocked(keys, work) {
      const releases = [];
      for (const key of [...new Set(keys)].sort()) {
        const prior = locks.get(key);
        let release;
        const promise = new Promise((resolve) => {
          release = resolve;
        });
        locks.set(key, promise);
        if (prior) await prior;
        releases.push(() => {
          if (locks.get(key) === promise) locks.delete(key);
          release();
        });
      }
      try {
        return await work(unit);
      } finally {
        for (let i = releases.length - 1; i >= 0; i--) releases[i]();
      }
    },
  };
}

test('standard generic indexed row store passes the full optimistic conformance contract', async () => {
  const result = await runWorkforceStoreConformance({
    createStore: () => createWorkforceStoreFromRows(rowProvider()),
  });
  assert.equal(result.guarantee, 'optimistic');
  assert.equal(result.passed.length, 8);
});

const start = Date.parse('2026-12-07T08:00:00Z'),
  HOUR = 3600000;
const query = { personIds: ['staff'], startMs: start - HOUR, endMs: start + 12 * HOUR };
const context = { scopeId: 'clinic', actorId: 'manager', defaultTimeZone: 'UTC' };
const planInput = (id, commandId = id) => ({
  id,
  commandId,
  personId: 'staff',
  startMs: start,
  endMs: start + 8 * HOUR,
});

test('one physical identity space separates current records, receipts and immutable history', async () => {
  const rows = rowProvider(),
    w = createWorkforceFromRows({ ...context, rows });
  const activity = await w.activities.create({
    commandId: 'same',
    id: 'same',
    code: 'same',
    name: 'Shift',
  });
  const plan = await w.assignments.create({
    ...planInput('same', 'plan'),
    activityId: activity.id,
  });
  const published = await w.assignments.publish({
    commandId: 'publish',
    id: plan.id,
    expectedRevision: plan.revision,
  });
  const all = [];
  for (const bucket of rows.buckets.values()) for (const row of bucket.values()) all.push(row);
  for (const kind of ['activities', 'assignments', 'history:assignments', 'command'])
    assert.ok(all.some((r) => r.kind === kind));
  const current = all.find((r) => r.kind === 'assignments');
  assert.equal(current.version, published.revision);
  assert.equal(current.rowKey, workforceRowKey('same'));
  assert.deepEqual(JSON.parse(current.valueJson).value, published);
  assert.equal(current.personId, 'staff');
  assert.equal(current.rangeEndMs, start + 8 * HOUR);
  const history = all.find((r) => r.kind === 'history:assignments');
  assert.equal(history.rowKey, workforceHistoryKey('same', 1));
  assert.equal(JSON.parse(history.valueJson).value.state, 'draft');
  assert.equal(history.personId, undefined);
  for (const row of all)
    for (const field of Object.keys(row)) assert.ok(field in workforceRowColumns, field);
  for (const index of workforceRowIndexes)
    for (const field of Object.keys(index.key)) assert.ok(field in workforceRowColumns, field);
  assert.deepEqual(
    (await w.assignments.history('same')).map((h) => h.value),
    [plan, published],
  );
});

test('generic keyset pages preserve UTF-16 order and intersect all predicates', async () => {
  const rows = rowProvider(),
    w = createWorkforceFromRows({ ...context, rows });
  const ids = ['z', 'é', 'ก', 'a', '😀', 'a1', '𐀀', '￿'];
  await w.assignments.createMany({
    commandId: 'create',
    values: ids.map((id) => ({ ...planInput(id), locationId: 'branch', dutyId: 'duty' })),
  });
  const expected = [...ids].sort();
  const found = [];
  let cursor;
  do {
    const page = await w.assignments.find({
      ids,
      personIds: ['staff'],
      locationIds: ['branch'],
      dutyIds: ['duty'],
      limit: 3,
      cursor,
    });
    found.push(...page.items.map((r) => r.id));
    cursor = page.nextCursor;
  } while (cursor !== undefined);
  assert.deepEqual(found, expected);
  assert.equal((await w.activities.find({ personIds: ['staff'] })).items.length, 0);
  assert.equal((await w.assignments.find({ ids: [] })).items.length, 0);
  assert.equal((await w.assignments.find({ eventIds: ['raw'] })).items.length, 0);
});

test('row-store pagination over native page limit does not drop or duplicate identity', async () => {
  const rows = rowProvider(),
    w = createWorkforceFromRows({ ...context, rows });
  const values = [];
  for (let i = 0; i < 1003; i++)
    values.push({
      id: String(i).padStart(4, '0'),
      personId: 'staff',
      startMs: start,
      endMs: start + HOUR,
    });
  await w.assignments.createMany({ commandId: 'large', values });
  const first = await w.assignments.find({ limit: 1000 });
  assert.equal(first.items.length, 1000);
  assert.equal(first.nextCursor, '0999');
  const second = await w.assignments.find({ limit: 1000, cursor: first.nextCursor });
  assert.deepEqual(
    second.items.map((r) => r.id),
    ['1000', '1001', '1002'],
  );
  assert.equal(second.nextCursor, undefined);
  const both = await w.assignments.find({ limit: 1003, ids: values.map((v) => v.id) });
  assert.equal(both.items.length, 1003);
  assert.equal(both.nextCursor, undefined);
});

test('generic archive interruption retains exactly one historical revision and resumes', async () => {
  const rows = rowProvider(),
    w = createWorkforceFromRows({ ...context, rows });
  const plan = await w.assignments.create(planInput('plan'));
  const original = rows.unit.replace;
  let armed = true;
  rows.unit.replace = async (previous, next) => {
    if (armed && next.kind === 'assignments') {
      armed = false;
      throw new Error('Lost connection before replacement');
    }
    return original(previous, next);
  };
  const command = { commandId: 'publish', id: plan.id, expectedRevision: 1 };
  await assert.rejects(w.assignments.publish(command), { code: 'WRITE_INTERRUPTED' });
  assert.equal((await w.assignments.get('plan')).revision, 1);
  assert.equal((await w.assignments.history('plan')).length, 1);
  const result = await w.assignments.publish(command);
  assert.equal(result.revision, 2);
  assert.equal((await w.assignments.history('plan')).length, 2);
  assert.deepEqual(await w.assignments.publish(command), result);
  const physical = await rows.list({
    scopeId: context.scopeId,
    kind: 'history:assignments',
    limit: 10,
  });
  assert.equal(physical.length, 1);
});

test('optional copied fields are removed on the next revision and queries use the new projection', async () => {
  const rows = rowProvider(),
    w = createWorkforceFromRows({ ...context, rows });
  const record = await w.attendance.record({
    commandId: 'record',
    id: 'record',
    personId: 'staff',
    startMs: start,
    endMs: start + HOUR,
    locationId: 'branch',
    dutyId: 'duty',
  });
  assert.equal(
    (await w.attendance.find({ locationIds: ['branch'], dutyIds: ['duty'] })).items.length,
    1,
  );
  const revised = await w.attendance.correct({
    commandId: 'correct',
    id: record.id,
    expectedRevision: record.revision,
    value: { locationId: null, dutyId: null },
    reason: 'Detach old labels',
  });
  assert.equal(revised.locationId, undefined);
  assert.equal(revised.dutyId, undefined);
  assert.equal((await w.attendance.find({ locationIds: ['branch'] })).items.length, 0);
  assert.equal((await w.attendance.find({ dutyIds: ['duty'] })).items.length, 0);
  const physical = await rows.list({ scopeId: context.scopeId, kind: 'records', limit: 10 });
  assert.equal(physical[0].locationId, undefined);
  assert.equal(physical[0].dutyId, undefined);
  assert.equal((await w.time.summarize(query))[0].workedMs, HOUR);
});

test('one shared row schema retains leave account identity, balance and normal review provenance', async () => {
  const rows = rowProvider(),
    w = createWorkforceFromRows({ ...context, rows });
  const account = await w.leaveBalances.create({
    commandId: 'account',
    id: 'annual',
    personId: 'staff',
    unit: 'days',
    code: 'annual',
  });
  const granted = await w.leaveBalances.grant({
    commandId: 'grant',
    id: account.id,
    expectedRevision: account.revision,
    grant: { id: 'year', quantity: 5, availableFrom: '2026-01-01' },
    reason: 'Allocation',
  });
  const leave = await w.leaveBalances.request({
    commandId: 'leave',
    accountId: account.id,
    expectedRevision: granted.revision,
    requestId: 'leave-1',
    quantity: 1,
    paid: true,
    state: 'approved',
    period: { kind: 'interval', startMs: start, endMs: start + HOUR },
  });
  const review = await w.reviews.approve({ commandId: 'approve', id: 'review', query });
  assert.equal(review.snapshot.summaries[0].paidLeaveMs, HOUR);
  assert.equal(
    (await w.leaveBalances.balance({ id: 'annual', date: '2026-12-07' })).availableQuantity,
    4,
  );
  await w.exceptions.cancel({
    commandId: 'cancel',
    id: leave.exception.id,
    expectedRevision: leave.exception.revision,
    reason: 'Cancelled',
  });
  assert.equal(
    (await w.leaveBalances.balance({ id: 'annual', date: '2026-12-07' })).availableQuantity,
    5,
  );
  assert.equal((await w.reviews.status(review.id)).stale, true);
});

test('history prefix ranges never include adjacent or prefixed entity IDs', async () => {
  const rows = rowProvider(),
    w = createWorkforceFromRows({ ...context, rows });
  const ids = ['a', 'a0', 'a:', 'ab', 'a😀', 'b', '😀', '😀a'];
  for (const id of ids) {
    let plan = await w.assignments.create(planInput(id, 'create-' + id));
    plan = await w.assignments.publish({
      commandId: 'publish-' + id,
      id,
      expectedRevision: plan.revision,
    });
    await w.assignments.reschedule({
      commandId: 'reschedule-' + id,
      id,
      expectedRevision: plan.revision,
      startMs: start + HOUR,
      endMs: start + 9 * HOUR,
      reason: 'Move plan',
    });
  }
  for (const id of ids) {
    const history = await w.assignments.history(id);
    assert.deepEqual(
      history.map((h) => h.value.id),
      [id, id, id],
    );
    assert.deepEqual(
      history.map((h) => h.value.revision),
      [1, 2, 3],
    );
  }
  assert.equal(workforceRowRole('assignments'), 'current');
  assert.equal(workforceRowRole('history:assignments'), 'history');
  assert.equal(workforceRowRole('command'), 'command');
  assert.equal(workforceJournalRowIndexes.length, 1);
  for (const field of Object.keys(workforceJournalRowColumns))
    assert.equal(workforceJournalRowColumns[field], workforceRowColumns[field]);
  for (const index of workforceJournalRowIndexes)
    for (const field of Object.keys(index.key)) assert.ok(field in workforceJournalRowColumns);
});
