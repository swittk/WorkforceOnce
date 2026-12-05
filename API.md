# API

createWorkforce({ store, scopeId, actorId?, defaultTimeZone?, defaultEngagementId?, defaultAssignmentState?, clock? }) returns a resource facade.
The scope identifies an application workspace or tenant. People and engagements
are external IDs; an engagement is an independent working relationship whose
policies and thresholds apply.

Mutations take commandId and an actorId unless the authenticated actor is bound to the facade. A command cannot override a different bound actor. Reusing a command
ID with identical input returns the original result, or resumes its saved plan if interrupted. Changed input conflicts.
Corrections take expectedRevision and a nonempty reason. The pre-release
contract has one current shape, without legacy aliases.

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
legal entitlement or payroll category. Regular, daily-overtime and
weekly-overtime are separate calculated time classes.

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

The facade reads complete applicable local days/weeks, then reports the requested
interval. Standalone calculateWork accepts an explicit complete fact set and
context; use requiredContext with arrangements and policies to find the accounting fetch window, fetch overlapping exceptions, then supply those exceptions to requiredContext to include the full planned-work evidence for date-based exceptions. Fetch assignments over the expanded window, but attendance only over the accounting window. An incomplete declared context is rejected. A wider supplied envelope does not alter the per-engagement calculation.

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
or overtime. All daily/weekly thresholds classify active work only: daily
overtime is removed before the weekly threshold classifies remaining work.
Do not interpret these as universal legal overtime rules. More elaborate
valuation of paid rest, leave or on-call time belongs to the host's chosen
accounting/compensation rules.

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
{ id, personId, engagementId, expectedRevision?, acknowledgement? }. It uses one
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

Compensation should inspect unresolved issues, unclassified quantities and any acknowledgement on a current approved snapshot, join person/engagement
and classification references to effective rates, and preserve the review ID
and revision in its result. WorkforceOnce calculates quantities; compensation
rules determine money.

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
pattern ID, roster-date range, limit and cursor. It returns items and nextCursor.
Pages read current records, not a locked scope snapshot.

WorkforceError has a stable code, including REVISION_CONFLICT, WRITE_INTERRUPTED,
IDEMPOTENCY_CONFLICT, INVALID_TRANSITION, INCOMPLETE_CONTEXT and REVIEW_BLOCKED.
These differ from returned calculation issues such as missing attendance.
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

rawFilters narrows displayed facts only; classification always uses complete
selected engagements. Never reset weekly thresholds by prefiltering locations.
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
