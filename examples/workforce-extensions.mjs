import { createWorkforce, createMemoryStore } from '../dist/index.js';

// All values are illustrative contractual settings, not statutory defaults.
const w = createWorkforce({
  store: createMemoryStore(),
  scopeId: 'example',
  actorId: 'manager',
  defaultTimeZone: 'UTC',
  defaultAssignmentState: 'published',
});
const HOUR = 3_600_000,
  DAY = 24 * HOUR,
  begin = Date.parse('2026-12-07T00:00:00Z');
const policy = await w.policies.create({
  commandId: 'policy',
  id: 'policy',
  dailyOvertime: { thresholdMinutes: 480 },
  derivedTimeCodes: [
    {
      code: 'extended-ot',
      select: { timeClass: 'overtime' },
      afterMinutes: 360,
      period: { kind: 'week' },
    },
  ],
});
await w.arrangements.create({
  commandId: 'arrange',
  id: 'arrange',
  personId: 'staff',
  effectiveFrom: '2026-12-07',
  policyId: policy.id,
});
const plans = [],
  actual = [];
for (let d = 0; d < 5; d++) {
  const startMs = begin + d * DAY + 8 * HOUR;
  plans.push({ id: 'plan-' + d, personId: 'staff', startMs, endMs: startMs + 8 * HOUR });
  actual.push({ id: 'actual-' + d, personId: 'staff', startMs, endMs: startMs + 10 * HOUR });
}
await w.assignments.createMany({ commandId: 'plans', values: plans });
await w.attendance.recordMany({ commandId: 'actual', values: actual });
const query = { personIds: ['staff'], startMs: begin, endMs: begin + 7 * DAY };
const totals = (await w.time.summarize(query))[0];
if (totals.overtimeMs !== 10 * HOUR || totals.byDerivedCode['extended-ot'] !== 4 * HOUR)
  throw new Error('Unexpected derived overtime label.');
const planned = await w.constraints.check({
  ...query,
  source: 'planned',
  rules: { maximumDailyWorkMinutes: 540 },
});
const observed = await w.constraints.check({
  ...query,
  source: 'actual',
  rules: { maximumDailyWorkMinutes: 540 },
});
if (planned.findings.length !== 0 || observed.findings.length !== 5)
  throw new Error('Expected a violation on each observed ten-hour day.');
const account = await w.leaveBalances.create({
  commandId: 'account',
  id: 'annual',
  personId: 'staff',
  code: 'annual-leave',
  unit: 'days',
});
const granted = await w.leaveBalances.grant({
  commandId: 'grant',
  id: account.id,
  expectedRevision: account.revision,
  grant: { id: '2027', quantity: 15, availableFrom: '2027-01-01', expiresOn: '2028-01-01' },
  reason: 'Annual entitlement',
});
const { exception } = await w.leaveBalances.request({
  commandId: 'request',
  accountId: account.id,
  expectedRevision: granted.revision,
  requestId: 'vacation',
  quantity: 1.5,
  paid: true,
  period: { kind: 'dates', startDate: '2027-02-01', endDate: '2027-02-03' },
});
const approved = await w.exceptions.approve({
  commandId: 'approve',
  id: exception.id,
  expectedRevision: exception.revision,
  reason: 'Approved',
});
const balance = await w.leaveBalances.balance({ id: account.id, date: '2027-02-01' });
if (balance.availableQuantity !== 13.5 || balance.approvedQuantity !== 1.5)
  throw new Error('Unexpected leave balance.');
await w.exceptions.cancel({
  commandId: 'cancel',
  id: approved.id,
  expectedRevision: approved.revision,
  reason: 'Cancelled',
});
if (
  (await w.leaveBalances.balance({ id: account.id, date: '2027-02-01' })).availableQuantity !== 15
)
  throw new Error('Cancellation did not release entitlement.');
console.log({
  overtimeHours: totals.overtimeMs / HOUR,
  extendedOvertimeHours: totals.byDerivedCode['extended-ot'] / HOUR,
  actualConstraintViolations: observed.findings.length,
  remainingLeaveDays: balance.availableQuantity,
});
