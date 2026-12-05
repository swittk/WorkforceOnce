import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateWork,
  requiredContext,
  createWorkforce,
  createMemoryStore,
  executeCommand,
} from '../dist/index.js';
import { assignment, record, facts, query, HOUR, MONDAY } from './fixtures.mjs';

const start = MONDAY + 8 * HOUR;
const hour = (n) => start + n * HOUR;
const selected = query(start, hour(8));
const ownerB = { engagementId: 'engagement-b' };
const ownerC = { engagementId: 'engagement-c' };
const plan = (id, from, to, extra = {}) => assignment(id, hour(from), hour(to), extra);
const actual = (id, from, to, extra = {}) => record(id, hour(from), hour(to), extra);
function calculate(input, q = selected) {
  return calculateWork({
    facts: input,
    query: q,
    context: requiredContext({
      query: q,
      arrangements: input.arrangements,
      policies: input.policies,
      exceptions: input.exceptions,
    }),
  });
}
function configured(extra = {}) {
  const input = facts(extra, { dailyOvertime: { thresholdMinutes: 180 } });
  input.policies.push({
    ...input.policies[0],
    id: 'policy-b',
    dailyOvertime: { thresholdMinutes: 120 },
  });
  input.arrangements.push({
    ...input.arrangements[0],
    id: 'arrangement-b',
    ...ownerB,
    policyId: 'policy-b',
  });
  return input;
}
function overlapsOf(result) {
  return result.issues.filter((issue) => issue.code.startsWith('cross-engagement-'));
}
async function setup(input, guarantee = 'optimistic') {
  const store = createMemoryStore({ guarantee });
  const changes = [];
  for (const table of Object.keys(input))
    for (const value of input[table]) changes.push({ table, value, expectedRevision: null });
  await executeCommand(store, {
    scopeId: 'example',
    audit: { commandId: 'seed', actorId: 'manager', atMs: start },
    payloadKey: 'seed',
    changes,
    result: null,
  });
  return createWorkforce({ store, scopeId: 'example', actorId: 'manager', clock: () => start });
}

test('same person across engagements: physical union and overlap duration, independent overtime and attribution', () => {
  const input = configured({
    assignments: [
      plan('plan-a', 0, 4, { activityId: 'opd' }),
      plan('plan-b', 2, 6, { ...ownerB, activityId: 'admin' }),
    ],
    records: [
      actual('work-a', 0, 4, { activityId: 'opd' }),
      actual('work-b', 2, 6, { ...ownerB, activityId: 'admin' }),
      actual('same-engagement', 1, 3, { activityId: 'consult' }),
    ],
  });
  const result = calculate(input);
  assert.equal(result.summaries.length, 2);
  assert.equal(result.summaries[0].workedMs, 4 * HOUR);
  assert.equal(result.summaries[0].dailyOvertimeMs, HOUR);
  assert.equal(result.summaries[0].byActivity.opd, 4 * HOUR);
  assert.equal(result.summaries[0].byActivity.consult, 2 * HOUR);
  assert.equal(result.summaries[1].workedMs, 4 * HOUR);
  assert.equal(result.summaries[1].dailyOvertimeMs, 2 * HOUR);
  assert.deepEqual(result.personSummaries, [
    {
      personId: 'person-a',
      engagementIds: ['engagement-a', 'engagement-b'],
      plannedWorkMs: 6 * HOUR,
      plannedStandbyMs: 0,
      workedMs: 6 * HOUR,
      standbyMs: 0,
      overlappingPlannedWorkMs: 2 * HOUR,
      overlappingWorkedMs: 2 * HOUR,
    },
  ]);
  const warnings = overlapsOf(result);
  assert.ok(warnings.length >= 2);
  assert.ok(
    warnings.every(
      (issue) =>
        issue.severity === 'warning' &&
        issue.engagementId === undefined &&
        issue.personId === 'person-a',
    ),
  );
  const planned = warnings.find((issue) => issue.code === 'cross-engagement-plan-overlap');
  assert.deepEqual(planned.sourceIds, ['plan-a', 'plan-b']);
  assert.deepEqual(planned.interval, { startMs: hour(2), endMs: hour(4) });
  const actualWarnings = warnings.filter((issue) => issue.code === 'cross-engagement-work-overlap');
  assert.deepEqual(actualWarnings[0].sourceIds, ['same-engagement', 'work-a', 'work-b']);
  assert.equal(actualWarnings[0].interval.startMs, hour(2));
  assert.equal(actualWarnings.at(-1).interval.endMs, hour(4));
});

test('cross-engagement union excludes breaks, drafts, voided and incomplete attendance; standby stays independent', () => {
  const input = configured({
    assignments: [
      plan('plan-a', 0, 5, { breaks: [{ startMs: hour(2), endMs: hour(3), paid: false }] }),
      plan('plan-b', 2, 4, ownerB),
      plan('draft', 0, 8, { ...ownerB, state: 'draft' }),
      plan('cancelled', 0, 8, { ...ownerB, state: 'cancelled' }),
      plan('standby-plan', 0, 8, { ...ownerB, kind: 'standby' }),
    ],
    records: [
      actual('work-a', 0, 5, { breaks: [{ startMs: hour(2), endMs: hour(3), paid: true }] }),
      actual('work-b', 2, 4, ownerB),
      actual('voided', 0, 8, { ...ownerB, state: 'voided' }),
      actual('incomplete', 0, 8, { ...ownerB, endMs: null }),
      actual('pending-break', 0, 8, { ...ownerB, pendingBreak: { startMs: hour(3), paid: false } }),
      actual('standby-a', 1, 4, { kind: 'standby' }),
      actual('standby-b', 3, 6, { ...ownerB, kind: 'standby' }),
    ],
  });
  const result = calculate(input);
  const physical = result.personSummaries[0];
  assert.equal(physical.plannedWorkMs, 5 * HOUR);
  assert.equal(physical.workedMs, 5 * HOUR);
  assert.equal(physical.standbyMs, 5 * HOUR);
  assert.equal(physical.overlappingPlannedWorkMs, HOUR);
  assert.equal(physical.overlappingWorkedMs, HOUR);
  assert.ok(
    overlapsOf(result).every(
      (issue) => issue.interval.startMs === hour(3) && issue.interval.endMs === hour(4),
    ),
  );
  assert.ok(
    overlapsOf(result).every((issue) =>
      issue.sourceIds.every(
        (id) => id === 'plan-a' || id === 'plan-b' || id === 'work-a' || id === 'work-b',
      ),
    ),
  );
  assert.ok(result.issues.some((issue) => issue.code === 'incomplete-attendance'));
});

test('triple concurrency counts overlap once, clips to requested period, and does not count adjacent intervals', () => {
  const input = configured({
    records: [
      actual('a', 0, 4),
      actual('b', 1, 5, ownerB),
      actual('c', 2, 3, ownerC),
      actual('adjacent', 5, 6, ownerC),
    ],
  });
  const result = calculate(input, query(hour(2), hour(6)));
  assert.equal(result.personSummaries[0].workedMs, 4 * HOUR);
  assert.equal(result.personSummaries[0].overlappingWorkedMs, 2 * HOUR);
  const warnings = overlapsOf(result);
  assert.equal(warnings[0].interval.startMs, hour(2));
  assert.equal(warnings.at(-1).interval.endMs, hour(4));
  assert.deepEqual(warnings[0].sourceIds, ['a', 'b', 'c']);
  assert.ok(warnings.every((issue) => !issue.sourceIds.includes('adjacent')));
  // History used to classify a counting week must not leak into the report's physical quantities.
  const weekly = facts(
    { records: [actual('a', 0, 4), actual('b', 1, 5, ownerB)] },
    { periodOvertime: { thresholdMinutes: 60 } },
  );
  const clipped = calculate(weekly, query(hour(6), hour(8)));
  assert.equal(clipped.personSummaries[0].workedMs, 0);
  assert.equal(overlapsOf(clipped).length, 0);
});

test('selected engagement filter and different people preserve scope; empty queries remain empty', () => {
  const input = configured({
    records: [
      actual('a', 0, 4),
      actual('b', 2, 6, ownerB),
      actual('other', 1, 5, { personId: 'person-b', ...ownerB }),
    ],
  });
  const all = calculate(input, query(start, hour(8), { personIds: ['person-b', 'person-a'] }));
  assert.deepEqual(
    all.personSummaries.map((row) => [row.personId, row.workedMs, row.overlappingWorkedMs]),
    [
      ['person-a', 6 * HOUR, 2 * HOUR],
      ['person-b', 4 * HOUR, 0],
    ],
  );
  const only = calculate(input, query(start, hour(8), { engagementIds: ['engagement-b'] }));
  assert.deepEqual(only.personSummaries, [
    {
      personId: 'person-a',
      engagementIds: ['engagement-b'],
      plannedWorkMs: 0,
      plannedStandbyMs: 0,
      workedMs: 4 * HOUR,
      standbyMs: 0,
      overlappingPlannedWorkMs: 0,
      overlappingWorkedMs: 0,
    },
  ]);
  assert.equal(overlapsOf(only).length, 0);
  assert.deepEqual(calculate(input, query(start, hour(8), { personIds: [] })).personSummaries, []);
});

test('store and pure paths have identical person quantities, including summary-only and composed queries', async () => {
  const input = configured({
    assignments: [
      plan('plan-a', 0, 4, { locationId: 'branch-a' }),
      plan('plan-b', 2, 6, { ...ownerB, locationId: 'branch-b' }),
    ],
    records: [
      actual('work-a', 0, 4, { locationId: 'branch-a' }),
      actual('work-b', 2, 6, { ...ownerB, locationId: 'branch-b' }),
    ],
  });
  const w = await setup(input);
  const direct = calculate(input);
  const detailed = await w.time.calculate(selected);
  assert.deepEqual(detailed, direct);
  assert.deepEqual(await w.time.summarizePeople(selected), direct.personSummaries);
  assert.deepEqual(await w.time.summarize(selected), direct.summaries);
  const composed = await w.query({
    ...selected,
    include: ['assignments', 'personSummaries', 'issues'],
    rawFilters: { locationIds: ['branch-a'] },
  });
  assert.equal(composed.assignments.length, 1);
  assert.deepEqual(composed.personSummaries, direct.personSummaries);
  assert.deepEqual(composed.issues, direct.issues);
  assert.equal(composed.entries, undefined);
  assert.equal(composed.summaries, undefined);
  const normal = await w.query(selected);
  assert.deepEqual(normal.personSummaries, direct.personSummaries);
});

test('overlap is advisory on combined approval; engagement reviews preserve independent inputs and freshness', async () => {
  const input = configured({
    assignments: [plan('plan-a', 0, 4), plan('plan-b', 2, 6, ownerB)],
    records: [actual('work-a', 0, 4), actual('work-b', 2, 6, ownerB)],
  });
  const w = await setup(input, 'atomic');
  const combined = await w.reviews.approve({
    commandId: 'combined',
    id: 'combined',
    query: selected,
  });
  assert.equal(combined.snapshot.personSummaries[0].workedMs, 6 * HOUR);
  assert.ok(overlapsOf(combined.snapshot).length);
  const bulk = await w.reviews.approveMany({
    commandId: 'separate',
    startMs: selected.startMs,
    endMs: selected.endMs,
    values: [
      { id: 'a', personId: 'person-a', engagementId: 'engagement-a' },
      { id: 'b', personId: 'person-a', engagementId: 'engagement-b' },
    ],
  });
  assert.equal(bulk.approved.length, 2);
  for (const review of bulk.approved) {
    assert.equal(review.snapshot.personSummaries[0].workedMs, 4 * HOUR);
    assert.equal(overlapsOf(review.snapshot).length, 0);
    assert.equal((await w.reviews.status(review.id)).stale, false);
  }
  await w.attendance.correct({
    commandId: 'correct',
    id: 'work-b',
    expectedRevision: 1,
    value: { endMs: hour(7) },
    reason: 'Observed later checkout',
  });
  assert.equal((await w.reviews.status('a')).stale, false);
  assert.equal((await w.reviews.status('b')).stale, true);
  assert.equal((await w.reviews.status('combined')).stale, true);
  assert.deepEqual(await w.reviews.get('combined'), combined);
});
