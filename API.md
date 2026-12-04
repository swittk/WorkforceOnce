# API

createWorkforce({ store, scopeId, clock? }) returns a resource facade.
The scope identifies an application workspace or tenant. People and engagements
are external IDs; an engagement is an independent working relationship whose
policies and thresholds apply.

Mutations take commandId and actorId alongside domain fields. Reusing a command
ID with identical input returns the original result. Changed input conflicts.
Corrections take expectedRevision and a nonempty reason. The pre-release
contract has one current shape, without legacy aliases.

## Resources

| Resource                                      | Operations                                                                              |
| --------------------------------------------- | --------------------------------------------------------------------------------------- |
| activities, calendars, policies, arrangements | create, createMany, revise, get, find, history                                          |
| patterns                                      | create, createMany, revise, preview, materialize, get, find, history                    |
| assignments                                   | create, createMany, publish, reschedule, copy, swap, cancel, get, find, history         |
| events                                        | record, recordMany, get, find, history                                                  |
| attendance                                    | record, recordMany, import, confirm, correct, void, reconcileEvents, get, find, history |
| exceptions                                    | record, approve, reject, cancel, get, find, history                                     |
| time                                          | calculate, summarize, entries                                                           |
| reviews                                       | approve, reopen, status, get, find, history                                             |

Definitions and policies use explicit full values on revision.

## Definitions and policies

WorkActivityDefinition names a work category. Active work and standby are
distinct physical kinds. Default local segments can populate application forms;
creating an assignment still requires explicit instants.

Classification codes are caller-defined labels such as training or night.
Policy clock windows can add labels to physical time. They do not set a wage,
legal entitlement or payroll category. Regular, daily-overtime and
weekly-overtime are separate calculated time classes.

Each effective arrangement references a calendar and policy and has one
expectation mode:

- assignments: published active assignments establish expected work.
- weekly: report a target without inventing daily absences.
- none: no planned expectation.

Effective date ranges are half-open. Arrangements for the same person and
engagement cannot overlap. Different engagements calculate separately.

## Planning

Assignments default to draft, active work, no breaks and no labels. Publishing
makes them expected work. Reschedule requires new start/end instants, roster
date and reason. Unless supplied, breaks move by the start-time difference and
must still fit. Attendance is unchanged.

Copy takes explicit new instants and creates a draft with a new identity,
independent of recurrence/import provenance. Swap exchanges two assignments'
person/engagement owners atomically.

Patterns define an original anchor date, daily/weekly cadence, interval,
optional weekdays, local segments, exclusions and replacement overrides.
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
endMs: null. An open record stays unresolved. Confirm copies a published
assignment and its exact revision. An assignment has one confirmation; correct
that record deliberately when actual attendance differs.

events.record ingests an immutable event with an external source identity.
An identical reimport is a no-op; changed content under the same source
identity conflicts. Reconciliation selects event IDs for one person/engagement
and derives work/break records. Include the check-in and every previously used
event when adding a later check-out. Invalid sequences retain blocking issues;
no end time is guessed.

Correct replaces attendance details with a revision and reason while preserving
original evidence references. Automated event reconciliation cannot overwrite
a deliberately corrected or voided record.

Leave starts requested; approval makes it eligible for accounting. Absence is
an explicit approved fact. Approved leave can be cancelled with a reason.
Date-based leave resolves against scheduled active work, not a 24-hour credit.
This API does not track balances, accrual or carryover.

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

Worked time excludes every break; paid-break credit is policy-controlled.
Overlapping active records count once physically, while activity/code/location
attribution can overlap. Standby stays separate. Daily overtime is removed
before the weekly threshold classifies remaining work.

Blocking issues prevent approval. Reopening retains the old snapshot in history.
Reapproval requires the reopened revision. Corrections after approval make
affected reviews stale; approval does not lock an entire period.

Compensation should consume a current approved snapshot, join person/engagement
and classification references to effective rates, and preserve the review ID
and revision in its result. WorkforceOnce calculates quantities; compensation
rules determine money.

## Queries and errors

Find accepts IDs, person IDs, engagement IDs, an optional start/end overlap
interval, source, pattern ID, limit and cursor. It returns items, nextCursor and
snapshotToken. Reuse the token across pages.

WorkforceError has a stable code, including REVISION_CONFLICT, SNAPSHOT_CONFLICT,
IDEMPOTENCY_CONFLICT, INVALID_TRANSITION, INCOMPLETE_CONTEXT and REVIEW_BLOCKED.
These differ from returned calculation issues such as missing attendance.

The host authorizes callers and supplies immutable typed plain data. See
[STORAGE.md](STORAGE.md) for persistence and transaction requirements.
