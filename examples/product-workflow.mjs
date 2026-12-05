import {
  createWorkforce,
  createMemoryStore,
  calculationInputKey,
  WorkforceReviewError,
  groupWorkIssues,
} from '../dist/index.js';

// A small operator workflow with one planned shift and one leave account.
// In an application, generate action command IDs once and keep the exact
// submitted command durably until its outcome is known.
const w = createWorkforce({
  store: createMemoryStore(),
  scopeId: 'workspace',
  actorId: 'manager',
  defaultTimeZone: 'Asia/Bangkok',
});
const HOUR = 3600000;
const startMs = Date.parse('2026-12-07T08:00:00+07:00');
const query = {
  personIds: ['staff'],
  startMs: Date.parse('2026-12-07T00:00:00+07:00'),
  endMs: Date.parse('2026-12-08T00:00:00+07:00'),
};
const draft = await w.assignments.create({
  commandId: 'create-shift',
  id: 'shift',
  personId: 'staff',
  startMs,
  endMs: startMs + 8 * HOUR,
  breaks: [{ startMs: startMs + 4 * HOUR, endMs: startMs + 4.5 * HOUR, paid: false }],
});
const draftView = await w.query({ ...query, include: ['assignments', 'summaries'] });
if (draftView.assignments[0].state !== 'draft' || draftView.summaries.length !== 0)
  throw new Error('A draft is visible, but is not yet expected work.');

const check = await w.constraints.check({
  ...query,
  source: 'planned',
  rules: { maximumDailyWorkMinutes: 420 },
});
console.log('Roster findings:', check.findings);
// This illustrative product allows a manager to proceed; a different
// product may prohibit publication. The library makes no such decision.
const publish = { commandId: 'publish-shift', id: draft.id, expectedRevision: draft.revision };
const published = await w.assignments.publish(publish);
// An exact retry is safe even though the original expected revision is old.
const recovered = await w.assignments.publish(publish);
if (recovered.revision !== published.revision) throw new Error('Retry changed the result.');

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
  grant: { id: '2026', quantity: 3, availableFrom: '2026-01-01', expiresOn: '2027-01-01' },
  reason: 'Allocation',
});
const { exception } = await w.leaveBalances.request({
  commandId: 'leave',
  accountId: account.id,
  expectedRevision: granted.revision,
  requestId: 'holiday',
  quantity: 1,
  paid: true,
  period: { kind: 'dates', startDate: '2026-12-07', endDate: '2026-12-08' },
});
const pending = await w.leaveBalances.balance({ id: account.id, date: '2026-12-07' });
if (pending.availableQuantity !== 2 || pending.reservedQuantity !== 1)
  throw new Error('Expected one reserved day.');

const displayed = await w.time.calculate(query);
if (displayed.summaries[0].unexplainedMs !== 7.5 * HOUR || displayed.summaries[0].paidLeaveMs !== 0)
  throw new Error('Requested leave is not approved time evidence.');
try {
  await w.reviews.approve({
    commandId: 'review-before-leave',
    id: 'review',
    query,
    expectedInputKey: calculationInputKey(displayed),
  });
  throw new Error('Unresolved published work must block ordinary approval.');
} catch (error) {
  if (!(error instanceof WorkforceReviewError) || error.code !== 'REVIEW_BLOCKED') throw error;
  console.log('Resolve these issue groups:', groupWorkIssues(error.issues));
}

const leave = await w.exceptions.approve({
  commandId: 'approve-leave',
  id: exception.id,
  expectedRevision: exception.revision,
  reason: 'Approved leave',
});
const current = await w.time.calculate(query);
if (current.summaries[0].paidLeaveMs !== 7.5 * HOUR)
  throw new Error('Credit follows scheduled active hours.');
try {
  await w.reviews.approve({
    commandId: 'old-displayed-key',
    id: 'review',
    query,
    expectedInputKey: calculationInputKey(displayed),
  });
  throw new Error('Old displayed calculation cannot be approved.');
} catch (error) {
  if (!(error instanceof WorkforceReviewError) || error.code !== 'REVISION_CONFLICT') throw error;
  // Return this to the screen and ask the operator to review the new result.
  console.log('Displayed calculation changed.');
}
const review = await w.reviews.approve({
  commandId: 'approve-review',
  id: 'review',
  query,
  expectedInputKey: calculationInputKey(current),
});
const balance = await w.leaveBalances.balance({ id: account.id, date: '2026-12-07' });
if (balance.availableQuantity !== 2 || balance.approvedQuantity !== 1)
  throw new Error('Approval debited twice.');

// The employee instead worked; cancel the leave, then record the observed
// attendance. A saved review remains historical, and becomes stale.
await w.exceptions.cancel({
  commandId: 'cancel-leave',
  id: leave.id,
  expectedRevision: leave.revision,
  reason: 'Employee worked',
});
await w.attendance.confirmAssignment({
  commandId: 'confirm',
  assignmentId: published.id,
  expectedAssignmentRevision: published.revision,
});
const changed = await w.reviews.status(review.id);
if (
  !changed.stale ||
  changed.review.snapshot.summaries[0].paidLeaveMs !== 7.5 * HOUR ||
  changed.current.summaries[0].workedMs !== 7.5 * HOUR
)
  throw new Error('Review provenance lost.');
const reopened = await w.reviews.reopen({
  commandId: 'reopen',
  id: review.id,
  expectedRevision: review.revision,
  reason: 'Corrected attendance',
});
const fresh = await w.reviews.approve({
  commandId: 'reapprove',
  id: review.id,
  expectedRevision: reopened.revision,
  query,
  expectedInputKey: changed.currentInputKey,
});
if ((await w.reviews.status(fresh.id)).stale) throw new Error('Expected current review.');
console.log({
  leaveDaysAvailable: (await w.leaveBalances.balance({ id: account.id, date: '2026-12-07' }))
    .availableQuantity,
  approvedWorkedHours: fresh.snapshot.summaries[0].workedMs / HOUR,
  reviewRevision: fresh.revision,
});
