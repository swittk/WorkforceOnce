---
name: workforceonce
description: Integrate WorkforceOnce for roster planning, actual attendance, working-time calculations, leave/absence and reviewed quantities. Use when implementing staff schedules, time reports, clock-event ingestion, or a workforce storage adapter with @workforceonce/core.
---

# Use WorkforceOnce

## Start from the user's workflow

Keep the application-facing workflow simple. Do not require a complete HR
configuration just to plan or record work. The application provides existing
person, organization and location IDs, authorization and storage.

Import the public facade and types from `@workforceonce/core`. Read
[README.md](README.md) first for a runnable workflow, then [API.md](API.md) for
the exact inputs and transitions. The package is presently an unpublished draft;
use the candidate supplied by the host, not a guessed registry version.

```ts
const workforce = createWorkforce({
  store,
  scopeId: organizationId,
  actorId: authenticatedActorId,
  defaultTimeZone: 'Asia/Bangkok',
});
```

Bind the actor only after host authorization. A command cannot override the
bound actor. Person/engagement IDs are opaque. Omit engagementId for an
ordinary single-relationship worker; the applicable arrangement or default
is resolved by the library. Do not use separate engagements merely to
represent locations, departments, activities or pay rates.

## Pick the smallest useful workflow

| Task                                                                  | Correct entry point                               |
| --------------------------------------------------------------------- | ------------------------------------------------- |
| Planned shift                                                         | assignments.create / createMany                   |
| Make planned work effective                                           | assignments.publish / publishMany                 |
| Actual times are known                                                | attendance.record / recordMany                    |
| Human verifies the whole published plan was worked exactly as written | attendance.confirmAssignment / confirmAssignments |
| External attendance record                                            | attendance.import with stable source              |
| Raw clock events                                                      | events.recordMany then attendance.reconcileEvents |
| Correct an existing actual record                                     | attendance.correct with revision and reason       |
| Repeating roster                                                      | patterns.preview then materialize                 |
| Leave or explicit absence                                             | exceptions.record and requested-state approval    |
| Totals for contractual working relationships                          | time.summarize                                    |
| Physical elapsed hours per person                                     | time.summarizePeople                              |
| Discrepancies and exact supporting facts                              | time.calculate                                    |
| Roster plus attendance and quantities                                 | query with explicit include                       |
| Reviewed period                                                       | reviews.approve / approveMany, then status        |

Use the exact method types from the named `Workforce` facade; avoid deep
imports into implementation files.

## Minimal actual-attendance example

No roster, calendar, arrangement or policy is required:

```ts
const actual = await workforce.attendance.record({
  commandId: 'record-001',
  id: 'actual-001',
  personId,
  startMs,
  endMs,
  breaks: [],
});

const totals = await workforce.time.summarize({
  personIds: [personId],
  startMs: reportStartMs,
  endMs: reportEndMs,
});
```

Supply observed breaks explicitly. Omitted/null endMs represents open
attendance and must be reconciled. Use explicit local-day boundaries
(`localDayInterval(date, timeZone)`) or `resolveLocalDateTime` for authored
clock inputs. All instant and duration fields ending in Ms use milliseconds;
policy thresholds ending in Minutes use minutes.

## Preserve meaning and history

- Plans and observations are distinct. Publishing or rescheduling a plan
  never automatically records actual attendance.
- A confirmed plan pins its exact revision. Do not re-confirm to overwrite
  changed actual time; use correct with the actual record's revision.
- Each mutation needs a stable commandId. Reuse it only for the same operation
  and input. After an ambiguous or interrupted response, retry that exact
  command, not a new identity.
- Check expectedRevision when revising, publishing or cancelling.
  confirmAssignment/confirmAssignments use expectedAssignmentRevision. Configuration revise replaces
  the complete value; attendance.correct is a partial patch.
- Leave is authorized time off; absence is recorded nonattendance. Supply
  paid explicitly for both. Date-based exceptions resolve only their
  expected active intervals, not 24 hours per day. Requested leave does
  not affect quantities. Missing attendance is not an absence.
- Use plannedWorkMs/workedMs for active work, plannedStandbyMs/standbyMs
  for on-call availability, plannedDutyCount/attendedDutyCount for duty
  counts. Worked duty counts exclude standby-only observations. Shared
  duty IDs deduplicate mixed work/standby segments.
- Paid breaks remain breaks. Credit is included by default, including with
  no policy; set creditPaidBreaks false only for an explicit alternative
  credit total. paidBreakMs differs from creditedBreakMs if credit is
  excluded or already allocated to paid leave/absence. Disputed breaks
  are reported separately. WorkEntry.paid null does not mean unpaid.
- creditedMs is workedMs + creditedBreakMs + paidLeaveMs + paidAbsenceMs.
  Do not equate it to legal payable time or multiply it by one rate blindly.
  Overtime defaults to active work; use explicit category count and eligibility
  selections for other time. Rates, partial-pay percentages and legal
  compliance remain host-owned.
- weeklyTargetMinutes is optional contractual target metadata, not a
  overtime threshold or schedule mode. Published plans always establish
  expected active work. Do not manufacture absence from a weekly target.
- No resolved policy means unclassified worked time, not assumed regular or
  statutory overtime. The host configures policy and rates.
- Roster dates identify authored duty occurrences; they are not always the
  physical start date. Use explicit overnight day offsets when authoring
  recurring segments.

## Configure the smallest correct overtime policy

For ordinary active-work daily and weekly thresholds:

```ts
dailyOvertime: { thresholdMinutes: 480 },
periodOvertime: { thresholdMinutes: 2400 },
```

Omit a rule when it is not needed. The longer rule defaults to a Monday-start
week. Use thresholdMinutes: 'planned' for the complete published active plan
in the bucket; no published plan means zero planned threshold. Use month or
anchored fixed-weeks period only when the organization's policy requires it.

For counted leave that cannot itself earn overtime, add its category/reason
to count and keep eligible as work. Count-only time consumes quota first by
default regardless of placement; chronological is an explicit alternative.
For paid breaks eligible for overtime, include paid-break in both count and
eligible. This is independent of creditPaidBreaks. The same physical instant
is valued once; designated actual record codes take precedence, then daily
allocation, then remaining longer-period allocation. Named tier codes are
quantities, never rates.

For output, workedOvertimeMs is active-work overtime, while overtimeMs
includes all eligible categories. Daily/period/designated totals partition
overtimeMs. Do not add overtime to physical or credited hours. Read detailed
entries and category/tier totals for host valuation. All relevant counting
period evidence, including later plans or count-only leave, can change a
partial report and its freshness. See [API.md](API.md#configure-overtime).

## Optional derived labels, work checks and leave balances

DerivedTimeCodes label already reconciled primary fragments. For cumulative
weekly overtime tags, select timeClass: 'overtime' and set afterMinutes plus
period. Optional category/code, tier and day-kind filters select specific
quantities. Read byDerivedCode or entry.derivedCodes; do not add labels to
workedMs or overtimeMs. Tags never cascade, and the library loads relevant
upstream counting periods.

Use workforce.constraints.check with source planned or actual and explicit
rules for rest gaps, daily/period limits, consecutive days and required
breaks. Planned checks include drafts by default, actual checks report
unfinished attendance. Default person scope unions selected engagements.
Set includeStandby only when the policy counts it. A constraint check is a
read-only observation, not a transactional publication gate.

If a leave type has entitlement, create one leaveBalances account for the
intended bucket, grant or accrue explicit dated quantities, then use
leaveBalances.request to reserve and create the linked exception. Do not
debit separately on approval. Use exceptions.approve/reject/cancel and
leaveBalances.balance. Never fabricate a day-to-hours conversion; charge
the chosen unit explicitly. A missing linked exception can mean an
interrupted optimistic command: capacity stays reserved, retry exactly.
Use ordinary exceptions.record for leave with no entitlement balance.
See API.md for the supported date coverage, expiry and carry-forward rules.

## Reports and review

Use one composed query when the screen needs multiple views:

```ts
const result = await workforce.query({
  personIds,
  startMs: reportStartMs,
  endMs: reportEndMs,
  include: ['assignments', 'attendance', 'summaries', 'issues'],
  rawFilters: { locationIds: [locationId], assignmentStates: ['published'] },
});
```

rawFilters narrows displayed facts only, not the accounting context.
Never prefilter work by activity or branch and reset counting-period thresholds.
Use summarizePeople for elapsed work across engagements; contractual
summaries and dimensional totals are not additive across overlaps.

A normal review uses the complete calculation and rejects blocking issues.
Show them to the operator; resolve them or require a deliberate reasoned
acknowledgement of the exact calculationInputKey. For reapproval, reopen the
review and supply its current revision. Review status returns the saved
review, current calculation and a stale flag, without changing the saved
snapshot. Check approved state and freshness before downstream use.

For payroll/compensation, retain the selected review ID and revision, validate
its inputs and unresolved issues, and apply host-owned effective rates. Do
not add currency, payroll eligibility, leave balances, labor-law defaults,
or employee management to this library.

## Storage adapters

Read [STORAGE.md](STORAGE.md) before implementing one. Prefer ordinary indexed
reads and the optimistic guarantee when a host does not have native
transactions; optional atomic publication uses the same command plan.
Optimistic partial publication is not a rollback. Record-level expected
revisions, history, durable exact-retry receipts and uniqueness are required.
Do not create global generation locks or bypass the facade for mutations.

Run `runWorkforceStoreConformance` from
`@workforceonce/core/conformance` using a fresh isolated store; supplement
with real database index, restart and distributed-provider tests as relevant.
Never run destructive conformance fixtures against production data.

## Navigate the implementation

See [ARCHITECTURE.md](ARCHITECTURE.md) for the code path. Public entry is
src/index.ts; resource methods contain their own domain orchestration,
session.ts and commands.ts own command execution, calculations.ts owns
bounded fact loading, accounting.ts owns classification and summaries.
Read the model JSDoc before inventing new interpretations of fields.

Keep one current contract. Use existing public methods rather than reimplement
accounting in the consuming app. Verify changes with npm run check and
representative examples. For performance work compare exact results and the
same workload, distinguishing pure calculation from storage retrieval.
