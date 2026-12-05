import test from 'node:test';
import assert from 'node:assert/strict';
import {
  executeCommand,
  createMemoryStore,
  createWorkforce,
  calculateWork,
  requiredContext,
  expandWorkPattern,
  reconcileWorkEvents,
  localDayInterval,
} from '../dist/index.js';
import { sweepTime } from '../dist/accounting-sweep.js';
import {
  assignment,
  entity,
  exception,
  facts,
  pattern,
  query,
  record,
  at,
  HOUR,
  DAY,
  MONDAY,
} from './fixtures.mjs';

const owner = { personId: 'person-a', engagementId: 'engagement-a' };
const command = (commandId) => ({ commandId, actorId: 'supervisor' });
const hours = (day, start = 8, end = 16) => [
  MONDAY + day * DAY + start * HOUR,
  MONDAY + day * DAY + end * HOUR,
];
const allDay = (day) => ({ startMs: MONDAY + day * DAY, endMs: MONDAY + (day + 1) * DAY });
const calculate = (input, selected) =>
  calculateWork({
    facts: input,
    query: selected,
    context: requiredContext({
      query: selected,
      arrangements: input.arrangements,
      policies: input.policies,
      exceptions: input.exceptions,
    }),
  });
const conflict = (result) => result.issues.some((issue) => issue.code === 'period-policy-conflict');
async function write(store, name, changes) {
  return executeCommand(store, {
    scopeId: 'example',
    audit: { ...command(name), atMs: MONDAY },
    payloadKey: name,
    changes,
    result: name,
  });
}
const change = (table, value, expectedRevision = null) => ({ table, value, expectedRevision });
async function setup(input = facts(), store = createMemoryStore()) {
  const changes = [];
  for (const table of [
    'calendars',
    'policies',
    'arrangements',
    'assignments',
    'records',
    'events',
    'exceptions',
  ])
    for (const value of input[table]) changes.push(change(table, value));
  await write(store, 'seed', changes);
  return {
    store,
    workforce: createWorkforce({ store, scopeId: 'example', clock: () => MONDAY + 30 * DAY }),
  };
}
function transition(oldEnd, newStart, newWeekStart = 1) {
  const input = facts({}, { periodOvertime: { thresholdMinutes: 2400 } });
  input.policies.push({
    ...input.policies[0],
    id: 'next-policy',
    weekStartsOn: newWeekStart,
    periodOvertime: { thresholdMinutes: 1800 },
  });
  input.arrangements[0] = { ...input.arrangements[0], effectiveTo: oldEnd };
  input.arrangements.push({
    ...input.arrangements[0],
    id: 'next-arrangement',
    effectiveFrom: newStart,
    effectiveTo: undefined,
    policyId: 'next-policy',
  });
  return input;
}
test('weekly policy transitions use actual counting-week intersections, including gaps', () => {
  const period = query(MONDAY, MONDAY + 14 * DAY);
  assert.equal(conflict(calculate(transition('2026-12-08', '2026-12-16'), period)), false);
  assert.equal(conflict(calculate(transition('2026-12-08', '2026-12-10'), period)), true);
  assert.equal(conflict(calculate(transition('2026-12-14', '2026-12-14'), period)), false);
});

test('a new Sunday-start counting week retains the Monday-start predecessor when reviewing Tuesday', async () => {
  const input = transition('2026-12-13', '2026-12-13', 0);
  input.records.push(record('old-hours', ...hours(5)), record('new-hours', ...hours(8)));
  const selected = query(...Object.values(allDay(8)));
  const { workforce } = await setup(input);
  const result = await workforce.time.calculate(selected);
  assert.equal(conflict(result), true);
  assert.ok(result.inputs.some((ref) => ref.id === 'arrangement'));
  assert.equal(result.context.startMs, MONDAY);
  assert.deepEqual(result, calculate(input, selected));
  await assert.rejects(
    workforce.reviews.approve({ ...command('approve-conflict'), id: 'review', query: selected }),
    { code: 'REVIEW_BLOCKED' },
  );
});

test('daily and weekly engagements have independent evidence, quantities and freshness', async () => {
  const input = facts({}, { periodOvertime: { thresholdMinutes: 2400 } });
  input.policies.push({ ...input.policies[0], id: 'daily', periodOvertime: undefined });
  input.arrangements.push({
    ...input.arrangements[0],
    id: 'daily-arrangement',
    engagementId: 'daily-engagement',
    policyId: 'daily',
  });
  const dailyOwner = { ...owner, engagementId: 'daily-engagement' };
  input.records.push(
    record('weekly-hours', ...hours(0)),
    record('daily-hours', ...hours(2), dailyOwner),
  );
  const selected = query(...Object.values(allDay(2)));
  const dailyQuery = { ...selected, engagementIds: ['daily-engagement'] };
  const { workforce } = await setup(input);
  const approved = await workforce.reviews.approve({
    ...command('approve'),
    id: 'review',
    query: selected,
  });
  await workforce.events.record({
    ...command('irrelevant-punch'),
    ...dailyOwner,
    id: 'tuesday-punch',
    source: { system: 'clock', id: 'tuesday-punch' },
    type: 'check-in',
    atMs: hours(1)[0],
  });
  const combined = await workforce.time.calculate(selected),
    individual = await workforce.time.calculate(dailyQuery);
  assert.deepEqual(combined.issues, individual.issues);
  assert.deepEqual(
    combined.summaries.find((s) => s.engagementId === 'daily-engagement'),
    individual.summaries[0],
  );
  assert.deepEqual(
    combined.entries.filter((e) => e.engagementId === 'daily-engagement'),
    individual.entries,
  );
  assert.ok(!combined.inputs.some((ref) => ref.id === 'tuesday-punch'));
  assert.equal((await workforce.reviews.status(approved.id)).stale, false);
  await workforce.events.record({
    ...command('relevant-punch'),
    ...dailyOwner,
    id: 'wednesday-punch',
    source: { system: 'clock', id: 'wednesday-punch' },
    type: 'check-in',
    atMs: hours(2)[0],
  });
  assert.equal((await workforce.reviews.status(approved.id)).stale, true);
  assert.ok(
    (await workforce.time.calculate(selected)).issues.some((i) => i.code === 'unreconciled-event'),
  );
});

test('date leave resolves against the entire period but credits only the selected day', async () => {
  const input = facts({
    assignments: [assignment('tuesday-plan', ...hours(1))],
    exceptions: [
      exception('leave', ...hours(1), {
        period: { kind: 'dates', startDate: '2026-12-08', endDate: '2026-12-10', timeZone: 'UTC' },
      }),
    ],
  });
  const selected = query(...Object.values(allDay(2)));
  const { workforce } = await setup(input);
  const result = await workforce.time.calculate(selected);
  assert.equal(result.summaries[0].paidLeaveMs, 0);
  assert.deepEqual(result.issues, []);
  assert.ok(result.inputs.some((ref) => ref.id === 'tuesday-plan'));
  assert.deepEqual(result, calculate(input, selected));
  const tuesday = await workforce.time.calculate(query(...Object.values(allDay(1))));
  assert.equal(tuesday.summaries[0].paidLeaveMs, 8 * HOUR);
  const approved = await workforce.reviews.approve({
    ...command('approve-leave'),
    id: 'review',
    query: selected,
  });
  await workforce.assignments.cancel({
    ...command('cancel'),
    id: 'tuesday-plan',
    expectedRevision: 1,
    reason: 'Plan withdrawn',
  });
  const after = await workforce.reviews.status(approved.id);
  assert.equal(after.stale, true);
  assert.ok(after.current.issues.some((i) => i.code === 'unresolved-leave'));
  assert.throws(() => calculateWork({ facts: input, query: selected, context: allDay(2) }), {
    code: 'INCOMPLETE_CONTEXT',
  });
});

test('leave resolution with no planned work stays unresolved and ignores another engagement', () => {
  const input = facts({
    assignments: [assignment('other-plan', ...hours(1), { engagementId: 'other' })],
    exceptions: [
      exception('leave', ...hours(1), {
        period: { kind: 'dates', startDate: '2026-12-08', endDate: '2026-12-10', timeZone: 'UTC' },
      }),
    ],
  });
  const result = calculate(
    input,
    query(...Object.values(allDay(2)), { engagementIds: ['engagement-a'] }),
  );
  assert.ok(result.issues.some((i) => i.code === 'unresolved-leave'));
});

test('date-boundary overlap handles skipped dates and exclusive maximum authored date', async () => {
  const store = createMemoryStore();
  const skipped = exception('skip', ...hours(0), {
    period: {
      kind: 'dates',
      startDate: '2011-12-30',
      endDate: '2011-12-31',
      timeZone: 'Pacific/Apia',
    },
  });
  const last = exception('last', ...hours(0), {
    period: { kind: 'dates', startDate: '9999-12-30', endDate: '9999-12-31', timeZone: 'UTC' },
  });
  await write(store, 'date-boundaries', [
    change('exceptions', skipped),
    change('exceptions', last),
  ]);
  const out = await store.read('example', {
    a: {
      table: 'exceptions',
      overlap: { startMs: at('2011-12-29T00:00:00'), endMs: at('2012-01-01T00:00:00') },
    },
    b: {
      table: 'exceptions',
      overlap: { startMs: at('9999-12-30T00:00:00'), endMs: at('9999-12-31T00:00:00') },
    },
  });
  assert.deepEqual(out.pages.a.items, []);
  assert.deepEqual(out.pages.b.items, [last]);
  const upper = localDayInterval('9999-12-31', 'Asia/Bangkok');
  assert.equal(upper.startMs, at('9999-12-30T17:00:00'));
  assert.equal(upper.endMs, at('9999-12-31T17:00:00'));
  const day = localDayInterval('1919-03-31', 'America/Toronto');
  assert.equal(day.startMs, at('1919-03-31T04:30:00'));
});

test('upper recurrence lookup padding is bounded before date conversion', () => {
  const p = pattern({
    anchorDate: '9999-12-30',
    untilDate: '9999-12-31',
    recurrence: { frequency: 'daily', interval: 1 },
  });
  const window = {
    startMs: at('9999-12-31T00:00:00'),
    endMs: Date.parse('+010000-01-01T00:00:00Z'),
  };
  assert.deepEqual(expandWorkPattern(p, window), []);
  const last = expandWorkPattern({ ...p, untilDate: undefined }, window);
  assert.equal(last.length, 1);
  assert.equal(last[0].rosterDate, '9999-12-31');
});

test('invalid override dates fail pattern creation and revision, valid replacements remain supported', async () => {
  const { workforce } = await setup();
  const { scopeId, revision, createdAtMs, updatedAtMs, ...value } = pattern();
  await assert.rejects(
    workforce.patterns.create({
      ...command('invalid-pattern'),
      ...value,
      overrides: { '2026-12-01': null },
    }),
    { code: 'INVALID_POLICY' },
  );
  const saved = await workforce.patterns.create({
    ...command('valid-pattern'),
    ...value,
    overrides: { '2026-12-14': null },
  });
  const { id, ...revisionValue } = value;
  await assert.rejects(
    workforce.patterns.revise({
      ...command('invalid-revision'),
      id: saved.id,
      expectedRevision: saved.revision,
      reason: 'Override',
      value: { ...revisionValue, overrides: { '2026-12-15': null } },
    }),
    { code: 'INVALID_POLICY' },
  );
  assert.equal((await workforce.patterns.get(id)).revision, 1);
});

test('end-minute 1440 has the same policy semantics at write and calculation boundaries', async () => {
  const input = facts();
  const { workforce } = await setup(input);
  const { id, scopeId, revision, createdAtMs, updatedAtMs, ...data } = input.policies[0];
  await workforce.policies.revise({
    ...command('end-window'),
    id,
    expectedRevision: revision,
    reason: 'Full day window',
    value: { ...data, windows: [{ code: 'whole-day', startMinute: 0, endMinute: 1440 }] },
  });
  await workforce.attendance.record({
    ...command('work'),
    id: 'actual',
    ...owner,
    startMs: hours(0)[0],
    endMs: hours(0)[1],
  });
  const result = await workforce.time.calculate(query(...Object.values(allDay(0))));
  assert.equal(result.summaries[0].byCode['whole-day'], 8 * HOUR);
});

test('confirmation namespaces are reserved and import replay retains the original assignment pin', async () => {
  const input = facts({ assignments: [assignment('plan', ...hours(0))] });
  const { workforce } = await setup(input);
  const data = {
    ...owner,
    id: 'imported',
    assignmentId: 'plan',
    startMs: hours(0, 10, 11)[0],
    endMs: hours(0, 10, 11)[1],
  };
  await assert.rejects(
    workforce.attendance.import({
      ...command('spoof'),
      ...data,
      source: { system: 'workforceonce.confirmation', id: 'plan' },
    }),
    { code: 'INVALID_RECORD' },
  );
  const original = await workforce.attendance.import({
    ...command('import'),
    ...data,
    source: { system: 'clock', id: 'actual' },
  });
  assert.equal(original.assignmentRevision, 1);
  const confirmed = await workforce.attendance.confirmAssignment({
    ...command('confirm'),
    id: 'confirmed',
    assignmentId: 'plan',
    expectedAssignmentRevision: 1,
  });
  assert.equal(confirmed.endMs - confirmed.startMs, 8 * HOUR);
  assert.deepEqual(
    await workforce.attendance.confirmAssignment({
      ...command('confirm-again'),
      id: 'another',
      assignmentId: 'plan',
      expectedAssignmentRevision: 1,
    }),
    confirmed,
  );
  await workforce.assignments.reschedule({
    ...command('reschedule'),
    id: 'plan',
    expectedRevision: 1,
    startMs: hours(0, 9, 17)[0],
    endMs: hours(0, 9, 17)[1],
    rosterDate: '2026-12-07',
    reason: 'New timing',
  });
  assert.deepEqual(
    await workforce.attendance.import({
      ...command('reimport'),
      ...data,
      source: { system: 'clock', id: 'actual' },
    }),
    original,
  );
  await assert.rejects(
    workforce.attendance.import({
      ...command('changed-import'),
      ...data,
      endMs: data.endMs + 1,
      source: { system: 'clock', id: 'actual' },
    }),
    { code: 'IDEMPOTENCY_CONFLICT' },
  );
  await assert.rejects(
    workforce.attendance.record({
      ...command('blank-link'),
      id: 'blank',
      ...owner,
      startMs: data.startMs,
      endMs: data.endMs,
      assignmentId: '',
    }),
    { code: 'INVALID_RECORD' },
  );
});

test('adapter cannot discard event ownership while voiding or revising a voided record', async () => {
  const store = createMemoryStore();
  const original = record('actual', ...hours(0), {
    evidence: { kind: 'events', eventIds: ['event'] },
  });
  await write(store, 'initial', [change('records', original)]);
  const invalid = { ...original, revision: 2, state: 'voided', evidence: { kind: 'manual' } };
  await assert.rejects(
    write(store, 'void-and-reassign', [
      change('records', invalid, 1),
      change(
        'records',
        record('replacement', ...hours(0), { evidence: { kind: 'events', eventIds: ['event'] } }),
      ),
    ]),
    { code: 'INVALID_TRANSITION' },
  );
  const voided = { ...original, revision: 2, state: 'voided' };
  await write(store, 'valid-void', [change('records', voided, 1)]);
  await assert.rejects(
    write(store, 'drop-after-void', [change('records', { ...invalid, revision: 3 }, 2)]),
    { code: 'INVALID_TRANSITION' },
  );
  assert.deepEqual(
    (await store.read('example', { rows: { table: 'records', eventIds: ['event'] } })).pages.rows
      .items,
    [voided],
  );
});

test('an open-ended arrangement remains effective on the last supported date', async () => {
  const input = facts({}, {}, { effectiveFrom: '9999-12-30' });
  const { workforce } = await setup(input);
  const { id, scopeId, revision, createdAtMs, updatedAtMs, ...value } = input.arrangements[0];
  await assert.rejects(
    workforce.arrangements.create({
      ...command('overlap'),
      ...value,
      id: 'new',
      effectiveFrom: '9999-12-31',
    }),
    { code: 'INVALID_RECORD' },
  );
});

test('missing source does not match an explicitly provided source and pattern IDs use consistent indexing', async () => {
  const store = createMemoryStore();
  await write(store, 'seed', [change('assignments', assignment('plain', ...hours(0)))]);
  const result = await store.read('example', {
    a: { table: 'assignments', ids: ['plain'], source: { system: '', id: '' } },
    b: { table: 'assignments', patternId: 'unrelated' },
  });
  assert.deepEqual(result.pages.a.items, []);
  assert.deepEqual(result.pages.b.items, []);
  const { workforce } = await setup();
  const { scopeId, revision, createdAtMs, updatedAtMs, ...data } = assignment('bad', ...hours(0));
  await assert.rejects(
    workforce.assignments.create({ ...command('empty-pattern'), ...data, patternId: '' }),
    { code: 'INVALID_RECORD' },
  );
});

test('same-time clock event ordering is code-unit deterministic', () => {
  const event = (id, type, atMs) => ({
    ...entity(id),
    ...owner,
    source: { system: 'clock', id },
    type,
    atMs,
  });
  const result = reconcileWorkEvents([
    event('ä', 'check-in', hours(0)[0]),
    event('z', 'check-in', hours(0)[0]),
    event('out', 'check-out', hours(0)[1]),
  ]);
  assert.equal(result.records[0].evidence.eventIds[0], 'z');
});

test('invalid nonfinite values cannot replay an open record command', async () => {
  const { workforce } = await setup();
  const data = { ...command('open'), ...owner, id: 'open', startMs: hours(0)[0], endMs: null };
  const first = await workforce.attendance.record(data);
  assert.deepEqual(await workforce.attendance.record(data), first);
  await assert.rejects(workforce.attendance.record({ ...data, endMs: NaN }), {
    code: 'IDEMPOTENCY_CONFLICT',
  });
  await assert.rejects(
    workforce.attendance.record({ ...data, ...command('invalid'), id: 'invalid', endMs: NaN }),
    { code: 'INVALID_INTERVAL' },
  );
});

test('a retry that sees the committed entity after its initial receipt lookup gets the authoritative receipt', async () => {
  const base = createMemoryStore();
  let intercepted = false,
    unblock,
    entered;
  const gate = new Promise((resolve) => {
    unblock = resolve;
  });
  const waiting = new Promise((resolve) => {
    entered = resolve;
  });
  const store = {
    ...base,
    async command(scope, id) {
      const receipt = await base.command(scope, id);
      if (id === 'retry' && !intercepted) {
        intercepted = true;
        entered();
        await gate;
      }
      return receipt;
    },
  };
  const { workforce } = await setup(facts(), store);
  const data = {
    ...command('retry'),
    ...owner,
    id: 'actual',
    startMs: hours(0)[0],
    endMs: hours(0)[1],
  };
  const pending = workforce.attendance.record(data);
  await waiting;
  const committed = await workforce.attendance.record(data);
  unblock();
  assert.deepEqual(await pending, committed);
  assert.equal((await workforce.attendance.history('actual')).length, 1);
});

test('streamed slices retain only current active provenance and issues expose plain intervals', () => {
  const spans = [];
  for (let i = 0; i < 10000; i++)
    spans.push({
      startMs: i,
      endMs: 20000 + i,
      kind: 'work',
      source: record('r' + i, i, 20000 + i),
    });
  const iterator = sweepTime(spans, []);
  assert.equal(iterator.next().value.work.length, 1);
  for (let i = 1; i < 10000; i++) {
    const next = iterator.next();
    assert.equal(next.done, false);
    assert.equal(next.value.work.length, i + 1);
  }
  iterator.return();
  const result = calculate(
    facts({ assignments: [assignment('uncovered', ...hours(0))] }),
    query(...Object.values(allDay(0))),
  );
  const issue = result.issues.find((i) => i.code === 'unexplained-attendance');
  assert.deepEqual(Object.keys(issue.interval).sort(), ['endMs', 'startMs']);
});
