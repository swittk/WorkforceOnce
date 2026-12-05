# WorkforceOnce

Plan who should work, record who actually worked, calculate their time, and
save a reviewed result. A TypeScript library with no runtime dependencies.

WorkforceOnce is not an HR database or payroll engine. Your application owns
people, organizations, permission checks, pay rates and screens. The library
owns work records, time calculations and their revision history.

**Status:** unpublished initial draft, ES2022 ESM, Node.js 18+ and compatible
browsers. Licensing is undecided. Run examples from a checkout; no published
package installation is currently available.

## Start with three concepts

| Concept    | In plain language                                                | Resource    |
| ---------- | ---------------------------------------------------------------- | ----------- |
| Assignment | What someone is scheduled to do, and when                        | assignments |
| Attendance | What actually happened                                           | attendance  |
| Review     | A saved, checked set of calculated hours and supporting evidence | reviews     |

You do not need to configure HR policies or model employment contracts to start.
Use the existing person ID from your application. Without a more specific working
relationship, records use the per-person engagement ID `default`. This does
not require creating a separate contract or arrangement record. Configure
overtime and working-day rules only
when your workflow needs them.

## Quick start

From a checkout:

```sh
npm ci
npm run build
node examples/quickstart.mjs
```

The examples use the local build. In an application with the package available,
import its root entry point:

```ts
import { createWorkforce, createMemoryStore } from '@workforceonce/core';

const workforce = createWorkforce({
  scopeId: 'workspace-a',
  store: createMemoryStore(),
  actorId: 'supervisor',
  defaultTimeZone: 'Asia/Bangkok',
});

// 1. Schedule someone to work.
const plan = await workforce.assignments.create({
  commandId: 'plan-001',
  id: 'assignment-001',
  personId: 'person-a',
  startMs: Date.parse('2026-12-07T08:00:00+07:00'),
  endMs: Date.parse('2026-12-07T17:00:00+07:00'),
  breaks: [
    {
      startMs: Date.parse('2026-12-07T12:00:00+07:00'),
      endMs: Date.parse('2026-12-07T13:00:00+07:00'),
      paid: false,
    },
  ],
});

const published = await workforce.assignments.publish({
  commandId: 'publish-001',
  id: plan.id,
  expectedRevision: plan.revision,
});

// 2. Confirm only after someone verifies the planned shift actually happened.
const actual = await workforce.attendance.confirmAssignment({
  commandId: 'confirm-001',
  assignmentId: published.id,
  expectedAssignmentRevision: published.revision,
});

// 3. Get the calculated quantities for the requested local day.
const query = {
  personIds: ['person-a'],
  startMs: Date.parse('2026-12-07T00:00:00+07:00'),
  endMs: Date.parse('2026-12-08T00:00:00+07:00'),
};
const result = await workforce.time.calculate(query);

console.log(result.summaries[0].workedMs / 3_600_000); // 8
```

This records eight elapsed worked hours. Because no time policy was configured,
the eight hours are **unclassified**, rather than automatically regular or
overtime. Missing optional configuration produces advisory issues, not a
requirement to implement a complete HR system first.

If actual attendance differs from the plan, record the observed start/end and
breaks with `attendance.record` instead of confirming a false shift. Correct an
existing record with `attendance.correct`; do not create a duplicate record.

The runnable [quickstart](examples/quickstart.mjs) also approves the result and
demonstrates how a later correction makes the review stale. See
[examples/basic.mjs](examples/basic.mjs) for calendar, policy and arrangement
setup, plus a configured approval workflow.

## Choose the API by the job

| I want to…                                                   | Use                                                                                  |
| ------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| Record a worked shift without a roster                       | `attendance.record`                                                                  |
| Create or change a roster                                    | `assignments.createMany`, `publishMany`, `reschedule`, `copy`, `swap`, `cancel`      |
| Reuse an activity or recurring schedule                      | `assignments.createFromActivity`, `patterns.preview`, `patterns.materialize`         |
| Import attendance or raw clock events                        | `attendance.import`, or `events.recordMany` followed by `attendance.reconcileEvents` |
| Mark leave or an explicit absence                            | `exceptions.record`, then approve requested leave                                    |
| Show contractual hours for a person                          | `time.summarize`                                                                     |
| Show actual elapsed hours across their working relationships | `time.summarizePeople`                                                               |
| Investigate missing time or explain quantities               | `time.calculate`                                                                     |
| Load a roster and attendance report together                 | `workforce.query`                                                                    |
| Save the reviewed period and detect later edits              | `reviews.approve`, `approveMany`, `status`, `reopen`                                 |

Persisted-record resources have current-record reads and history. Every
mutation has a commandId, which identifies an intended action, not a record.
Create it once at the application action boundary and retain the exact
request for retries. A completed retry returns the original result; a
pending optimistic command resumes its saved plan.

Pass the displayed record's revision as expectedRevision for edits and
state changes. If it changed, reload and let the operator make a new
decision rather than silently replacing the revision. Configuration
revision replaces the complete value; attendance correction is a partial
patch. Corrections require a reason. See [WORKFLOW.md](WORKFLOW.md#5-preserve-action-identity-and-revisions)
for the application lifecycle.

## Optional configuration, in ordinary language

- **Activity:** a reusable kind of work, such as clinic, ward duty or
  administration. It can provide default shift segments and labels.
- **Calendar:** which local dates are working days, rest days or holidays.
- **Policy:** how working time is classified, including daily or longer-period overtime,
  and clock-window labels. Paid breaks receive time credit by default; an
  exceptional policy can exclude them from that specific total.
- **Engagement:** an independent working relationship with its own accounting
  policy. One person usually needs only the default engagement, even when
  working multiple shifts, departments or branches. Use multiple engagements
  only when their working relationships really need independent accounting.
- **Arrangement:** effective-dated working configuration for a person and
  engagement: time zone, calendar, policy and optional weekly target. Change
  the arrangement when the rules change, not the engagement merely because
  a policy, schedule or rate changed.
- **Pattern:** a recurring rule that can create assignments. It does not create
  expected work until occurrences are materialized as published assignments.
- **Duty:** one logical occurrence, which may contain multiple physical
  assignment segments (for example a split shift).
- **Exception:** a recorded leave or absence, with a request/approval state.
  Show Leave / Absence to operators; exception is only the common API term.
- **Review:** a saved time calculation with the input revisions and actor, not
  payroll approval or an instruction to pay.

## Rules that prevent surprising results

- All physical intervals use integer epoch milliseconds, start inclusive and
  end exclusive. Local dates and time zones are explicit. An overnight duty
  may have a roster date different from the physical date of its later hours.
- Published active assignments establish expected work. Missing attendance is
  unexplained, never automatically marked absent or confirmed as worked.
- Actual overlapping work counts once per engagement. Worked time excludes
  breaks. Mark a break paid or unpaid explicitly; a paid break normally
  contributes to credited time, not worked time. Standby is a separate
  planned/observed quantity. Daily overtime is removed before longer-period overtime.
- `time.summarize` returns one result per person/engagement. For a person's
  elapsed time across engagements, use `time.summarizePeople`. Activity, code
  and location subtotals may overlap. Do not add them as elapsed hours.
- `workedMs` means actual active time; `creditedMs` adds credited paid
  breaks and approved paid leave/absence without crediting an instant twice.
  It is not a wage. `unclassifiedMs` is worked time without a resolved policy.
- A weekly target describes contracted hours; it never creates assignments,
  absences or overtime on its own. Choose overtime thresholds separately.
- For duty-count comparisons use `plannedDutyCount` and `attendedDutyCount`.
  The latter includes observed standby. `workedDutyCount` counts duties with
  positive active work only; neither observed count certifies full completion.
- Review snapshots retain exact input revisions. Relevant corrections make
  reviews stale, rather than rewriting the saved result. Blocking issues need
  resolution or a reasoned acknowledgement of that exact calculation.
- A host using the reviewed result for compensation must check its approved
  state, freshness, unresolved issues, acknowledgements and applicable rates.

## Read the time totals

For an observed 08:00–17:00 shift with a one-hour break:

| Break                         | workedMs | paidBreakMs | creditedBreakMs | creditedMs |
| ----------------------------- | -------: | ----------: | --------------: | ---------: |
| Unpaid                        |      8 h |         0 h |             0 h |        8 h |
| Paid (default treatment)      |      8 h |         1 h |             1 h |        9 h |
| Paid; creditPaidBreaks: false |      8 h |         1 h |             0 h |        8 h |

Values are shown in hours here; the API returns milliseconds. The optional
policy override changes only the credit total, never the recorded paid status
or overtime basis. The default works even before a policy is configured.
Overtime counts active work by default. The optional rules below can
count or classify other categories independently of credited time. This
library is not a jurisdiction-specific payroll compliance engine.

A leave or absence record requires an explicit paid choice. Paid status and
the reason code are independent; partial salary rates belong to compensation.
A leave request must be approved before affecting totals. If approved paid
leave/absence overlaps a paid break, the exception receives the credit once.

For on-call scheduling, `plannedWorkMs` and `plannedStandbyMs` show distinct
planned physical quantities; `workedMs` and `standbyMs` show observations.
Standby may overlap actual work, so do not add them as elapsed person time.
Use the active versus standby classification appropriate to the workflow,
not the pay rate. See [API.md](API.md#calculation-and-review) for detailed
quantity definitions.

## Configure overtime only when needed

The ordinary policy needs no HR rule vocabulary:

```ts
await workforce.policies.create({
  commandId: 'policy-001',
  id: 'standard-hours',
  dailyOvertime: { thresholdMinutes: 480 },
  periodOvertime: { thresholdMinutes: 2400 }, // weekly, Monday start by default
});
```

Both rules count and classify active work by default. If an organization
counts paid rest or selected leave toward overtime, configure the same
rule explicitly:

```ts
const periodOvertime = {
  thresholdMinutes: 2400,
  count: [{ category: 'work' }, { category: 'paid-leave', codes: ['annual-leave'] }],
  eligible: [{ category: 'work' }],
} as const;
```

Eight hours of annual leave plus 36 hours of active work then produce four
hours of active overtime, even if the leave occurs on Friday. The leave
uses quota but is not itself overtime. Choose countOnlyOrder:
'chronological' if the policy instead needs time consumed in event order.

Use thresholdMinutes: 'planned' for overtime above published active hours;
use period: { kind: 'month' } or an explicitly anchored fixed-weeks period
for longer counting windows. Optional named tiers split allocated overtime
into quantities for host-owned rates. See [API.md](API.md#configure-overtime)
and [examples/valuation.mjs](examples/valuation.mjs).

Read workedOvertimeMs for active-work overtime and overtimeMs for the total
allocated across all eligible categories. Detailed entries retain their
physical kind and optional overtimeTier. Overtime is a classification,
not extra physical or credited time.

## Optional workforce checks and leave entitlements

Use these capabilities only when the application needs them. They do not
require special configuration for an ordinary roster or attendance report.

**Additional time classifications.** For example, tag overtime after the
first six cumulative overtime hours in a local week, independently of daily
overtime tiers:

```ts
derivedTimeCodes: [
  {
    code: 'extended-overtime',
    select: { timeClass: 'overtime' },
    afterMinutes: 360,
    period: { kind: 'week' },
  },
];
```

Read the resulting quantities in byDerivedCode and the corresponding
intervals' derivedCodes. This adds a label, not another worked hour or a pay
rate. The engine loads the complete counting context automatically.

**Check the roster before publishing.**

```ts
const result = await workforce.constraints.check({
  personIds,
  startMs,
  endMs,
  source: 'planned', // includes drafts; use 'actual' for recorded attendance
  rules: {
    minimumRestMinutes: 660,
    maximumDailyWorkMinutes: 720,
    maximumConsecutiveWorkDays: 6,
    minimumBreak: { afterWorkMinutes: 360, breakMinutes: 30 },
  },
});
```

These are illustrative employer rules, not statutory limits. Checks default
to the person's physical union across selected engagements. They return
structured findings, the checked context and input revisions. Findings have
no severity or enforcement decision. The caller
decides whether publication is permitted; this is not a transactional
approval guard. Open attendance makes actual checks incomplete.

**Check availability and staffing coverage.**

```ts
const planning = await workforce.constraints.checkPlanning({
  personIds,
  startMs,
  endMs,
  availability: [{ personId: 'staff-a', unavailable: [{ startMs, endMs }] }],
  personTags: [{ personId: 'staff-b', codes: ['trained'] }],
  staffing: [
    {
      id: 'site-coverage',
      startMs,
      endMs,
      minimumPeople: 2,
      select: { locationId: 'site-a' },
      requiredPersonCodes: ['trained'],
    },
  ],
});
```

Caller-owned availability can be explicit or recurring. The check reads
existing plans and approved leave/absence, detects overlapping active
assignments, and returns exact coverage deficits after breaks and
eligibility checks. Each requirement counts distinct people independently.
Separate requirements are not a joint staffing allocation or solver.
No extra records are required, no findings automatically block publication,
and ordinary time calculations do not run these checks.
See [API.md](API.md#check-roster-feasibility-and-staffing) and
[examples/planning-checks.mjs](examples/planning-checks.mjs).

**Track leave balances when required.** The leaveBalances resource stores
explicit dated grants in days or minutes. Grant an annual entitlement, or
materialize weekly/monthly accrual lots with their own effective dates.
Reserve an explicit quantity with leaveBalances.request; the returned
exception uses the existing approve/reject/cancel lifecycle. Approval keeps
the reserved quantity committed and cancellation/rejection releases it.
An untracked leave exception remains available for policies without a balance.

See [API.md](API.md#leave-entitlements-and-balances) for a complete example
and [examples/workforce-extensions.mjs](examples/workforce-extensions.mjs)
for an executable workflow. No inferred legal entitlement, salary rate,
or conversion of one leave day into a fixed number of working hours is built in.

## Use reviewed time in compensation

Use an approved, current review for a selected person/engagement and period.
The time engine provides planned/observed active and standby durations,
credited time, paid/unpaid leave and absence, distinct duty counts, overtime
classes and tiers, and classified interval entries. Choose the quantities
the applicable monetary rule actually pays for. Not every worked or credited
hour is automatically payable, and overlapping labels are not extra hours.

See [WORKFLOW.md](WORKFLOW.md#7-connect-compensation) for the handoff:
matching the reviewed period, checking unresolved evidence, selecting units,
and retaining the review and compensation-rule revisions. Compensation
owns the monetary formulas, multipliers, stacking of premiums, rounding,
salary proration, deductions and payment.

## Integration and storage

For a new durable integration, implement the small generic row provider
and use `createWorkforceFromRows({ rows, scopeId, actorId, defaultTimeZone })`.
One physical collection suffices, or current and minimal journal rows can
be physically separated to avoid indexing archived values unnecessarily.
The exported row columns/index requirements
and the library's standard helper own encoding, revision history, commands
and native query translation. The host supplies indexed reads/writes and
shared key-local locks. Alternatively, use `createWorkforce({ store, ... })`
with a custom full store (including native atomic publication if needed).
The memory store is for examples and tests, not durable production storage.

Read [WORKFLOW.md](WORKFLOW.md) for an end-to-end product blueprint, including
the UI/read/write map, the same shift through leave approval, revision
conflicts and uncertain-command recovery. Try the installed examples directly:

```sh
node node_modules/@workforceonce/core/examples/quickstart.mjs
node node_modules/@workforceonce/core/examples/product-workflow.mjs
```

The default optimistic adapter uses ordinary indexed reads and record-level
revision checks. A failed multi-record command can leave an applied prefix;
retry the exact command identity and input. A transaction-capable adapter
can optionally publish the same command atomically. Neither path requires
an organization-wide snapshot or lock.

Qualify a real adapter using the separately imported
`runWorkforceStoreConformance` from `@workforceonce/core/conformance` on
isolated synthetic data. See [STORAGE.md](STORAGE.md).

## Read next

- [WORKFLOW.md](WORKFLOW.md) — build a product with the library, from setup to review.
- [API.md](API.md) — method examples, optional defaults, errors and time semantics.
- [SKILL.md](SKILL.md) — practical guidance for an integrating developer or coding agent.
- [DOMAIN.md](DOMAIN.md) — precise accounting rules and terminology.
- [STORAGE.md](STORAGE.md) — adapter contracts and conformance.
- [SCOPE.md](SCOPE.md) — responsibilities and deliberately excluded features.
- [ASSURANCE.md](ASSURANCE.md) — verification and remaining release gates.
- [ARCHITECTURE.md](ARCHITECTURE.md) — where to follow a command or calculation in source.

Run `npm run check` for type checking and tests, and `npm run bench` for
reproducible full, diagnostic and quantity-only calculation benchmarks.
