# API

createWorkforce({ store, scopeId, actorId?, defaultTimeZone?, defaultEngagementId?, defaultAssignmentState?, clock? })
returns the Workforce facade. createWorkforceFromRows({ rows, ...options })
constructs the standard generic optimistic store and returns that same
facade. The provider chooses its physical storage layout.

The scope identifies an application workspace or tenant. People use external
IDs. An engagement is an independent working relationship for separate
contractual time accounting; most people use one default engagement.
An arrangement is its effective-dated configuration, not a work assignment.

## Mutation identity and concurrency

| Field                      | What to supply                                                                           |
| -------------------------- | ---------------------------------------------------------------------------------------- |
| id                         | Stable record identity. Not a command identity.                                          |
| commandId                  | A new identity for each new intended mutation, unique within the scope across resources. |
| expectedRevision           | The revision of the record the operator read before deciding to change it.               |
| expectedAssignmentRevision | The exact published plan revision being confirmed as observed attendance.                |
| expectedInputKey           | Optional identity of the time calculation the operator reviewed before approval.         |

Bind the authenticated actor to the facade, or supply actorId on the
mutation. A command cannot override a different bound actor. Retry a
prepared or completed command with the same operation, authored input
and effective actor. The saved plan resumes or the exact original result
returns, even if the record has subsequently changed. A reused prepared or
completed command key with different input rejects IDEMPOTENCY_CONFLICT.
A new decision needs a new commandId. Preserve uncertain commands durably;
do not silently rebuild a partially applied batch.

New records start at revision 1. Revisions increase on changes; mutations
check the expected revision before publishing changes. A stale revision
or incompatible state rejects the new action. Reload, show the current
value and ask the operator to decide again; do not automatically replace
expectedRevision and retry. Corrections take a nonempty reason.
For a linked attendance record, assignmentRevision is the retained plan
revision (also an optional check when recording against a plan), not
the attendance record's own revision. On reapproval, expectedRevision
refers to the reopened review record and expectedInputKey to the displayed
calculation. Neither is a database-wide lock.

The supplied store chooses its write guarantee. Optimistic persistence is
the default; an atomic store advertises guarantee: 'atomic' and publishes the
same command plan transactionally. See [STORAGE.md](STORAGE.md). The facade
and all calculation semantics are identical. Both guarantee modes use ordinary
indexed reads.

## Resources

| Resource                                      | Operations                                                                                                            |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| activities, calendars, policies, arrangements | create, createMany, revise, get, find, history                                                                        |
| patterns                                      | create, createMany, revise, preview, materialize, get, find, history                                                  |
| assignments                                   | create, createMany, createFromActivity, publish, publishMany, reschedule, copy, swap, cancel, get, find, history      |
| events                                        | record, recordMany, get, find, history                                                                                |
| attendance                                    | record, recordMany, import, confirmAssignment, confirmAssignments, correct, void, reconcileEvents, get, find, history |
| exceptions                                    | record, approve, reject, cancel, get, find, history                                                                   |
| time                                          | calculate, summarize, summarizePeople, entries                                                                        |
| reviews                                       | approve, approveMany, reopen, status, get, find, history                                                              |
| query                                         | Load selected roster, attendance, exception and calculation views                                                     |
| constraints                                   | check, checkPlanning                                                                                                  |
| leaveBalances                                 | create, grant, accrue, adjust, carryForward, request, balance, get, find, history                                     |

Definitions and policies use explicit full values on revision. Creation defaults
are normalized to the canonical persisted shape. Policy and calendar references
on arrangements are optional; configure them progressively.

## Subject and date defaults

For assignments, patterns, unlinked attendance, clock events and exceptions,
an omitted engagement is inferred from the one applicable arrangement at the
instant or authored date. If none applies, use the configured defaultEngagementId
(or the per-person engagement ID "default"). Multiple applicable engagements
require an explicit choice. An explicit engagement remains usable without a
configured arrangement.

Resolve omitted time zones from the applicable arrangement, then defaultTimeZone,
then UTC. Persist resolved values rather than depend on the runtime's local zone.
An omitted rosterDate on direct creation means the local start date. Copy and
reschedule preserve the original roster-date offset relative to the local start
date unless explicitly overridden.

## Definitions and policies

WorkActivityDefinition names a work category. Active work and standby are
distinct physical kinds. Direct assignments inherit work kind and classification codes when omitted.
Create an assignment using explicit instants, or createFromActivity using an
activity definition with default local segments and an authored date. Segment
offsets are explicit; no overnight interval is guessed from reversed clocks.

Classification codes are caller-defined labels such as training or night.
Policy clock windows can add labels to physical time. They do not set a wage,
legal entitlement or payroll category. Regular, daily-overtime, period-overtime, designated-overtime and
unclassified are separate calculated time classes.

Each effective arrangement can reference a calendar and policy, and
optionally specify weeklyTargetMinutes. This is the contractual weekly
target, not an overtime threshold or a schedule-generation rule. Published
active assignments always establish expected work, whether or not a weekly
target exists. An unscheduled flexible worker can have a weekly target
without fabricated daily absences.

Effective date ranges are half-open. Arrangements for the same person and
engagement cannot overlap. Different engagements calculate separately.

## Planning

Assignments default to the facade's defaultAssignmentState (otherwise draft),
active work, no breaks and no labels unless inherited from the activity.
Publishing makes them expected work. Reschedule requires new start/end instants,
expected revision and reason; roster date and time zone are optional. Unless supplied, breaks move by the start-time difference and
must still fit. Attendance is unchanged.

Copy takes explicit new instants and creates a draft with a new identity,
independent of recurrence/import provenance. Copy to a different person resolves
that person's engagement rather than borrowing the original one. Swap exchanges
two assignments' person/engagement owners through a resumable command. In optimistic mode a failed second write does not roll back the first. An atomic store rolls back the entire command.

```ts
const plan = await workforce.assignments.create({
  commandId,
  id,
  personId,
  startMs,
  endMs,
});
const duties = await workforce.assignments.createFromActivity({
  commandId: templateCommandId,
  personId,
  activityId,
  date: '2026-12-07',
});
await workforce.assignments.publishMany({
  commandId: publishCommandId,
  values: [{ id: plan.id, expectedRevision: plan.revision }],
});
```

createFromActivity returns the concrete physical assignments (one per segment);
their shared dutyId identifies the logical occurrence. The optional root id
defaults to a stable command-derived identity. Bulk create and publication use
batched identity/arrangement lookups. Optimistic stores write the records in
order; atomic stores publish the same plan together. Retry an interrupted
command using the same input and command ID.

Patterns define an original anchor date, daily/weekly cadence, optional interval
(default one), weekdays, local segments, exclusions and replacement overrides.
Segments and classification codes can be inherited from the referenced activity;
exclusions and overrides default empty and disambiguation defaults reject.
Segment start/end day offsets are relative to the roster date. untilDate is
exclusive. Overrides replace only recurrence-selected dates; additional ad hoc
work is an explicit assignment.

Preview returns proposed assignments for a bounded physical interval.
Materialize requires the pattern revision and stores them. Occurrence identity
depends on pattern ID, roster date and segment index. Repeated materialization
preserves existing assignments, including cancelled ones. Revising a pattern
does not rewrite materialized work.

Resolve authored local clocks with:

```ts
resolveLocalDateTime({
  date: '2026-11-02',
  minute: 8 * 60,
  timeZone: 'Asia/Bangkok',
  disambiguation: 'reject',
});
```

Gap/fold choices are explicit. Report day boundaries use the earliest valid
start of the local date. Physical elapsed time determines duration.

## Evidence and exceptions

attendance.record accepts manual intervals, including unfinished records with
endMs omitted or null. An open record stays unresolved. Supply a person for ad
hoc work, or assignmentId to infer the linked person, engagement, activity,
location, roster date, time zone, classification codes and duty identity. The
library pins the assignment revision; an explicitly supplied revision must match.
Actual breaks are never inferred from a plan when recording observed work.
attendance.confirmAssignment explicitly creates actual attendance by copying a published assignment and its exact revision. An assignment has one confirmation; correct
that record deliberately when actual attendance differs.

events.record ingests an immutable event with an external source identity.
An identical reimport is a no-op; changed content under the same source
identity conflicts. Reconciliation selects event IDs for one person/engagement
and derives work/break records. Include the check-in and every previously used
event when adding a later check-out. Invalid sequences retain blocking issues;
no end time is guessed.

Correct accepts a partial value patch with a revision and reason, preserving
unspecified fields and original evidence references. Explicit null detaches
optional assignment/activity/location/duty links or clears a pending break.
A newly attached assignment is validated and pinned. A preserved historical
assignment link does not repin when the plan changes. confirmAssignments accepts
assignmentId and expectedAssignmentRevision for each selected plan; the record
id can be omitted for a deterministic confirmation identity. Automated event reconciliation cannot overwrite
a deliberately corrected or voided record.

Leave represents authorized time off and defaults to requested; an
authorized host may explicitly record an already approved exception.
Absence records nonattendance and defaults to approved. Both require an
explicit paid boolean, independent of type; a reason code defaults to
the type. Date-based periods can infer their zone. Approval makes leave
eligible for accounting; approved exceptions can be cancelled with a reason.
Date-based exceptions resolve against scheduled active work, not a 24-hour
credit. Use an explicit interval when there is no applicable planned work.
This API does not track balances, accrual, carryover or salary percentages.

## Calculation and review

```ts
const query = { personIds: ['person-a'], startMs, endMs };
const calculation = await workforce.time.calculate(query);
// entries, summaries, issues, context and input references

const approved = await workforce.reviews.approve({
  commandId: 'approve-001',
  actorId: 'supervisor',
  id: 'review-001',
  query,
});
const status = await workforce.reviews.status(approved.id);
// review preserves the saved result; current is recomputed; stale compares inputs.
```

The facade reads complete applicable local days and counting periods, then reports the requested
interval. Standalone calculateWork accepts an explicit complete fact set and
context; use requiredContext with arrangements and policies to find the accounting fetch window, fetch overlapping exceptions, then supply those exceptions to requiredContext to include the full planned-work evidence for date-based exceptions. Fetch assignments over the expanded window, but attendance only over the accounting window. An incomplete declared context is rejected. A wider supplied envelope does not alter the per-engagement calculation.

Review approval optionally accepts expectedInputKey from
calculationInputKey(displayedCalculation). It rejects a changed calculation
rather than silently approving unseen evidence. Bulk targets accept their
own expectedInputKey from the corresponding individual engagement query.
An exact completed-command retry still returns its original saved result.
status includes currentInputKey alongside the current calculation.

WorkforceReviewError extends WorkforceError and carries code, message,
inputKey and issues for reconciliation-blocked, changed-calculation or
empty-target approval rejections. No separate calculation is needed to
display the rejection's evidence. A stale expected review record revision
is a record transition error, distinct from the displayed calculation key.
Acknowledgement requires the exact inputKey and a reason.
Single approval rejects NO_WORK_FACTS; bulk approval skips such a target.
An applicable arrangement is sufficient for a legitimate zero-hour review.
For the complete operator workflow see [WORKFLOW.md](WORKFLOW.md).

### Interpret quantities before applying compensation

Worked time is active elapsed time after every explicitly recorded break.
Overlapping active records count once physically, while activity/code/location
attribution can overlap. Planned standby and observed standby are separate
unions and may overlap active work. Missing active attendance is unresolved;
a standby plan alone does not create an active-work absence.

| Field                        | Meaning                                                          |
| ---------------------------- | ---------------------------------------------------------------- |
| plannedWorkMs / workedMs     | Published active plan / closed actual active time, net of breaks |
| plannedStandbyMs / standbyMs | Published / observed standby time, independently unioned         |
| breakMs                      | Observed breaks when no simultaneous active work exists          |
| paidBreakMs                  | Agreed paid subset of breakMs, regardless of credit policy       |
| disputedBreakMs              | Break time with conflicting paid and unpaid evidence             |
| creditedBreakMs              | Paid break time actually included in creditedMs                  |
| paidLeaveMs / unpaidLeaveMs  | Resolved, approved leave quantities                              |
| absenceMs / paidAbsenceMs    | Approved recorded absence and its paid subset                    |
| creditedMs                   | workedMs + creditedBreakMs + paidLeaveMs + paidAbsenceMs         |

Credit never counts the same instant twice in one engagement. Actual active
work takes precedence over an overlapping exception, retaining a blocking
issue. An unambiguous approved paid exception takes credit precedence over a
simultaneous paid break; the break remains observable. Disputed break treatment
gets no break credit and produces a blocking issue. The unpaid break quantity
is breakMs minus paidBreakMs minus disputedBreakMs.

creditPaidBreaks is a boolean policy option (default true, including when no
policy is configured). Set false only when the host deliberately wants paid
breaks excluded from the credit total. This never changes break paid status
or overtime. Overtime counts active work by default; the configurable
valuation rules below can count or classify other time categories.
These are explicit contractual rules, not universal legal overtime rules.

A WorkEntry has paid true/false for explicit break or exception treatment,
null for active work, standby or disputed break evidence. null does not
mean unpaid. Use kind, quantityMs, creditedMs and issue/source references;
never treat paid as a wage calculation. Partial-pay rates are host-owned.

Missing optional arrangements, policies and calendars are advisories. Work can
be recorded, calculated and reviewed without them. Work without a resolved
policy has unclassifiedMs, not invented regular/overtime categories; unresolved
calendar classifications are null. Genuine unresolved evidence still blocks a
normal approval, but never other workforce operations.

approveMany accepts a shared startMs/endMs and values of
{ id, personId, engagementId, expectedRevision?, expectedInputKey?, acknowledgement? }. It uses one
observed fact set and returns approved and skipped targets. Unresolved targets
do not prevent ready engagements from being approved. A conflicting record
revision must still be resolved, not bypassed. Relevant concurrent changes can
make a saved review stale; unrelated work does not block approval.

An explicit acknowledgement { inputKey, reason } permits a review of known
quantities despite unresolved issues. Compute the key with calculationInputKey
on the exact calculation; a changed input rejects the acknowledgement. The
saved review retains the acknowledgement and every unresolved issue. This is
not certification of complete time or payroll eligibility. Reopening retains
the old snapshot in history, and reapproval requires the reopened revision.
Corrections after approval make affected reviews stale.

Compensation should inspect unresolved issues, unclassified quantities and any
acknowledgement on a current approved snapshot, join person/engagement and
classification references to effective rates, and preserve review identity,
revision, input key and applied rule revisions. See [WORKFLOW.md](WORKFLOW.md#7-connect-compensation)
for quantity selection and provenance. WorkforceOnce calculates quantities;
compensation rules determine money.

## Configure overtime

A policy may omit both rules, configure one, or configure both:

```ts
const policy = await workforce.policies.create({
  commandId,
  id: 'working-time',
  dailyOvertime: { thresholdMinutes: 480 },
  periodOvertime: { thresholdMinutes: 2400 },
});
```

No rule means no automatic overtime for that bucket. An arrangement without a
resolved policy still reports unclassified active work. The default longer
period is a local calendar week starting Monday; weekStartsOn uses Sunday=0
through Saturday=6. The weekly contractual target on the arrangement is not
an overtime threshold.

### Threshold, category and eligibility

| Property         | Meaning                                                                                                       |
| ---------------- | ------------------------------------------------------------------------------------------------------------- |
| thresholdMinutes | Nonnegative exact minutes, or 'planned' for published active union in that bucket                             |
| count            | Categories that consume threshold capacity; defaults to active work                                           |
| eligible         | Categories allowed to receive overtime; defaults to active work, intersected with count                       |
| countOnlyOrder   | 'first' (default) reserves quota for counted-but-ineligible time; 'chronological' counts it in interval order |
| tiers            | Optional increasing cumulative allocated-overtime limits and a final unlimited tier                           |

Selections use { category, codes? }. Supported categories are work, standby,
paid-break, unpaid-break, paid-leave, unpaid-leave, paid-absence and
unpaid-absence. Codes select any matching authored attribution or effective
policy window label. Leave/absence uses its explicit reason code. Omit codes
to select the whole category. Eligibility applies only to counted time;
explicit eligible categories must appear in count. An empty eligible list
allows time to count without ever allocating overtime under that rule.

For example, paid breaks count and can themselves earn overtime:

```ts
dailyOvertime: {
  thresholdMinutes: 480,
  count: [{ category: 'work' }, { category: 'paid-break' }],
  eligible: [{ category: 'work' }, { category: 'paid-break' }],
}
```

Alternatively, leave eligible omitted to count paid breaks without making the
break itself overtime. Use a paid-leave selector with codes to count only
certain approved leave types. Count-only-first avoids accidental differences
from the placement of leave; chronological mode deliberately allows those
differences. Neither changes workedMs or creditedMs.

A planned threshold uses the complete union of published active planned
intervals excluding planned breaks. Standby plans are separate. With no
published active work in the bucket the planned threshold is zero, so all
qualifying time is excess. Do not use planned thresholds for flexible workers
unless that is the intended contract.

### Longer periods and tiers

```ts
periodOvertime: {
  thresholdMinutes: 4800,
  period: { kind: 'fixed-weeks', weeks: 2, anchorDate: '2026-12-07' },
  tiers: [
    { code: 'ot-first-two', upToMinutes: 120 },
    { code: 'ot-after-two' },
  ],
}
```

Supported period boundaries: local week, local calendar month, or anchored
1–52 whole-week blocks. Fixed blocks extend in both directions from the
anchor date, which is their first local day. Use { kind: 'month' } with a
fixed monthly limit or a planned threshold, not a nominal 30-day duration.
Month and fixed-week boundaries follow IANA local dates, including offset
changes. weekStartsOn is used only for ordinary calendar weeks.

Tiers use cumulative overtime allocated by that rule in that bucket, not
total attendance. Codes are quantity labels; map them to actual rates in
the host. Every finite limit must increase, and the last tier has no
upToMinutes. Daily tiers reset each day; longer-period tiers reset with
their period. A code reused across rules intentionally aggregates its
quantities. There is no implicit premium multiplier.

### Explicit overtime and rule order

To recognize authored overtime, configure:

```ts
designatedOvertime: { codes: ['approved-extra-duty'], tierCode: 'manual-ot' }
```

Actual active records carrying one of these classificationCodes are designated
overtime even below a threshold. Clock-window labels do not designate work;
the code must come from recorded evidence. Designation bypasses both
automatic counters and has highest precedence. The host controls who may
record these codes.

For every reconciled physical instant in an engagement:

1. Prefer active work, then unambiguous approved exception, then agreed break,
   then standby. Independent physical views remain available, but only the
   winning category may enter the overtime rules. Disputed breaks do not count.
2. Allocate designated overtime first. Apply the daily threshold to the
   selected remaining time, reserving count-only quota when configured.
3. Remove actually allocated daily overtime before evaluating the
   longer-period rule. Count-only daily excess is not daily overtime and may
   still be counted by the period rule.
4. Allocate any named tiers chronologically within each rule's overtime.
   Clip reports only after using all relevant counting-period evidence.

There is one daily rule and one longer-period rule. The rules are bounded,
deterministic operations, not an arbitrary valuation-script graph. Combined
premium-tier decisions across multiple separate rules, independent legal
rate eligibility and monetary calculations are host responsibilities.

### Read overtime results

- regularMs, unclassifiedMs and workedOvertimeMs partition active workedMs.
- dailyOvertimeMs, periodOvertimeMs and designatedOvertimeMs partition
  overtimeMs, which may include eligible nonwork categories.
- overtimeByCategory partitions overtimeMs by the selected physical category.
- overtimeByTier contains named allocated quantities; unlabeled overtime
  remains in the rule/category totals.
- Detailed WorkEntry intervals retain kind, quantityMs, creditedMs, timeClass
  and optional overtimeTier. An eligible paid break can have an overtime
  class without becoming active work. Non-overtime nonwork entries retain
  null timeClass.

Overtime is a classification of existing quantities. Never add it to
workedMs or creditedMs as extra elapsed time.

Both pure calculations and facade reports require complete applicable
counting periods before clipping. Inserting a relevant future plan or
count-only leave can change an earlier report and makes its review stale.
Changing the longer-period rule, boundary, applicable calendar or zone
inside a counting period produces a blocking period-policy-conflict issue.
The calculation retains provisional quantities; resolve the transition
before using them as a reviewed contractual result.

## Derived time labels

A policy may define independent derivedTimeCodes. A rule selects already
classified time using select.timeClass (a specific class, 'overtime' for
all allocated overtime, or omitted for any reconciled category), optional
categories (the same typed category/code selectors as overtime), dayKinds,
and overtimeTiers. Multiple conditions are ANDed. Category selections
are ORed. Authored/clock-window codes can be selected; derived labels never
feed back into another rule.

```ts
derivedTimeCodes: [
  {
    code: 'after-six-ot-hours',
    select: { timeClass: 'overtime' },
    afterMinutes: 360,
    period: { kind: 'week' },
  },
  {
    code: 'holiday-ot',
    select: { timeClass: 'overtime', dayKinds: ['holiday'] },
  },
];
```

The optional threshold defaults to zero, and the optional period defaults
to a local day. Week, month and anchored fixed-weeks use the same boundary
semantics as overtime. Only selected time advances the label counter.
For positive thresholds, tag the portion strictly beyond the cumulative
threshold. Labels may overlap each other, but never increase workedMs,
creditedMs or overtimeMs. The engine uses its reconciled winning time category
(active work, approved exception, agreed break, standby) to avoid double
tagging simultaneous physical views. The byDerivedCode map and each
entry's derivedCodes are present only when labels are emitted.

Positive cumulative thresholds load the full label bucket and the
underlying overtime counting periods needed to classify it. Changes to
earlier relevant evidence stale a review. Incompatible cumulative tag
rules, zones or calendars inside a counting bucket produce a blocking
derived-policy-conflict. Derived labels are not tier replacement or monetary
multipliers; the host can choose how different labels affect compensation.

## Check work and rest constraints

```ts
const checked = await workforce.constraints.check({
  personIds,
  startMs,
  endMs,
  source: 'planned',
  rules: {
    minimumRestMinutes: 660,
    maximumDailyWorkMinutes: 720,
    maximumPeriodWork: { minutes: 2400, period: { kind: 'week' } },
    maximumConsecutiveWorkDays: 6,
    minimumBreak: { afterWorkMinutes: 360, breakMinutes: 30 },
  },
});
```

All rules are optional. Use source: 'actual' for current closed attendance.
Planned checks include published and draft assignments unless includeDrafts
is false. Cancelled plans and voided attendance do not count. Time zone
defaults to the facade default, then UTC. The default scope is person,
unioning selected engagements; use scope: 'engagement' to check separately.
Standby is excluded unless rules.includeStandby is true.

| Rule                       | Semantics                                                                                                                                                                                                          |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| minimumRestMinutes         | Gap before a distinct duty in the report, using complete presence intervals. Overlap merges; adjacent distinct duties have zero rest. Adjacent segments of the same logical duty do not require rest between them. |
| maximumDailyWorkMinutes    | Unioned active time after breaks in a complete local day                                                                                                                                                           |
| maximumPeriodWork          | Unioned work in a local week, calendar month or anchored whole-week block                                                                                                                                          |
| maximumConsecutiveWorkDays | Local physical dates with positive selected work; preceding context detects a violation. observedDays is a known lower bound if the streak starts before the lookback.                                             |
| minimumBreak               | Work accumulates within the full envelopes of report-overlapping logical duties; a gap at least breakMinutes resets the counter. Short gaps do not reset it. Other simultaneous work can fill the gap.             |

Minimum-break checks fetch all related segments via indexed dutyIds or
assignmentIds, plus physical coverage over the full target duty envelopes.
The evaluator emits only violating work intervals intersecting the report;
maximum-hour findings refer to complete relevant buckets. An open actual
record yields an incomplete-constraint-attendance finding and complete: false,
including when the open evidence is outside the report but in required
context. Results contain typed findings with code, interval, observed/limit quantity
when applicable, required break length for break findings, supporting record
IDs and checked input revisions. complete is false for incomplete evidence.

The pure checkWorkConstraints accepts the same query with explicit timeZone,
context and the selected assignment or record facts. Use
requiredConstraintContext for the base fetch envelope; minimum-break checks
also require the full target logical-duty segments and their complete
overlapping work coverage. The facade handles those reads. Both paths use
the existing exact interval/date algebra, not a second time-accounting engine.

These are read-only checks. Their findings have no severity or enforcement
semantics. They do not automatically block publication or time review. The
host decides whether to block, warn,
request a correction or record an exception before publication. A result
is based on observed current records, not a locked roster snapshot, and is
not automatically part of time.reviews approval.

## Check roster feasibility and staffing

Use constraints.checkPlanning for stored draft/published assignments and
approved exceptions. The pure checkPlanning function accepts the same
query plus assignments and exceptions, including resolved proposed
assignments from patterns.preview. Pass the complete candidate roster
and relevant exceptions for the selected people, engagements and period;
do not mix competing versions of the same assignment identity.

```ts
const result = await workforce.constraints.checkPlanning({
  personIds,
  startMs,
  endMs,
  includeDrafts: true,
  availability: [
    {
      personId: 'staff-a',
      available: [{ startMs, endMs }],
      unavailable: [{ startMs: pauseStartMs, endMs: pauseEndMs }],
    },
  ],
  personTags: [{ personId: 'staff-a', codes: ['qualified'] }],
  qualifications: [
    {
      id: 'service-qualification',
      select: { activityId: 'service', kind: 'active' },
      requiredPersonCodes: ['qualified'],
    },
  ],
  staffing: [
    {
      id: 'minimum-coverage',
      startMs,
      endMs,
      minimumPeople: 3,
      select: { activityId: 'service', locationId: 'site-a' },
      requiredPersonCodes: ['qualified'],
    },
  ],
});
```

All extra facts are optional, caller-owned data; no new database table or
configuration resource is required. Drafts count by default, while cancelled
assignments never count. Use includeDrafts: false for published-only
coverage. The explicit personIds and optional engagementIds delimit both
the checks and coverage; include every relevant person and relationship
when checking the whole roster. All intervals and results are clipped to
the supplied physical query window.

### Availability and recurring windows

Omit availability for unrestricted scheduling. For a person or engagement,
omitting available means unrestricted except for unavailable intervals;
an empty available list means never available. Multiple windows form a union;
unavailable always wins within that rule. At most one rule per person-wide
or engagement-specific key is permitted. If both a person-wide and an
engagement-specific rule apply, both must allow the assignment.

Both available and unavailable accept physical intervals and recurring
local-time definitions:

```ts
const recurring = {
  timeZone: 'Asia/Bangkok',
  anchorDate: '2026-12-07',
  recurrence: { frequency: 'weekly', weekdays: [1, 3, 5] },
  segments: [
    {
      startMinute: 480,
      startDayOffset: 0,
      endMinute: 960,
      endDayOffset: 0,
    },
  ],
} as const;

const availability = [{ personId, available: [recurring] }];
```

Use expandAvailability(recurring, { startMs, endMs }) to obtain the clipped
physical union separately if needed. Recurrence uses the same anchor,
weekly blocks, explicit day offsets, excludedDates and per-date overrides
as work patterns. untilDate is exclusive. Interval defaults to 1;
disambiguation defaults to reject for ambiguous/nonexistent local times.
The dates and timezone, not a server-local clock, determine physical
coverage. Recurring availability is not an assignment and does not imply
expected attendance or credited hours.

### Qualification, overlap and coverage semantics

Person tags are caller-supplied attributes valid over the evaluation
window, not credentials inferred by the library. Use separate checks or
supply appropriate facts when a person's qualifications change within
a period. Missing person tags do not satisfy required person codes.
All specified activity/location/engagement/kind selectors are ANDed;
requiredAssignmentCodes must all occur on the same assignment.
requiredPersonCodes must all occur on that person's tag set. Assignment
codes cannot prove a qualification.

Coverage is net of all planned breaks, whether paid or unpaid. Approved
leave/absence removes eligible coverage only in the same engagement;
requested, rejected or cancelled exceptions do not. A date-based
exception uses its actual local date boundaries. Availability and approved
exception findings intersect the selected assignment pieces after breaks.
Both active and standby plans can be checked for availability and leave.
By default overlapping distinct active assignments of the same person
(including across selected engagements) are reported separately. Standby
can coexist with active work and is not an active-work overlap.
checkOverlaps: false and checkExceptions: false explicitly disable the
respective checks; disabling exception checks also stops excluding those
exceptions from eligible coverage.

A qualification requirement flags selected assignments whose person lacks
the required tags and excludes their work from eligible coverage. A staffing
requirement is a positive minimum distinct-person count over a physical
interval. It defaults to active work; select.kind: 'standby' measures
standby separately. Staffing-specific person codes filter eligible coverage
of that requirement; they do not create an additional assignment
qualification rule.

PlanningResult.coverage contains each overlapping requirement's clipped
interval, including gaps with zero people, split where counts change:

- plannedPeople: distinct people on matching planned pieces, before
  availability, approved leave or qualification exclusions.
- eligiblePeople: distinct matching people after those exclusions.
- missingPeople: max(0, minimumPeople - eligiblePeople).

Overlapping plans for one person contribute at most one person within
each requirement. Adjacent equal-count slices coalesce; a coverage slice
does not assert unchanged membership. Each requirement is evaluated
independently. A person may count toward different simultaneous
requirements; inspect assignment-overlap findings and use a separate
allocation/optimization workflow for mutually exclusive slots. This is not
a staffing solver or a certificate of simultaneous feasibility.

The typed findings identify assignment-overlap, outside-availability,
approved-exception-overlap, missing-qualification and staffing-shortfall,
with intervals and applicable person, assignment, exception or requirement
IDs. None carries enforcement severity. inputs lists persisted workforce
record revisions considered in the evaluation; caller-owned facts have no
library version. The result is a read-only observation, not a locked roster
snapshot or saved review. Neither publication nor ordinary time calculation
runs this evaluation automatically.

## Leave entitlements and balances

Ordinary leave/absence uses exceptions.record as before. When a leave
type has an allocation or entitlement, create an account for that person,
engagement and reason code. Use days or minutes explicitly; fractional days
support up to six decimal places, minutes are millisecond-exact. A host
chooses the charge according to its policy; a day is not implicitly eight
hours and a date-based exception's credited work is not the balance debit.

```ts
const account = await workforce.leaveBalances.create({
  commandId: 'annual-account',
  id: 'staff-annual',
  personId: 'staff',
  code: 'annual-leave',
  unit: 'days',
  timeZone: 'Asia/Bangkok',
});
const granted = await workforce.leaveBalances.grant({
  commandId: 'annual-grant',
  id: account.id,
  expectedRevision: account.revision,
  grant: {
    id: '2027',
    quantity: 15,
    availableFrom: '2027-01-01',
    expiresOn: '2028-01-01',
  },
  reason: 'Annual entitlement',
});
const { account: reserved, exception } = await workforce.leaveBalances.request({
  commandId: 'leave-request',
  accountId: granted.id,
  expectedRevision: granted.revision,
  requestId: 'holiday-1',
  quantity: 1.5,
  paid: true,
  period: { kind: 'dates', startDate: '2027-02-01', endDate: '2027-02-03' },
});
await workforce.exceptions.approve({
  commandId: 'leave-approve',
  id: exception.id,
  expectedRevision: exception.revision,
  reason: 'Approved',
});
const balance = await workforce.leaveBalances.balance({
  id: reserved.id,
  date: '2027-02-01',
});
```

Here availableQuantity is 13.5 days and approvedQuantity is 1.5. Approval
does not debit again. Cancellation or rejection releases the reservation
through the same normal exception lifecycle.

| Method           | Purpose                                                                                      |
| ---------------- | -------------------------------------------------------------------------------------------- |
| create           | Create an explicit account/bucket, with a stable ID and resolved owner/zone                  |
| grant            | Add one dated entitlement lot                                                                |
| accrue           | Materialize a bounded weekly/monthly schedule of explicit per-occurrence grants              |
| adjust           | Replace a grant amount with an audited reason, never below existing active reservations      |
| carryForward     | Transfer unused quantity from an expiring grant into a new dated grant, with an optional cap |
| request          | Reserve the quantity and publish a requested (or explicitly approved) normal leave exception |
| balance          | Project the current grant and reservation state as of a use date                             |
| get/find/history | Read the account and retained revisions                                                      |

Expiry is exclusive. Grants are eligible only if valid throughout the
requested leave dates in the account time zone; split a request that spans
different entitlement validity windows. Earliest-expiring eligible lots
are used first. Future grants may fund future leave, not earlier leave.
Weekly/monthly accrual uses stable schedule/date identities, with monthly
anchors clamped to the last valid date. Dates gate availability; no
scheduler is required. Carry-forward moves quantity within one account
revision, so it cannot create duplicate entitlement. It begins at or after
the source expiry; unused expired quantity is not automatically carried.
The library does not choose statutory amounts, joining-date proration,
attendance-earned formulas or encashment rates.

Balance returns per-lot validity and remaining quantity, the sum of currently
valid unallocated grants, future/expired unallocated quantities and totals
for all current requested/approved reservations. A balance date is a
current-state projection, not historical replay. Account history and
exception history retain the actual recorded changes. Keep one account per
intended entitlement bucket; the caller chooses which account funds leave.

The account revision is the capacity contention boundary. Under optimistic
storage the request reserves capacity first and creates its uniquely named
exception second. A missing exception after interruption still consumes
reserved capacity (pendingPublicationQuantity). Retry the original command;
never release that reservation just because the exception is not visible.
A terminal rejected/cancelled exception cannot be re-approved, so its
capacity is safely reusable. An approved exception still consumes the
original authored charge even if physical schedules change later; this
keeps entitlements distinct from credited work. Use cancellation and a
new request to correct a tracked leave charge or date range.

## Person-level physical quantities

time.calculate returns both summaries (one per person/engagement) and
personSummaries (one per selected person with accounting facts). Use
time.summarizePeople(query) to retrieve the latter without constructing
detailed entries.

```ts
const people = await workforce.time.summarizePeople({
  personIds,
  startMs,
  endMs,
});
```

PersonWorkSummary includes engagementIds, plannedWorkMs, plannedStandbyMs,
workedMs, standbyMs, overlappingPlannedWorkMs and overlappingWorkedMs. The four
duration quantities are separate elapsed physical unions, not sums of
contractual quantities. Overlap durations count
time shared by at least two selected engagements once. Standby is measured
separately and may overlap active work. Use engagement summaries for policy,
overtime, credited and leave quantities. Do not sum engagement workedMs as
person-level elapsed work.

A query with engagementIds only considers those engagements. Cross-engagement
plan/work warnings are advisory, report source IDs and intervals, and do not
prevent approval. Combined reviews retain person summaries; engagement-specific
bulk reviews retain only their selected engagement's person quantities.

## Queries and errors

Find accepts IDs, person IDs, engagement IDs, activity IDs, location IDs,
states, an optional start/end overlap interval, source or batched sources,
pattern ID, logical duty IDs, linked assignment IDs, roster-date range, limit and cursor. It returns items and nextCursor.
Pages read current records, not a locked scope snapshot.

WorkforceError has a stable code, including REVISION_CONFLICT, WRITE_INTERRUPTED,
IDEMPOTENCY_CONFLICT, INVALID_TRANSITION, INCOMPLETE_CONTEXT and REVIEW_BLOCKED.
These differ from returned reconciliation issues such as missing attendance.
WorkIssueCode enumerates the library-produced reconciliation codes.
Use groupWorkIssues(issues) to group by person, code and severity for display
without losing original intervals, engagement IDs or source references.
ConstraintFindingCode is a separate vocabulary without severity.
For interrupted optimistic commands, WorkforceCommandError includes commandId, confirmedWrites, totalWrites and
the original cause. An interrupted write can already be durable, so retry the
original command rather than create a duplicate.

A composed query shares its loaded facts across the requested views:

```ts
const result = await workforce.query({
  personIds,
  startMs,
  endMs,
  include: ['assignments', 'attendance', 'summaries', 'personSummaries', 'issues'],
  rawFilters: { locationIds: [locationId], assignmentStates: ['published'] },
});
```

Literal include selections infer required result fields; each selected view
is present even when empty. The default selection also has required views.
Dynamic include arrays retain optional fields. Accounting selections provide
context and inputs.

rawFilters narrows displayed facts only; classification always uses complete
selected engagements. Never reset counting-period thresholds by prefiltering locations.
Accounting entries retain activity/location attribution; dimensional work totals
can overlap. Include entries when detailed attribution is needed. summarize,
summarizePeople and composed queries without entries aggregate through the same quantity
calculation without constructing detailed entry objects. The quantity-only time.summarize and time.summarizePeople methods also omit unused input references and discrepancy construction. Use calculate or a composed query when diagnostics or review evidence is required.

assignmentCount counts published physical planned segments. plannedDutyCount
counts distinct planned logical occurrences. attendedDutyCount counts distinct
duties with positive closed active or standby observations; workedDutyCount
is the subset with positive active work. Their activity breakdowns can
overlap, so do not sum those breakdowns as duty totals. Use planned and
attended counts when comparing scheduled versus observed duties. Neither
observed count proves that every planned segment was completed.

Roster-attributed counts belong to the authored local day, not each physical
segment or calendar slice; a raw record without a roster date uses its
physical start. Do not add roster-day counts across overlapping sub-day
reports or use them as proof of payroll entitlement.

weeklyTargetMinutes is reported when the applicable arrangements have a
consistent target. It is a weekly target, not a total prorated to the query.

The host authorizes callers and supplies immutable typed plain data. See
[STORAGE.md](STORAGE.md) for both persistence guarantees and recovery requirements.
