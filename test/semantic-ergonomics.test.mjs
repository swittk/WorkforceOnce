import test from 'node:test';
import assert from 'node:assert/strict';
import {
  calculateWork,
  requiredContext,
  createWorkforce,
  createMemoryStore,
} from '../dist/index.js';
import { calculatePreparedWork } from '../dist/accounting.js';
import { prepareAccountingContext, assignmentContext } from '../dist/accounting-context.js';
import { facts, assignment, record, exception, query, HOUR, MONDAY } from './fixtures.mjs';

const start = MONDAY + 8 * HOUR;
const end = start + 9 * HOUR;
const lunch = { startMs: start + 4 * HOUR, endMs: start + 5 * HOUR, paid: true };
const day = query(MONDAY, MONDAY + 24 * HOUR);

function calculate(input, period = day) {
  const plan = prepareAccountingContext({
    query: period,
    arrangements: input.arrangements,
    policies: input.policies,
  });
  const context = assignmentContext(plan, input.exceptions);
  const full = calculateWork({ facts: input, query: period, context });
  assert.deepEqual(calculatePreparedWork(input, plan, context, false), { ...full, entries: [] });
  assert.deepEqual(calculatePreparedWork(input, plan, context, false, true), {
    ...full,
    entries: [],
    issues: [],
    inputs: [],
  });
  for (const summary of full.summaries) {
    assert.equal(
      summary.creditedMs,
      summary.workedMs + summary.creditedBreakMs + summary.paidLeaveMs + summary.paidAbsenceMs,
    );
    assert.equal(
      summary.workedMs,
      summary.regularMs +
        summary.dailyOvertimeMs +
        summary.periodOvertimeMs +
        summary.unclassifiedMs,
    );
    assert.ok(summary.paidBreakMs + summary.disputedBreakMs <= summary.breakMs);
    let credit = 0;
    for (const entry of full.entries)
      if (entry.personId === summary.personId && entry.engagementId === summary.engagementId)
        credit += entry.creditedMs;
    assert.equal(credit, summary.creditedMs);
  }
  return full;
}

test('paid breaks receive credit by default, even before policy setup; explicit exclusion preserves paid evidence', async () => {
  const w = createWorkforce({ store: createMemoryStore(), scopeId: 'example', actorId: 'manager' });
  const actual = await w.attendance.record({
    commandId: 'record',
    id: 'actual',
    personId: 'person-a',
    startMs: start,
    endMs: end,
    breaks: [lunch],
  });
  assert.equal(actual.breaks[0].paid, true);
  const initial = await w.time.calculate(day);
  let s = initial.summaries[0];
  assert.equal(s.workedMs, 8 * HOUR);
  assert.equal(s.unclassifiedMs, 8 * HOUR);
  assert.equal(s.creditedBreakMs, HOUR);
  assert.equal(s.creditedMs, 9 * HOUR);
  assert.ok(initial.entries.filter((e) => e.kind === 'work').every((e) => e.paid === null));
  const policy = await w.policies.create({
    commandId: 'policy',
    id: 'policy',
    dailyOvertime: { thresholdMinutes: 480 },
    periodOvertime: { thresholdMinutes: 480 },
  });
  assert.equal(policy.creditPaidBreaks, true);
  await w.arrangements.create({
    commandId: 'arrangement',
    id: 'arrangement',
    personId: 'person-a',
    effectiveFrom: '2026-12-07',
    policyId: policy.id,
  });
  s = (await w.time.summarize(day))[0];
  assert.equal(s.regularMs, 8 * HOUR);
  assert.equal(s.dailyOvertimeMs + s.periodOvertimeMs, 0);
  assert.equal(s.creditedMs, 9 * HOUR);
  await w.policies.revise({
    commandId: 'opt-out',
    id: policy.id,
    expectedRevision: policy.revision,
    value: {
      dailyOvertime: { thresholdMinutes: 480 },
      periodOvertime: { thresholdMinutes: 480 },
      weekStartsOn: 1,
      creditPaidBreaks: false,
      latenessToleranceMinutes: 0,
      windows: [],
    },
    reason: 'Exclude paid breaks from this contractual credit total',
  });
  s = (await w.time.summarize(day))[0];
  assert.equal(s.paidBreakMs, HOUR);
  assert.equal(s.creditedBreakMs, 0);
  assert.equal(s.creditedMs, 8 * HOUR);
  assert.equal(s.workedMs, 8 * HOUR);
});

test('one interval cannot receive both paid-break and paid-leave or absence credit', () => {
  for (const type of ['leave', 'absence']) {
    const input = facts({
      records: [record('actual', start, end, { breaks: [lunch] })],
      exceptions: [exception('time-off', lunch.startMs, lunch.endMs, { type, paid: true })],
    });
    const full = calculate(input);
    const s = full.summaries[0];
    assert.equal(s.workedMs, 8 * HOUR);
    assert.equal(s.paidBreakMs, HOUR);
    assert.equal(s.creditedBreakMs, 0);
    assert.equal(s.creditedMs, 9 * HOUR);
    assert.equal(s.paidLeaveMs, type === 'leave' ? HOUR : 0);
    assert.equal(s.paidAbsenceMs, type === 'absence' ? HOUR : 0);
    assert.equal(full.entries.find((e) => e.kind === 'break').paid, true);
    assert.equal(full.entries.find((e) => e.kind === 'break').creditedMs, 0);
    assert.equal(full.entries.find((e) => e.kind === type).creditedMs, HOUR);
  }
});

test('disputed paid-break evidence is neither agreed paid nor credited', () => {
  const input = facts({
    records: [
      record('paid', start, end, { breaks: [lunch] }),
      record('unpaid', start, end, { breaks: [{ ...lunch, paid: false }] }),
    ],
  });
  const full = calculate(input);
  const s = full.summaries[0];
  assert.equal(s.workedMs, 8 * HOUR);
  assert.equal(s.breakMs, HOUR);
  assert.equal(s.paidBreakMs, 0);
  assert.equal(s.disputedBreakMs, HOUR);
  assert.equal(s.creditedBreakMs, 0);
  assert.equal(s.creditedMs, 8 * HOUR);
  const pause = full.entries.find((e) => e.kind === 'break');
  assert.equal(pause.paid, null);
  assert.equal(pause.creditedMs, 0);
  assert.deepEqual(pause.sourceIds, ['paid', 'unpaid']);
  assert.ok(
    full.issues.some((i) => i.code === 'break-treatment-conflict' && i.severity === 'blocking'),
  );
});

test('planned standby and attended duties include standby without inflating active work or counting a duty twice', () => {
  const standby = { kind: 'standby', dutyId: 'on-call', activityId: 'on-call' };
  const active = { dutyId: 'on-call', activityId: 'activation' };
  const second = { kind: 'standby', dutyId: 'other-call', activityId: 'on-call' };
  const otherOwner = { kind: 'standby', engagementId: 'engagement-b', dutyId: 'other-engagement' };
  const pause = { ...lunch, paid: false };
  const input = facts({
    assignments: [
      assignment('a', start, end, { ...standby, breaks: [pause] }),
      assignment('activation', start + 2 * HOUR, start + 3 * HOUR, active),
      assignment('b', end - HOUR, end + HOUR, second),
      assignment('other', end, end + 2 * HOUR, otherOwner),
      assignment('draft', start, end, { ...second, state: 'draft' }),
    ],
    records: [
      record('a', start, end, { ...standby, breaks: [pause] }),
      record('activation', start + 2 * HOUR, start + 3 * HOUR, active),
      record('b', end - HOUR, end + HOUR, second),
      record('other', end, end + 2 * HOUR, otherOwner),
      record('unfinished', start, null, { kind: 'standby', dutyId: 'unfinished' }),
      record('voided', start, end, { kind: 'standby', dutyId: 'voided', state: 'voided' }),
    ],
  });
  input.arrangements.push({ ...input.arrangements[0], id: 'arr-b', engagementId: 'engagement-b' });
  const full = calculate(input);
  const s = full.summaries[0];
  assert.equal(s.plannedWorkMs, HOUR);
  assert.equal(s.plannedStandbyMs, 9 * HOUR);
  assert.equal(s.standbyMs, 9 * HOUR);
  assert.equal(s.workedMs, HOUR);
  assert.equal(s.creditedMs, HOUR);
  assert.equal(s.assignmentCount, 3);
  assert.equal(s.plannedDutyCount, 2);
  assert.equal(s.attendedDutyCount, 2);
  assert.equal(s.workedDutyCount, 1);
  assert.deepEqual({ ...s.attendedDutiesByActivity }, { 'on-call': 2, activation: 1 });
  assert.deepEqual({ ...s.workedDutiesByActivity }, { activation: 1 });
  assert.equal(full.personSummaries[0].plannedStandbyMs, 10 * HOUR);
  assert.equal(full.personSummaries[0].standbyMs, 10 * HOUR);
  assert.equal(full.personSummaries[0].workedMs, HOUR);
  assert.ok(full.entries.filter((e) => e.kind === 'standby').every((e) => e.paid === null));
  assert.equal(
    calculate(input, { ...day, engagementIds: ['engagement-b'] }).personSummaries[0]
      .plannedStandbyMs,
    2 * HOUR,
  );
});

test('weekly target is optional reporting metadata, not an overtime threshold or schedule mode', () => {
  const input = facts(
    {
      assignments: [assignment('plan', start, end)],
    },
    {},
    { weeklyTargetMinutes: 2400 },
  );
  const full = calculate(input);
  assert.equal(full.summaries[0].weeklyTargetMinutes, 2400);
  assert.equal(full.summaries[0].plannedWorkMs, 9 * HOUR);
  assert.equal(full.summaries[0].unexplainedMs, 9 * HOUR);
  const noSchedule = calculate(facts({}, {}, { weeklyTargetMinutes: 2400 }));
  assert.equal(noSchedule.summaries[0].weeklyTargetMinutes, 2400);
  assert.equal(noSchedule.summaries[0].plannedWorkMs, 0);
  assert.equal(noSchedule.summaries[0].unexplainedMs, 0);
  assert.ok(!noSchedule.issues.some((i) => i.code === 'unexplained-attendance'));
});

test('facade requires an explicit paid choice for leave or absence, with payment treatment independent of type', async () => {
  const w = createWorkforce({ store: createMemoryStore(), scopeId: 'example', actorId: 'manager' });
  const base = {
    personId: 'person-a',
    period: { kind: 'interval', startMs: start, endMs: start + HOUR },
  };
  await assert.rejects(
    w.exceptions.record({ ...base, commandId: 'missing', id: 'missing', type: 'leave' }),
    (error) => error.code === 'INVALID_RECORD',
  );
  const absence = await w.exceptions.record({
    ...base,
    commandId: 'absence',
    id: 'absence',
    type: 'absence',
    paid: true,
  });
  assert.equal(absence.state, 'approved');
  assert.equal(absence.paid, true);
  const leave = await w.exceptions.record({
    ...base,
    commandId: 'leave',
    id: 'leave',
    type: 'leave',
    paid: false,
    period: { kind: 'interval', startMs: start + HOUR, endMs: start + 2 * HOUR },
  });
  assert.equal(leave.state, 'requested');
  assert.equal((await w.time.summarize(day))[0].unpaidLeaveMs, 0);
  await w.exceptions.approve({
    commandId: 'approve',
    id: leave.id,
    expectedRevision: leave.revision,
    reason: 'Authorized',
  });
  const s = (await w.time.summarize(day))[0];
  assert.equal(s.absenceMs, HOUR);
  assert.equal(s.paidAbsenceMs, HOUR);
  assert.equal(s.unpaidLeaveMs, HOUR);
  assert.equal(s.creditedMs, HOUR);
});
