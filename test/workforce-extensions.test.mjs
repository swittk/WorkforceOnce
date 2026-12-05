import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createWorkforce,
  createMemoryStore,
  calculateWork,
  requiredContext,
  checkWorkConstraints,
  requiredConstraintContext,
  localDayInterval,
} from '../dist/index.js';
import { calculatePreparedWork } from '../dist/accounting.js';
import { prepareAccountingContext, assignmentContext } from '../dist/accounting-context.js';
import { facts, record, assignment, query, MONDAY, HOUR, DAY, MINUTE } from './fixtures.mjs';

const start = MONDAY + 8 * HOUR;
const day = query(MONDAY, MONDAY + DAY);
const week = query(MONDAY, MONDAY + 7 * DAY);
function run(input, selected = week) {
  const plan = prepareAccountingContext({
    query: selected,
    arrangements: input.arrangements,
    policies: input.policies,
  });
  const context = assignmentContext(plan, input.exceptions);
  const full = calculateWork({ facts: input, query: selected, context });
  assert.deepEqual(calculatePreparedWork(input, plan, context, false), { ...full, entries: [] });
  assert.deepEqual(calculatePreparedWork(input, plan, context, false, true), {
    ...full,
    entries: [],
    issues: [],
    inputs: [],
  });
  for (const s of full.summaries) {
    const tags = Object.create(null);
    for (const e of full.entries)
      if (e.personId === s.personId && e.engagementId === s.engagementId)
        for (const code of e.derivedCodes ?? []) tags[code] = (tags[code] ?? 0) + e.quantityMs;
    assert.deepEqual(s.byDerivedCode ?? {}, Object.keys(tags).length ? tags : {});
    assert.equal(s.workedMs, s.regularMs + s.unclassifiedMs + s.workedOvertimeMs);
    assert.equal(s.overtimeMs, s.dailyOvertimeMs + s.periodOvertimeMs + s.designatedOvertimeMs);
  }
  return full;
}

test('secondary weekly overtime tags cross daily tiers without changing primary overtime', () => {
  const records = [];
  for (let d = 0; d < 5; d++)
    records.push(record('work-' + d, start + d * DAY, start + d * DAY + 10 * HOUR));
  const input = facts(
    { records },
    {
      dailyOvertime: {
        thresholdMinutes: 480,
        tiers: [{ code: 'first-two', upToMinutes: 120 }, { code: 'rest' }],
      },
      derivedTimeCodes: [
        {
          code: 'weekly-extra',
          select: { timeClass: 'overtime' },
          afterMinutes: 360,
          period: { kind: 'week' },
        },
        {
          code: 'weekly-first',
          select: { timeClass: 'overtime', overtimeTiers: ['first-two'] },
          afterMinutes: 300,
          period: { kind: 'week' },
        },
      ],
    },
  );
  const full = run(input),
    s = full.summaries[0];
  assert.equal(s.workedMs, 50 * HOUR);
  assert.equal(s.dailyOvertimeMs, 10 * HOUR);
  assert.equal(s.overtimeByTier['first-two'], 10 * HOUR);
  assert.deepEqual({ ...s.byDerivedCode }, { 'weekly-first': 5 * HOUR, 'weekly-extra': 4 * HOUR });
  const last = run(input, query(MONDAY + 4 * DAY, MONDAY + 5 * DAY));
  assert.equal(last.summaries[0].byDerivedCode['weekly-extra'], 2 * HOUR);
  assert.deepEqual(last.context, { startMs: MONDAY, endMs: MONDAY + 7 * DAY });
  const wednesday = full.entries.filter(
    (e) =>
      e.startMs >= start + 2 * DAY &&
      e.startMs < start + 3 * DAY &&
      e.timeClass === 'daily-overtime',
  );
  assert.equal(wednesday.length, 2);
  assert.equal(wednesday[0].quantityMs, HOUR);
  assert.deepEqual(wednesday[1].derivedCodes, ['weekly-first']);
});

test('month tags on weekly overtime load the upstream partial-week context across month boundary', () => {
  const jan = Date.parse('2027-01-01T00:00:00Z'),
    dec = Date.parse('2026-12-28T00:00:00Z');
  const input = facts(
    {
      records: [
        record('before-month', dec + 8 * HOUR, dec + 16 * HOUR),
        record('friday', jan + 8 * HOUR, jan + 12 * HOUR),
        record('saturday', jan + DAY + 8 * HOUR, jan + DAY + 12 * HOUR),
      ],
    },
    {
      periodOvertime: { thresholdMinutes: 480 },
      derivedTimeCodes: [
        {
          code: 'month-extra',
          select: { timeClass: 'overtime' },
          afterMinutes: 180,
          period: { kind: 'month' },
        },
      ],
    },
  );
  const result = run(input, query(jan + DAY, jan + 2 * DAY));
  assert.equal(result.context.startMs, dec);
  assert.equal(result.context.endMs, Date.parse('2027-02-01T00:00:00Z'));
  assert.equal(result.summaries[0].periodOvertimeMs, 4 * HOUR);
  assert.equal(result.summaries[0].byDerivedCode['month-extra'], 4 * HOUR);
});

test('derived category/day selection retains independent physical views and never feeds labels back', () => {
  const input = facts(
    {
      records: [
        record('work', start, start + 8 * HOUR, { classificationCodes: ['night'] }),
        record('standby', start, start + 8 * HOUR, { kind: 'standby' }),
      ],
    },
    {
      dailyOvertime: { thresholdMinutes: 360 },
      derivedTimeCodes: [
        {
          code: 'first',
          select: { timeClass: 'overtime', categories: [{ category: 'work', codes: ['night'] }] },
        },
        { code: 'not-recursive', select: { categories: [{ category: 'work', codes: ['first'] }] } },
        { code: 'only-standby', select: { categories: [{ category: 'standby' }] } },
      ],
    },
  );
  const s = run(input, day).summaries[0];
  assert.equal(s.standbyMs, 8 * HOUR);
  assert.equal(s.workedMs, 8 * HOUR);
  assert.deepEqual({ ...s.byDerivedCode }, { first: 2 * HOUR });
});

test('derived rule change inside a cumulative period blocks approval', () => {
  const input = facts(
    {},
    {
      dailyOvertime: { thresholdMinutes: 0 },
      derivedTimeCodes: [
        {
          code: 'extra',
          select: { timeClass: 'overtime' },
          afterMinutes: 60,
          period: { kind: 'week' },
        },
      ],
    },
  );
  const old = input.arrangements[0];
  input.policies.push({
    ...input.policies[0],
    id: 'p2',
    derivedTimeCodes: [
      {
        code: 'extra',
        select: { timeClass: 'overtime' },
        afterMinutes: 120,
        period: { kind: 'week' },
      },
    ],
  });
  input.arrangements = [
    { ...old, effectiveTo: '2026-12-10' },
    { ...old, id: 'next', effectiveFrom: '2026-12-10', policyId: 'p2' },
  ];
  assert.ok(
    run(input, day).issues.some(
      (i) => i.code === 'derived-policy-conflict' && i.severity === 'blocking',
    ),
  );
});

test('late earlier overtime changes derived label and stales an approved partial review', async () => {
  const w = createWorkforce({ scopeId: 'test', actorId: 'manager', store: createMemoryStore() });
  await w.policies.create({
    commandId: 'policy',
    id: 'p',
    dailyOvertime: { thresholdMinutes: 0 },
    derivedTimeCodes: [
      {
        code: 'extra',
        select: { timeClass: 'overtime' },
        afterMinutes: 120,
        period: { kind: 'week' },
      },
    ],
  });
  await w.arrangements.create({
    commandId: 'arrange',
    id: 'a',
    personId: 'person-a',
    effectiveFrom: '2026-12-07',
    policyId: 'p',
  });
  await w.attendance.record({
    commandId: 'later',
    id: 'later',
    personId: 'person-a',
    startMs: start + DAY,
    endMs: start + DAY + 2 * HOUR,
  });
  const selected = query(MONDAY + DAY, MONDAY + 2 * DAY);
  const review = await w.reviews.approve({ commandId: 'review', id: 'r', query: selected });
  assert.equal(review.snapshot.summaries[0].byDerivedCode, undefined);
  await w.attendance.record({
    commandId: 'earlier',
    id: 'earlier',
    personId: 'person-a',
    startMs: start,
    endMs: start + 2 * HOUR,
  });
  const status = await w.reviews.status('r');
  assert.equal(status.stale, true);
  assert.equal(status.current.summaries[0].byDerivedCode.extra, 2 * HOUR);
});

function constraints(input, extra = {}) {
  const base = { ...day, source: 'planned', timeZone: 'UTC', rules: {}, ...extra };
  return checkWorkConstraints({
    ...base,
    context: requiredConstraintContext(base),
    assignments: input,
  });
}

test('daily and period limits use physical union across engagements; planned drafts are included', () => {
  const input = [
    assignment('a', start, start + 8 * HOUR),
    assignment('b', start + 4 * HOUR, start + 10 * HOUR, { engagementId: 'other', state: 'draft' }),
    assignment('cancelled', start, start + 23 * HOUR, { state: 'cancelled' }),
  ];
  const result = constraints(input, {
    rules: { maximumDailyWorkMinutes: 540, maximumPeriodWork: { minutes: 540 } },
  });
  for (const code of ['maximum-daily-work', 'maximum-period-work']) {
    const issue = result.findings.find((x) => x.code === code);
    assert.equal(issue.observedMs, 10 * HOUR);
    assert.equal(issue.limitMs, 9 * HOUR);
  }
  assert.equal(
    constraints(input, { scope: 'engagement', rules: { maximumDailyWorkMinutes: 540 } }).findings
      .length,
    0,
  );
  assert.equal(
    constraints(input, { includeDrafts: false, rules: { maximumDailyWorkMinutes: 540 } }).findings
      .length,
    0,
  );
});

test('minimum rest detects zero-gap distinct duties and prior-day rest but not split duty parts', () => {
  const input = [
    assignment('prev', start - 8 * HOUR, start - HOUR),
    assignment('a', start, start + 4 * HOUR, { dutyId: 'split' }),
    assignment('b', start + 5 * HOUR, start + 8 * HOUR, { dutyId: 'split' }),
    assignment('c', start + 8 * HOUR, start + 9 * HOUR),
  ];
  const result = constraints(input, { rules: { minimumRestMinutes: 660 } });
  const rest = result.findings.filter((x) => x.code === 'minimum-rest');
  assert.deepEqual(
    rest.map((x) => x.observedMs),
    [HOUR, 0],
  );
});

test('consecutive physical days include preceding context and standby only when selected', () => {
  const input = [];
  for (let d = -6; d <= 0; d++)
    input.push(assignment('a' + d, start + d * DAY, start + d * DAY + HOUR));
  const result = constraints(input, { rules: { maximumConsecutiveWorkDays: 6 } });
  assert.equal(result.findings.find((x) => x.code === 'maximum-consecutive-days').observedDays, 7);
  input[3] = { ...input[3], kind: 'standby' };
  assert.equal(constraints(input, { rules: { maximumConsecutiveWorkDays: 6 } }).findings.length, 0);
  assert.ok(
    constraints(input, { rules: { maximumConsecutiveWorkDays: 6, includeStandby: true } }).findings
      .length,
  );
});

test('minimum break uses complete split duties, unioned work and qualifying gaps', () => {
  const input = [
    assignment('first', start, start + 4 * HOUR, { dutyId: 'split' }),
    assignment('second', start + 4 * HOUR + 15 * MINUTE, start + 8 * HOUR + 15 * MINUTE, {
      dutyId: 'split',
    }),
  ];
  const rules = { minimumBreak: { afterWorkMinutes: 360, breakMinutes: 30 } };
  let result = constraints(input, { rules });
  assert.equal(result.findings[0].code, 'minimum-break');
  assert.equal(result.findings[0].observedMs, 8 * HOUR);
  assert.equal(result.findings[0].interval.startMs, start + 6 * HOUR + 15 * MINUTE);
  input[1] = {
    ...input[1],
    startMs: start + 4 * HOUR + 30 * MINUTE,
    endMs: start + 8 * HOUR + 30 * MINUTE,
  };
  assert.equal(constraints(input, { rules }).findings.length, 0);
  // A separate overlapping work record fills the break.
  input.push(assignment('extra', start + 4 * HOUR, start + 4 * HOUR + 30 * MINUTE));
  result = constraints(input, { rules });
  assert.ok(result.findings.some((x) => x.code === 'minimum-break' && x.observedMs === 8.5 * HOUR));
});

test('constraint facade retrieves all logical duty segments beyond the report using identity selectors', async () => {
  const w = createWorkforce({ scopeId: 'test', actorId: 'manager', store: createMemoryStore() });
  await w.assignments.createMany({
    commandId: 'plans',
    values: [
      {
        id: 'first',
        personId: 'person-a',
        startMs: MONDAY - 4 * HOUR,
        endMs: MONDAY - 15 * MINUTE,
        dutyId: 'split',
      },
      {
        id: 'second',
        personId: 'person-a',
        startMs: MONDAY,
        endMs: MONDAY + 4 * HOUR,
        dutyId: 'split',
      },
    ],
  });
  const selected = query(MONDAY, MONDAY + DAY);
  const result = await w.constraints.check({
    ...selected,
    source: 'planned',
    rules: { minimumBreak: { afterWorkMinutes: 360, breakMinutes: 30 } },
  });
  assert.equal(result.context.startMs, MONDAY - 4 * HOUR);
  assert.equal(result.findings[0].observedMs, 7.75 * HOUR);
  assert.deepEqual(
    result.inputs.map((x) => x.id),
    ['first', 'second'],
  );
  const related = await w.assignments.find({ dutyIds: ['split'], personIds: ['person-a'] });
  assert.equal(related.items.length, 2);
});

test('actual check reports open attendance and uses local physical DST hours', () => {
  const zone = 'America/New_York',
    range = localDayInterval('2026-03-08', zone);
  const input = {
    ...range,
    personIds: ['person-a'],
    source: 'actual',
    timeZone: zone,
    rules: { maximumDailyWorkMinutes: 22 * 60 },
  };
  const result = checkWorkConstraints({
    ...input,
    context: requiredConstraintContext(input),
    records: [
      record('closed', range.startMs, range.endMs),
      record('open', range.startMs + HOUR, null),
    ],
  });
  assert.equal(result.complete, false);
  assert.ok(result.findings.some((x) => x.code === 'incomplete-constraint-attendance'));
  assert.equal(result.findings.find((x) => x.code === 'maximum-daily-work').observedMs, 23 * HOUR);
});

async function ledger(guarantee = 'optimistic', store = createMemoryStore({ guarantee })) {
  const w = createWorkforce({ scopeId: 'test', actorId: 'manager', store, defaultTimeZone: 'UTC' });
  let a = await w.leaveBalances.create({
    commandId: 'account',
    id: 'annual',
    personId: 'person-a',
    code: 'annual',
    unit: 'days',
  });
  a = await w.leaveBalances.grant({
    commandId: 'grant',
    id: a.id,
    expectedRevision: a.revision,
    grant: { id: '2026', quantity: 15, availableFrom: '2026-01-01', expiresOn: '2027-01-01' },
    reason: 'Annual allocation',
  });
  return { w, a, store };
}
const leavePeriod = { kind: 'dates', startDate: '2026-12-07', endDate: '2026-12-08' };
const balanceDate = { id: 'annual', date: '2026-12-07' };
function request(account, requestId, quantity = 1, period = leavePeriod) {
  return {
    commandId: 'request-' + requestId,
    accountId: account.id,
    expectedRevision: account.revision,
    requestId,
    quantity,
    paid: true,
    period,
  };
}

for (const guarantee of ['optimistic', 'atomic']) {
  test(
    guarantee + ': grant, reserve, approve, cancel, reject and exact replay preserve capacity',
    async () => {
      const { w, a } = await ledger(guarantee);
      const command = request(a, 'first', 5);
      const first = await w.leaveBalances.request(command);
      assert.equal(first.exception.state, 'requested');
      assert.equal(first.exception.code, 'annual');
      let b = await w.leaveBalances.balance(balanceDate);
      assert.equal(b.availableQuantity, 10);
      assert.equal(b.reservedQuantity, 5);
      assert.equal(b.approvedQuantity, 0);
      const approved = await w.exceptions.approve({
        commandId: 'approve',
        id: first.exception.id,
        expectedRevision: 1,
        reason: 'Approved',
      });
      b = await w.leaveBalances.balance(balanceDate);
      assert.equal(b.reservedQuantity, 0);
      assert.equal(b.approvedQuantity, 5);
      assert.equal(b.availableQuantity, 10);
      const second = await w.leaveBalances.request(request(first.account, 'second', 2));
      await w.exceptions.reject({
        commandId: 'reject',
        id: second.exception.id,
        expectedRevision: 1,
        reason: 'Rejected',
      });
      assert.equal((await w.leaveBalances.balance(balanceDate)).availableQuantity, 10);
      await w.exceptions.cancel({
        commandId: 'cancel',
        id: approved.id,
        expectedRevision: approved.revision,
        reason: 'Cancelled',
      });
      assert.equal((await w.leaveBalances.balance(balanceDate)).availableQuantity, 15);
      assert.deepEqual(await w.leaveBalances.request(command), first);
      assert.equal((await w.leaveBalances.history(a.id)).length, 4);
    },
  );

  test(guarantee + ': competing requests cannot over-reserve one revision', async () => {
    const { w, a } = await ledger(guarantee);
    const result = await Promise.allSettled([
      w.leaveBalances.request(request(a, 'a', 10)),
      w.leaveBalances.request(request(a, 'b', 10)),
    ]);
    assert.equal(result.filter((x) => x.status === 'fulfilled').length, 1);
    const failure = result.find((x) => x.status === 'rejected');
    assert.equal(failure.reason.code, 'REVISION_CONFLICT');
    const b = await w.leaveBalances.balance(balanceDate);
    assert.equal(b.availableQuantity, 5);
    assert.equal(b.reservedQuantity, 10);
  });
}

test('dated accrual clamps monthly anchors and supports expiry, capped carry-forward and fractional quantities', async () => {
  const { w, a } = await ledger();
  const first = await w.leaveBalances.request({ ...request(a, 'used', 5), state: 'approved' });
  const next = await w.leaveBalances.carryForward({
    commandId: 'carry',
    id: a.id,
    expectedRevision: first.account.revision,
    sourceGrantId: '2026',
    grantId: 'carry',
    availableFrom: '2027-01-01',
    expiresOn: '2027-04-01',
    maximumQuantity: 3.5,
    reason: 'Capped carry-forward',
  });
  const accrued = await w.leaveBalances.accrue({
    commandId: 'accrual',
    id: a.id,
    expectedRevision: next.revision,
    scheduleId: 'monthly',
    quantity: 1.25,
    startDate: '2027-01-31',
    frequency: 'monthly',
    occurrences: 3,
    expiresOn: '2028-01-01',
    reason: 'Earned leave',
  });
  assert.deepEqual(
    accrued.grants.slice(2).map((x) => x.availableFrom),
    ['2027-01-31', '2027-02-28', '2027-03-31'],
  );
  let b = await w.leaveBalances.balance({ id: a.id, date: '2027-01-01' });
  assert.equal(b.availableQuantity, 3.5);
  assert.equal(b.expiredQuantity, 6.5);
  assert.equal(b.futureQuantity, 3.75);
  const future = await w.leaveBalances.request(
    request(accrued, 'future', 1.5, {
      kind: 'dates',
      startDate: '2027-02-15',
      endDate: '2027-02-16',
    }),
  );
  assert.equal(future.account.reservations.at(-1).allocations[0].grantId, 'carry');
  b = await w.leaveBalances.balance({ id: a.id, date: '2027-03-01' });
  assert.equal(b.availableQuantity, 4.5); // 2 carry + 2.5 earned
  assert.equal(b.reservedQuantity, 1.5);
  assert.equal(b.approvedQuantity, 5);
  assert.equal(
    (await w.leaveBalances.balance({ id: a.id, date: '2027-04-01' })).availableQuantity,
    3.75,
  );
});

test('leave amount and date coverage are explicit, with no silent conversion or overdraft', async () => {
  const { w, a } = await ledger();
  await assert.rejects(w.leaveBalances.request(request(a, 'too-much', 16)), {
    code: 'INSUFFICIENT_LEAVE_BALANCE',
  });
  await assert.rejects(
    w.leaveBalances.request(
      request(a, 'across', 1, { kind: 'dates', startDate: '2026-12-31', endDate: '2027-01-02' }),
    ),
    { code: 'INSUFFICIENT_LEAVE_BALANCE' },
  );
  await assert.rejects(w.leaveBalances.request(request(a, 'fraction', 0.0000001)), {
    code: 'INVALID_RECORD',
  });
  const first = await w.leaveBalances.request(request(a, 'used', 5));
  await assert.rejects(
    w.leaveBalances.adjust({
      commandId: 'adjust',
      id: a.id,
      expectedRevision: first.account.revision,
      grantId: '2026',
      quantity: 4,
      reason: 'Invalid reduction',
    }),
    { code: 'INSUFFICIENT_LEAVE_BALANCE' },
  );
  assert.equal((await w.leaveBalances.balance(balanceDate)).availableQuantity, 10);
});

test('optimistic lost acknowledgement between reservation and exception is conservative and recoverable', async () => {
  const base = createMemoryStore();
  let armed = false;
  const store = {
    ...base,
    async write(scope, audit, change) {
      if (armed && change.table === 'exceptions') {
        armed = false;
        throw new Error('simulated interruption before leave publication');
      }
      return base.write(scope, audit, change);
    },
  };
  const { w, a } = await ledger('optimistic', store);
  const command = request(a, 'interrupted', 10);
  armed = true;
  await assert.rejects(w.leaveBalances.request(command), { code: 'WRITE_INTERRUPTED' });
  let b = await w.leaveBalances.balance(balanceDate);
  assert.equal(b.availableQuantity, 5);
  assert.equal(b.pendingPublicationQuantity, 10);
  await assert.rejects(
    w.leaveBalances.request(request(await w.leaveBalances.get(a.id), 'overspend', 6)),
    { code: 'INSUFFICIENT_LEAVE_BALANCE' },
  );
  const result = await w.leaveBalances.request(command);
  b = await w.leaveBalances.balance(balanceDate);
  assert.equal(b.availableQuantity, 5);
  assert.equal(b.pendingPublicationQuantity, 0);
  assert.equal(result.exception.state, 'requested');
  assert.equal((await w.exceptions.find()).items.length, 1);
});
