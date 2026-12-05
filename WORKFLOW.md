# Build a workforce product

Start with one scope and the application's existing employee identities.
Do not create a second employee directory or reimplement the time engine.

## 1. Connect storage once

For a new durable integration, implement the generic WorkforceRowStore
and install the published row columns and index requirements. The library
does not prescribe physical class names or count. One collection can hold
all logical kinds; current rows, archived revisions and command receipts
can also be physically separated without changing the facade. See [STORAGE.md](STORAGE.md).

```ts
const workforce = createWorkforceFromRows({
  rows,
  scopeId: organizationId,
  actorId: authenticatedActorId,
  defaultTimeZone: 'Asia/Bangkok',
});
```

Bind an authenticated actor per operation or request. Use the application's
existing permissions and user IDs. Keep internal persistence rows inaccessible
to direct clients. The standard row helper supplies the optimistic command
lifecycle. An application requiring native atomic publication can implement
WorkforceStore instead. For initial UI development, createMemoryStore works
with createWorkforce; it is not durable.

## 2. Choose the screens and their sources

| Screen              | Reads                                                                                 | Writes                                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| People and settings | Existing people; arrangements, calendars, policies, activities                        | Effective-dated configuration as needed                                                                 |
| Roster editor       | assignments.find or query(include assignments)                                        | assignments.create/createMany, reschedule, copy, swap, cancel; patterns for recurrence                  |
| Roster publication  | constraints.check(source planned), constraints.checkPlanning, selected plan revisions | assignments.publish/publishMany                                                                         |
| Attendance desk     | query(include assignments, attendance, issues, summaries)                             | attendance.confirmAssignment for verified exact plans; attendance.record for observations; correct/void |
| Leave inbox         | exceptions.find; optional leaveBalances.balance                                       | exceptions.record or leaveBalances.request; exceptions.approve/reject/cancel                            |
| Review              | time.calculate; reviews.status                                                        | reviews.approve/approveMany, reopen and reapprove                                                       |
| Compensation        | Current approved reviewed intervals and quantities                                    | Application-owned rates and monetary operations                                                         |

Plan and actual records are different facts. A roster edit never rewrites
attendance. The host owns approval permissions, employee access, UI and
the policy choice.

## 3. Follow one shift through its lifecycle

Illustrative scheduled shift: 08:00–16:30 with a 30-minute unpaid break.

| State                                     | Planned active time | Actual worked time | Paid leave credit |
| ----------------------------------------- | ------------------: | -----------------: | ----------------: |
| Draft created                             |                 0 h |                0 h |               0 h |
| Published                                 |                 8 h |                0 h |               0 h |
| One-day paid leave requested and reserved |                 8 h |                0 h |               0 h |
| Leave approved                            |                 8 h |                0 h |               8 h |

Before approval, the scheduled time has unresolved attendance. A requested
leave reserves its explicit entitlement quantity but is not yet credited in
time accounting. Approval consumes that existing reservation and resolves
the planned work. Cancelling releases the entitlement and exposes the
unresolved plan again. A leave day is not a fixed number of worked hours.
For example, the same one-day charge on a 7.5-hour planned shift credits
7.5 hours.

Alternatively, when the employee worked the shift, confirm the exact
published revision only after verification, or record actual in/out times
and observed breaks. Use attendance.correct on the actual record's revision,
not another confirmation, to change a checkout.

## 4. Display checks and reconciliation separately

Use constraints.check for roster/attendance rules, with explicit limits.
Its findings report what was observed against those limits; they have no
severity or enforcement decision. A host decides whether each finding
prohibits publication, requires a supervisor decision or is simply displayed.
A check is not a concurrent write lock.

For roster feasibility, use constraints.checkPlanning with the proposed
period and full relevant person selection. Supply the application's
availability and qualification tags and optional staffing requirements.
Display distinct planned versus eligible headcount and staffing-shortfall
intervals. A demand requirement does not allocate staff: independently
satisfied requirements may still conflict with each other. Review the
overlap findings. The pure checkPlanning accepts an unsaved proposed roster
and complete relevant exceptions without writing anything.

time.calculate returns reconciliation issues. Its blocking issues prevent
ordinary time review, unlike the separate constraint findings. Use
groupWorkIssues(result.issues) to group repeated messages by person, code
and severity while retaining individual intervals, engagements and source
IDs. Configuration warnings are not extra attendance records.

Approve the exact displayed calculation, if desired (import the error, key
and grouping helpers from the package root):

```ts
async function approveDisplayed() {
  try {
    const review = await workforce.reviews.approve({
      commandId,
      id: reviewId,
      query,
      expectedInputKey: calculationInputKey(displayed),
    });
    return { ok: true, review };
  } catch (error) {
    if (!(error instanceof WorkforceReviewError)) throw error;
    // Render this structured result; do not automatically retry or acknowledge.
    return {
      ok: false,
      code: error.code,
      message: error.message,
      inputKey: error.inputKey,
      issues: groupWorkIssues(error.issues),
    };
  }
}
```

Reconciliation rejection includes the current issues and calculation key.
A deliberate acknowledgement must refer to that exact key, with a reason;
never automatically acknowledge every problem. The key guard checks the
calculation actually read by approval, not a scope-wide lock. Evidence may
change during or after publication; check status for freshness.
A review is not a payroll authorization.

Single approval rejects NO_WORK_FACTS; bulk approval skips that target.
An applicable arrangement with zero recorded hours is still a legitimate
zero-quantity result, consistent with bulk approval.

## 5. Preserve action identity and revisions

Every mutation receives a stable commandId, the idempotency key for that
operation. This is separate from the record ID. Generate it once at the
application action boundary (not on every HTTP retry). Persist the exact input while
the outcome is uncertain, including across client/server restart if needed.
Resend that same command and input after WRITE_INTERRUPTED or a lost response.
An optimistic prefix may already have applied. A completed retry returns
the original result, not the latest revision. Reusing a saved command key
for a different operation, input or effective actor is a conflict. Do not
build a new command
from partly changed records and call that recovery.

Carry expectedRevision from the record displayed in the UI (new records
start at revision 1). For
confirmAssignment, use expectedAssignmentRevision from the published plan.
An attendance assignmentRevision identifies the historical plan linked by
that observation; it is not the actual record's revision. On a genuine
REVISION_CONFLICT reload and show the change before making a new decision.
Do not overwrite another user's changes by silently taking a fresh revision.
The optional expectedInputKey serves the analogous purpose for an approved
calculation, which can depend on many records. For an interrupted command,
also inspect WorkforceCommandError.confirmedWrites
and totalWrites: even a conflict can occur after earlier writes. Distinguish
command replay from an explicitly authorized new correction.

## 6. Start with only the policy needed

- Attendance only: no policy/arrangement required; worked hours are
  unclassified, not invented statutory regular hours.
- Fixed hours: dailyOvertime: { thresholdMinutes: 480 }, optionally
  periodOvertime: { thresholdMinutes: 2400 } for a weekly limit.
- Flexible weekly hours: optional weeklyTargetMinutes on the arrangement;
  a period rule only if the organization actually has an overtime limit.
- Scheduled-hours overtime: dailyOvertime: { thresholdMinutes: 'planned' };
  an empty plan means zero threshold, so use deliberately.

These examples describe accounting choices, not legal defaults. Add
category selection, derived codes, leave entitlements or explicit work/rest
checks only where required. Rates, employee identity and authorization stay
with the host.

Run the installed examples before wiring the UI:

```sh
node node_modules/@workforceonce/core/examples/quickstart.mjs
node node_modules/@workforceonce/core/examples/product-workflow.mjs
```

The product-workflow example exercises a draft, explicit constraint finding,
exact publication retry, tracked leave on that shift, blocked and stale review
errors, and cancellation/attendance/reapproval.

Use the storage conformance suite for the exact durable provider. Then test
real end-to-end workflows, restart/retry, authorization and native indexes
in your application. Do not infer production readiness from the memory demo.

## 7. Connect compensation

WorkforceOnce supplies time facts and classifications, not monetary
entitlements or rates. Choose the input for the actual compensation rule.

| Compensation basis         | Workforce evidence                                                                                 |
| -------------------------- | -------------------------------------------------------------------------------------------------- |
| Hourly worked time         | workedMs, or work entries for specific activities/locations/intervals                              |
| Planned-hour guarantee     | plannedWorkMs; published assignment revisions for exact eligible intervals                         |
| On-call allowance          | plannedStandbyMs or standbyMs and the applicable standby evidence                                  |
| Per-duty allowance         | plannedDutyCount, attendedDutyCount or workedDutyCount, chosen deliberately                        |
| Overtime and premiums      | overtime classes, overtimeByCategory, overtimeByTier, derived codes, day kind and detailed entries |
| Paid time off              | paidLeaveMs, paidAbsenceMs, creditedBreakMs, exception reason and explicit entry paid status       |
| Entitlement administration | leaveBalances; leave days or minutes are not automatically payable hours                           |

Begin with reviews.status(reviewId). Verify the scope, person/engagement
and exact requested period, approved state, freshness, and the suitability
of the saved evidence for the pay rule. An acknowledgement records
unresolved evidence, not complete payroll eligibility. Do not treat
unclassified time as regular time merely because a review is approved.
The compensation workflow decides what it accepts; an automatic pipeline
should normally reject unresolved/acknowledged results and any classification
missing for its chosen rule.

Use the saved snapshot, not a new mix of current quantities. Entries retain
physical kind, time class, day kind, codes, tier, policy revision, source
IDs, activity/location IDs, quantityMs and creditedMs. For a combined
classification (for example nighttime overtime at a particular location),
select the corresponding entries rather than multiplying or adding
independent summary dimensions. Codes, activities and locations can overlap;
when an exact pairing among overlapping source records matters, resolve the
specific source IDs against the snapshot input revisions. The entries contain
the reconciled observed/exception/break/standby intervals, not a separate
planned-interval ledger. Obtain exact planned intervals from the referenced
published assignment revisions, remove their planned breaks, clip to the
period and union them. Historical facts remain accessible through resource
history. Reject missing or changed relevant current evidence when preparing
a new current statement.

Duty counts measure logical planned or positively attended/worked duties,
not proof that every scheduled segment was completed. Per-activity duty
counts may overlap. Use the source duty/assignment identities and recorded
evidence when a monetary rule requires completion, another attribution
dimension or an explicit exception. Across distinct engagements, contractual
quantities are independent; use person-level physical unions where the rule
requires elapsed person time. Standby can coexist with active work.
Do not blindly sum labels, premiums, credit and physical duration.

Persist the review ID, revision and input key with the resulting statement,
alongside the selected basis, units, source/rate identities and compensation
rule version. The snapshot remains historical; a later correction makes
it stale but does not rewrite a finalized financial result. A freshness
check is an observed check, not a transaction spanning both systems.
Use the host's explicit regeneration/adjustment lifecycle rather than
silently rewriting financial history. Currency, salary proration, rate
selection, premium stacking, legal policy and payment belong to the host.
