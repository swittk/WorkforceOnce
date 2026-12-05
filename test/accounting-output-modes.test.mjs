import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateWork,
  createMemoryStore,
  createWorkforce,
  executeCommand,
} from '../dist/index.js';
import { calculatePreparedWork } from '../dist/accounting.js';
import { prepareAccountingContext, assignmentContext } from '../dist/accounting-context.js';
import { sweepTime, sweepActiveTime } from '../dist/accounting-sweep.js';
import { Session } from '../dist/session.js';
import { assignment, record, exception, entity, facts, query, HOUR, MONDAY } from './fixtures.mjs';

const start = MONDAY + 8 * HOUR;
const end = start + 10 * HOUR;

function calculate(input, period, mode) {
  const plan = prepareAccountingContext({
    query: period,
    arrangements: input.arrangements,
    policies: input.policies,
  });
  const context = assignmentContext(plan, input.exceptions);
  if (mode === 'full') return calculateWork({ facts: input, query: period, context });
  return calculatePreparedWork(input, plan, context, false, mode === 'quantities');
}

function compareModes(input, period) {
  const full = calculate(input, period, 'full');
  assert.deepEqual(calculate(input, period, 'summary'), { ...full, entries: [] });
  assert.deepEqual(calculate(input, period, 'quantities'), {
    ...full,
    entries: [],
    issues: [],
    inputs: [],
  });
  return full;
}

test('one physical slice retains identical attribution across regular and overtime splits', () => {
  const input = facts(
    {
      assignments: [assignment('plan', start, end)],
      records: [
        record('actual', start, end, {
          activityId: 'opd',
          locationId: 'branch',
          classificationCodes: ['clinic', 'clinic', 'window'],
        }),
      ],
    },
    {
      dailyOvertime: { thresholdMinutes: 360 },
      periodOvertime: { thresholdMinutes: 240 },
      windows: [{ code: 'window', startMinute: 480, endMinute: 1080 }],
    },
  );
  const result = compareModes(input, query(start, end));
  const summary = result.summaries[0];
  assert.equal(summary.workedMs, 10 * HOUR);
  assert.equal(summary.regularMs, 4 * HOUR);
  assert.equal(summary.periodOvertimeMs, 2 * HOUR);
  assert.equal(summary.dailyOvertimeMs, 4 * HOUR);
  assert.deepEqual({ ...summary.byCode }, { clinic: 10 * HOUR, window: 10 * HOUR });
  assert.deepEqual({ ...summary.byActivity }, { opd: 10 * HOUR });
  assert.deepEqual({ ...summary.byLocation }, { branch: 10 * HOUR });
  assert.equal(result.entries.length, 3);
  for (const entry of result.entries) {
    assert.deepEqual(entry.codes, ['clinic', 'window']);
    assert.deepEqual(entry.sourceIds, ['actual']);
  }
});

test('quantity-only results agree with complete accounting for conflicting evidence and multiple engagements', async () => {
  const input = facts(
    {
      assignments: [
        assignment('a', start, end, { dutyId: 'duty', activityId: 'opd' }),
        assignment('b', end, end + HOUR, { dutyId: 'duty', activityId: 'opd' }),
        assignment('c', start + HOUR, end, { engagementId: 'other', activityId: 'admin' }),
        assignment('d', start + HOUR, end, { state: 'cancelled' }),
      ],
      records: [
        record('a', start, end, {
          assignmentId: 'a',
          dutyId: 'duty',
          activityId: 'opd',
          locationId: 'branch',
          breaks: [{ startMs: start + 2 * HOUR, endMs: start + 3 * HOUR, paid: true }],
          classificationCodes: ['clinic'],
        }),
        record('overlap', start + HOUR, start + 4 * HOUR, {
          activityId: 'opd',
          locationId: 'branch',
          classificationCodes: ['clinic', 'extra'],
          breaks: [{ startMs: start + 2 * HOUR, endMs: start + 3 * HOUR, paid: false }],
        }),
        record('standby', start, end, { kind: 'standby' }),
        record('other', start + HOUR, end, { engagementId: 'other', activityId: 'admin' }),
        record('incomplete', start, null),
        record('voided', start, end, { state: 'voided' }),
        record('roster-only', MONDAY + 24 * HOUR, MONDAY + 25 * HOUR, {
          rosterDate: '2026-12-07',
          timeZone: 'UTC',
          activityId: 'opd',
        }),
      ],
      exceptions: [
        exception('leave', start + 2 * HOUR, start + 3 * HOUR),
        exception('conflict', start + 2 * HOUR, start + 3 * HOUR, { code: 'other', paid: false }),
      ],
      events: [
        {
          ...entity('unmatched'),
          personId: 'event-only',
          engagementId: 'other',
          atMs: start,
          type: 'check-in',
          source: { system: 'clock', id: 'unmatched' },
        },
      ],
    },
    {
      dailyOvertime: { thresholdMinutes: 360 },
      periodOvertime: { thresholdMinutes: 240 },
      creditPaidBreaks: true,
    },
  );
  input.arrangements.push({
    ...input.arrangements[0],
    id: 'arr-other',
    engagementId: 'other',
  });
  const period = query(start, end, { personIds: ['person-a', 'event-only'] });
  const full = compareModes(input, period);
  assert.ok(full.issues.length > 0);
  assert.ok(full.personSummaries.some((row) => row.overlappingWorkedMs > 0));
  const shuffled = {
    ...input,
    assignments: [...input.assignments].reverse(),
    records: [...input.records].reverse(),
  };
  assert.deepEqual(compareModes(shuffled, period), full);
  const store = createMemoryStore();
  const changes = [];
  for (const [table, values] of Object.entries(input))
    for (const value of values) changes.push({ table, value, expectedRevision: null });
  await executeCommand(store, {
    scopeId: 'example',
    audit: { commandId: 'seed', actorId: 'manager', atMs: start },
    payloadKey: 'seed',
    changes,
    result: null,
  });
  const workforce = createWorkforce({ store, scopeId: 'example', actorId: 'manager' });
  const actual = await workforce.time.calculate(period);
  assert.deepEqual(actual, full);
  assert.deepEqual(await workforce.time.summarize(period), full.summaries);
  assert.deepEqual(await workforce.time.summarizePeople(period), full.personSummaries);
});

test('merged interval boundaries match an independent active-coverage oracle and retain snapshots', () => {
  const kinds = ['work', 'standby', 'break', 'expected', 'exception'];
  const names = ['work', 'standby', 'breaks', 'expected', 'exceptions'];
  let seed = 397;
  const next = (limit) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % limit;
  };
  for (let sample = 0; sample < 100; sample++) {
    const spans = [];
    for (let i = 0; i < 24; i++) {
      const startMs = next(25);
      const endMs = startMs + 1 + next(12);
      spans.push({
        startMs,
        endMs,
        kind: kinds[next(kinds.length)],
        source: record('r' + i, startMs, endMs),
      });
    }
    const cuts = [35, 1, 5, 5, 18, 9, 40];
    const boundaries = [
      ...new Set([...cuts, ...spans.flatMap((span) => [span.startMs, span.endMs])]),
    ].sort((a, b) => a - b);
    const expected = [];
    for (let i = 0; i < boundaries.length - 1; i++) {
      const startMs = boundaries[i],
        endMs = boundaries[i + 1];
      const slice = { startMs, endMs };
      let nonempty = false;
      for (let kind = 0; kind < kinds.length; kind++) {
        // Stable insertion order is ascending start and original input order.
        const active = spans
          .filter(
            (span) => span.kind === kinds[kind] && span.startMs <= startMs && span.endMs >= endMs,
          )
          .sort((a, b) => a.startMs - b.startMs);
        slice[names[kind]] = active;
        nonempty ||= active.length > 0;
      }
      if (nonempty) expected.push(slice);
    }
    assert.deepEqual([...sweepTime(spans, cuts)], expected);
    const active = [];
    for (const slice of sweepActiveTime(
      spans,
      [...cuts].sort((a, b) => a - b),
    )) {
      const snapshot = { startMs: slice.startMs, endMs: slice.endMs };
      for (const name of names) snapshot[name] = [...slice[name]];
      active.push(snapshot);
    }
    assert.deepEqual(active, expected);
  }
});

test('bounded core reads use the full store page allowance and continue beyond it', async () => {
  const base = createMemoryStore();
  const values = [];
  for (let i = 0; i < 10001; i++) values.push(assignment(String(i).padStart(5, '0'), start, end));
  await executeCommand(base, {
    scopeId: 'example',
    audit: { commandId: 'seed', actorId: 'manager', atMs: start },
    payloadKey: 'seed',
    changes: values.map((value) => ({ table: 'assignments', value, expectedRevision: null })),
    result: null,
  });
  const limits = [];
  const store = {
    ...base,
    async read(scopeId, queries) {
      for (const q of Object.values(queries)) limits.push(q.limit);
      return base.read(scopeId, queries);
    },
  };
  const session = new Session(
    { store, scopeId: 'example' },
    { commandId: 'read', actorId: 'manager' },
    start,
  );
  assert.deepEqual(await session.find('assignments', { personIds: ['person-a'] }), values);
  assert.deepEqual(limits, [10000, 10000]);
});
