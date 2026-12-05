import test from 'node:test';
import assert from 'node:assert/strict';
import { createMemoryStore } from '../dist/memory-store.js';
import { executeCommand } from '../dist/commands.js';
import { assignment, entity, exception, record, at, HOUR } from './fixtures.mjs';

const start = at('2026-12-07T08:00:00');
const scope = 'example';
const change = (table, value, expectedRevision = null) => ({ table, value, expectedRevision });
const ids = (page) => page.items.map((value) => value.id);

async function commit(store, commandId, changes, extra = {}) {
  const scopeId = extra.scopeId ?? scope;
  return executeCommand(store, {
    scopeId,
    audit: { commandId, actorId: 'reviewer-a', atMs: start, ...extra.audit },
    payloadKey: extra.payloadKey ?? JSON.stringify(changes),
    changes,
    result: extra.result ?? { commandId },
  });
}
async function rows(store, table, query = {}, scopeId = scope) {
  return (await store.read(scopeId, { selected: { table, ...query } })).pages.selected;
}

test('storage isolates scope identities and ANDs all supplied selectors', async () => {
  const store = createMemoryStore();
  const a = record('shared', start, start + HOUR);
  const b = record('other', start, start + HOUR, {
    personId: 'person-b',
    engagementId: 'engagement-b',
  });
  const c = record('second-engagement', start, start + HOUR, { engagementId: 'engagement-c' });
  await commit(store, 'insert-a', [
    change('records', a),
    change('records', b),
    change('records', c),
  ]);
  await commit(
    store,
    'insert-b',
    [change('records', { ...a, scopeId: 'other-scope', personId: 'person-c' })],
    { scopeId: 'other-scope' },
  );
  assert.deepEqual(
    ids(await rows(store, 'records', { personIds: ['person-a'], engagementIds: ['engagement-a'] })),
    ['shared'],
  );
  assert.deepEqual(
    ids(await rows(store, 'records', { ids: ['other', 'shared'], personIds: ['person-a'] })),
    ['shared'],
  );
  assert.deepEqual(ids(await rows(store, 'records', { ids: [] })), []);
  assert.deepEqual(ids(await rows(store, 'records', { personIds: [] })), []);
  assert.deepEqual(ids(await rows(store, 'records', { engagementIds: [] })), []);
  assert.equal((await rows(store, 'records', { ids: ['shared'] })).items[0].personId, 'person-a');
  assert.equal(
    (await rows(store, 'records', { ids: ['shared'] }, 'other-scope')).items[0].personId,
    'person-c',
  );
  assert.deepEqual(ids(await rows(store, 'records', {}, 'empty-scope')), []);
});

test('keyset pagination uses current rows and never a scope-wide snapshot gate', async () => {
  const store = createMemoryStore();
  await commit(
    store,
    'seed',
    ['d', 'b', 'c', 'a'].map((id) => change('records', record(id, start, start + HOUR))),
  );
  const first = await rows(store, 'records', { limit: 2 });
  assert.deepEqual(ids(first), ['a', 'b']);
  assert.equal(first.nextCursor, 'b');
  await commit(store, 'insert-between-pages', [
    change('records', record('bb', start, start + HOUR)),
  ]);
  const second = await rows(store, 'records', { limit: 2, afterId: first.nextCursor });
  assert.deepEqual(ids(second), ['bb', 'c']);
  const last = await rows(store, 'records', { afterId: second.nextCursor });
  assert.deepEqual(ids(last), ['d']);
  assert.equal(last.nextCursor, undefined);
});

test('storage interval reads use half-open overlap and retain open attendance records', async () => {
  const store = createMemoryStore();
  await commit(store, 'seed', [
    change('records', record('before', start, start + HOUR)),
    change('records', record('inside', start + HOUR, start + 2 * HOUR)),
    change('records', record('open', start + 2 * HOUR, null)),
  ]);
  assert.deepEqual(
    ids(
      await rows(store, 'records', {
        personIds: ['person-a'],
        overlap: { startMs: start + HOUR, endMs: start + 2 * HOUR },
      }),
    ),
    ['inside'],
  );
  assert.deepEqual(
    ids(
      await rows(store, 'records', {
        personIds: ['person-a'],
        overlap: { startMs: start + 2 * HOUR, endMs: start + 3 * HOUR },
      }),
    ),
    ['open'],
  );
});

test('storage selects instant events and local date exceptions at half-open boundaries', async () => {
  const store = createMemoryStore();
  const event = (id, atMs) => ({
    ...entity(id),
    personId: 'person-a',
    engagementId: 'engagement-a',
    atMs,
    type: 'check-in',
    source: { system: 'clock', id },
  });
  const dayStart = at('2026-12-07T00:00:00');
  const nextDay = at('2026-12-08T00:00:00');
  const leave = exception('date-leave', dayStart, nextDay, {
    period: { kind: 'dates', startDate: '2026-12-07', endDate: '2026-12-08', timeZone: 'UTC' },
  });
  await commit(store, 'seed', [
    change('events', event('first', dayStart)),
    change('events', event('last', nextDay)),
    change('exceptions', leave),
  ]);
  const selected = await store.read(scope, {
    events: { table: 'events', overlap: { startMs: dayStart, endMs: nextDay } },
    leave: { table: 'exceptions', overlap: { startMs: nextDay - HOUR, endMs: nextDay } },
    after: { table: 'exceptions', overlap: { startMs: nextDay, endMs: nextDay + HOUR } },
  });
  assert.deepEqual(ids(selected.pages.events), ['first']);
  assert.deepEqual(ids(selected.pages.leave), ['date-leave']);
  assert.deepEqual(ids(selected.pages.after), []);
});

test('one successful batch publishes all tables, its receipt and both audit histories', async () => {
  const store = createMemoryStore();
  const plan = assignment('plan', start, start + HOUR);
  const actual = record('actual', start, start + HOUR, {
    assignmentId: plan.id,
    assignmentRevision: 1,
  });
  const result = { assignmentId: plan.id, recordId: actual.id };
  const receipt = await commit(
    store,
    'confirm',
    [change('assignments', plan), change('records', actual)],
    { result },
  );
  const read = await store.read(scope, {
    plans: { table: 'assignments' },
    records: { table: 'records' },
  });
  assert.deepEqual(ids(read.pages.plans), ['plan']);
  assert.deepEqual(ids(read.pages.records), ['actual']);
  assert.deepEqual((await store.command(scope, 'confirm')).result, result);
  assert.equal((await store.history(scope, 'assignments', 'plan'))[0].audit.commandId, 'confirm');
  assert.equal((await store.history(scope, 'records', 'actual'))[0].audit.commandId, 'confirm');
});

test('a conflicting row stops its command without undoing already published independent rows', async () => {
  const store = createMemoryStore();
  const first = record('first', start, start + HOUR);
  await commit(store, 'seed', [change('records', first)]);
  await commit(store, 'correct', [
    change('records', { ...first, revision: 2, endMs: start + 2 * HOUR }, 1),
  ]);
  await assert.rejects(
    commit(store, 'partial', [
      change('records', record('new-before-failure', start, start + HOUR)),
      change('records', { ...first, revision: 2, endMs: start + 3 * HOUR }, 1),
    ]),
    { code: 'REVISION_CONFLICT', confirmedWrites: 1, totalWrites: 2 },
  );
  assert.deepEqual(ids(await rows(store, 'records')), ['first', 'new-before-failure']);
  assert.equal((await store.history(scope, 'records', 'new-before-failure')).length, 1);
  assert.equal((await store.command(scope, 'partial')).state, 'pending');
});

test('unrelated concurrent commands succeed without invalidating a scope generation', async () => {
  const store = createMemoryStore();
  await Promise.all([
    commit(store, 'one', [change('records', record('one', start, start + HOUR))]),
    commit(store, 'two', [change('records', record('two', start, start + HOUR))]),
  ]);
  assert.deepEqual(ids(await rows(store, 'records')), ['one', 'two']);
});

test('an exact command retry returns its first receipt despite stale revisions and later commits', async () => {
  const store = createMemoryStore();
  const changes = [change('records', record('first', start, start + HOUR))];
  const options = {
    payloadKey: 'same-command-payload',
    result: { accepted: 'first' },
  };
  const first = await commit(store, 'same-command', changes, options);
  await commit(store, 'later-command', [change('records', record('later', start, start + HOUR))]);
  const retry = await commit(store, 'same-command', changes, options);
  assert.deepEqual(retry, first);
  assert.equal((await store.history(scope, 'records', 'first')).length, 1);
  await assert.rejects(
    commit(store, 'same-command', changes, { ...options, payloadKey: 'different-payload' }),
    { code: 'IDEMPOTENCY_CONFLICT' },
  );
  assert.deepEqual(await store.command(scope, 'same-command'), {
    state: 'complete',
    payloadKey: 'same-command-payload',
    result: first,
  });
});

test('history preserves previous values and audit reasons after correction', async () => {
  const store = createMemoryStore();
  const original = record('actual', start, start + HOUR);
  await commit(store, 'capture', [change('records', original)], { audit: { atMs: start + HOUR } });
  const corrected = {
    ...original,
    revision: 2,
    updatedAtMs: start + 2 * HOUR,
    endMs: start + 2 * HOUR,
  };
  await commit(store, 'correct', [change('records', corrected, 1)], {
    audit: { actorId: 'reviewer-b', atMs: start + 3 * HOUR, reason: 'Corrected end time' },
  });
  const history = await store.history(scope, 'records', 'actual');
  assert.deepEqual(
    history.map((item) => item.value),
    [original, corrected],
  );
  assert.deepEqual(
    history.map((item) => item.audit.commandId),
    ['capture', 'correct'],
  );
  assert.equal(history[1].audit.actorId, 'reviewer-b');
  assert.equal(history[1].audit.reason, 'Corrected end time');
  assert.deepEqual((await rows(store, 'records', { ids: ['actual'] })).items, [corrected]);
  assert.deepEqual(await store.history('other-scope', 'records', 'actual'), []);
});

test('invalid next revision, scope and repeated entity changes leave no receipt or data', async () => {
  for (const [name, changes] of [
    ['revision', [change('records', record('invalid', start, start + HOUR, { revision: 2 }))]],
    [
      'scope',
      [change('records', record('invalid', start, start + HOUR, { scopeId: 'other-scope' }))],
    ],
    [
      'duplicate',
      [
        change('records', record('invalid', start, start + HOUR)),
        change('records', record('invalid', start, start + 2 * HOUR)),
      ],
    ],
  ]) {
    const store = createMemoryStore();
    await assert.rejects(
      commit(store, name, [
        change('records', record('would-be-valid', start, start + HOUR)),
        ...changes,
      ]),
      { code: 'INVALID_RECORD' },
    );
    assert.deepEqual(ids(await rows(store, 'records')), [], name);
    assert.equal(await store.command(scope, name), undefined, name);
  }
});

test('source identities are unique and can select imported record evidence', async () => {
  const store = createMemoryStore();
  const source = { system: 'clock', id: 'entry-1' };
  const first = record('first', start, start + HOUR, { evidence: { kind: 'import', source } });
  await commit(store, 'seed', [change('records', first)]);
  await assert.rejects(
    commit(store, 'duplicate-source', [
      change('records', record('innocent', start, start + HOUR)),
      change(
        'records',
        record('duplicate', start, start + HOUR, { evidence: { kind: 'import', source } }),
      ),
    ]),
    { code: 'IDEMPOTENCY_CONFLICT' },
  );
  assert.deepEqual(ids(await rows(store, 'records', { source })), ['first']);
  assert.deepEqual(ids(await rows(store, 'records', { source, personIds: ['person-b'] })), []);
  assert.deepEqual(ids(await rows(store, 'records')), ['first', 'innocent']);
  assert.equal((await store.command(scope, 'duplicate-source')).state, 'pending');
});

test('source indexes release an explicitly removed identity and claim new identities', async () => {
  const store = createMemoryStore();
  const leftSource = { system: 'importer', id: 'left' },
    rightSource = { system: 'importer', id: 'right' };
  const left = assignment('left', start, start + HOUR, { source: leftSource });
  await commit(store, 'seed', [change('assignments', left)]);
  await commit(store, 'move', [
    change('assignments', { ...left, revision: 2, source: rightSource }, 1),
  ]);
  assert.deepEqual(ids(await rows(store, 'assignments', { source: leftSource })), []);
  assert.deepEqual(ids(await rows(store, 'assignments', { source: rightSource })), ['left']);
  await commit(store, 'reuse', [
    change('assignments', assignment('replacement', start, start + HOUR, { source: leftSource })),
  ]);
  assert.deepEqual(ids(await rows(store, 'assignments', { source: leftSource })), ['replacement']);
});

test('pattern occurrences are unique within a pattern and pattern indexes follow updates', async () => {
  const store = createMemoryStore();
  const first = assignment('first', start, start + HOUR, {
    patternId: 'pattern-a',
    occurrenceKey: '2026-12-07:0',
  });
  await commit(store, 'seed', [change('assignments', first)]);
  await assert.rejects(
    commit(store, 'duplicate', [
      change(
        'assignments',
        assignment('duplicate', start, start + HOUR, {
          patternId: 'pattern-a',
          occurrenceKey: first.occurrenceKey,
        }),
      ),
    ]),
    { code: 'IDEMPOTENCY_CONFLICT' },
  );
  await commit(store, 'other-pattern', [
    change(
      'assignments',
      assignment('other', start, start + HOUR, {
        patternId: 'pattern-b',
        occurrenceKey: first.occurrenceKey,
      }),
    ),
  ]);
  await commit(store, 'move-pattern', [
    change('assignments', { ...first, revision: 2, patternId: 'pattern-c' }, 1),
  ]);
  assert.deepEqual(ids(await rows(store, 'assignments', { patternId: 'pattern-a' })), []);
  assert.deepEqual(ids(await rows(store, 'assignments', { patternId: 'pattern-b' })), ['other']);
  assert.deepEqual(ids(await rows(store, 'assignments', { patternId: 'pattern-c' })), ['first']);
  assert.equal((await store.history(scope, 'assignments', 'first')).length, 2);
});

test('source and occurrence uniqueness do not collide across scopes or unrelated tables', async () => {
  const store = createMemoryStore();
  const source = { system: 'importer', id: 'same-id' };
  const plan = assignment('plan', start, start + HOUR, {
    source,
    patternId: 'pattern',
    occurrenceKey: 'date:0',
  });
  await commit(store, 'seed', [
    change('assignments', plan),
    change(
      'records',
      record('actual', start, start + HOUR, { evidence: { kind: 'import', source } }),
    ),
    change(
      'assignments',
      assignment('different-system', start, start + HOUR, {
        source: { system: 'another-importer', id: source.id },
      }),
    ),
  ]);
  await commit(store, 'seed', [change('assignments', { ...plan, scopeId: 'other-scope' })], {
    scopeId: 'other-scope',
  });
  assert.deepEqual(ids(await rows(store, 'assignments', { source })), ['plan']);
  assert.deepEqual(ids(await rows(store, 'records', { source })), ['actual']);
  assert.deepEqual(ids(await rows(store, 'assignments', { source }, 'other-scope')), ['plan']);
});

test('read limits reject invalid page sizes', async () => {
  const store = createMemoryStore();
  for (const limit of [0, -1, 10001, 1.5]) {
    await assert.rejects(store.read(scope, { selected: { table: 'records', limit } }), {
      code: 'LIMIT_EXCEEDED',
    });
  }
});

test('duplicate source or occurrence identities reject the conflicting row only', async () => {
  for (const [name, identity] of [
    ['source', { source: { system: 'importer', id: 'duplicate' } }],
    ['occurrence', { patternId: 'pattern', occurrenceKey: 'date:0' }],
  ]) {
    const store = createMemoryStore();
    await assert.rejects(
      commit(store, name, [
        change('assignments', assignment('first', start, start + HOUR, identity)),
        change('assignments', assignment('second', start, start + HOUR, identity)),
      ]),
      { code: 'IDEMPOTENCY_CONFLICT' },
    );
    assert.deepEqual(ids(await rows(store, 'assignments')), ['first'], name);
    assert.equal((await store.history(scope, 'assignments', 'first')).length, 1, name);
    assert.equal((await store.command(scope, name)).state, 'pending', name);
  }
});

test('person indexes follow changes of the stored subject', async () => {
  const store = createMemoryStore();
  const original = record('actual', start, start + HOUR);
  await commit(store, 'seed', [change('records', original)]);
  const corrected = {
    ...original,
    revision: 2,
    personId: 'person-b',
    engagementId: 'engagement-b',
  };
  await commit(store, 'correct-subject', [change('records', corrected, 1)]);
  assert.deepEqual(ids(await rows(store, 'records', { personIds: ['person-a'] })), []);
  assert.deepEqual(
    ids(await rows(store, 'records', { personIds: ['person-b'], engagementIds: ['engagement-a'] })),
    [],
  );
  assert.deepEqual(
    ids(await rows(store, 'records', { personIds: ['person-b'], engagementIds: ['engagement-b'] })),
    ['actual'],
  );
});
