# WorkforceOnce

A TypeScript library for planned work, attendance and working-time accounting.
It separates expected work, reported facts and reviewed quantities.

**Initial draft.** Standard JavaScript ES2022 modules and Intl time-zone data; no runtime dependencies. Supports compatible browsers and JavaScript runtimes (including Node.js 18 and later). Licensing
is undecided and the package is not published. Development proposals target
**premaster**. **master** is reserved for stable accepted source.

## What it owns

- Work activity definitions, explicit assignments and bounded recurring patterns.
- Effective working arrangements, work/rest/holiday calendars and time policies.
- Immutable imported events, attendance records, breaks, leave and absence.
- Deterministic worked, credited, standby and overtime quantities.
- Reviewed snapshots, deliberate corrections, history and stale-review detection.
- A small storage contract with a reference in-memory adapter.

The host supplies people, permissions, screens and durable storage.
Compensation consumes quantities and provenance; money, payroll, taxes,
benefit balances and jurisdictional compliance are outside this library.
Scheduling optimization is also outside the library.

## Start

From a checkout:

```sh
npm ci
npm run check
node examples/basic.mjs
```

The package root exports a resource facade and standalone pure functions:

```ts
import { createWorkforce, createMemoryStore } from '@workforceonce/core';

const workforce = createWorkforce({
  scopeId: 'workspace-a',
  store: createMemoryStore(),
  actorId: 'supervisor',
  defaultTimeZone: 'UTC',
  defaultAssignmentState: 'published',
});

await workforce.assignments.create({
  commandId: 'plan-001',
  id: 'assignment-001',
  personId: 'person-a',
  startMs: Date.parse('2026-11-02T08:00:00Z'),
  endMs: Date.parse('2026-11-02T16:00:00Z'),
});

await workforce.attendance.confirm({
  commandId: 'confirm-001',
  assignmentId: 'assignment-001',
  expectedAssignmentRevision: 1,
});

const result = await workforce.time.calculate({
  personIds: ['person-a'],
  startMs: Date.parse('2026-11-02T00:00:00Z'),
  endMs: Date.parse('2026-11-03T00:00:00Z'),
});
```

Raw work can be recorded and reviewed without an arrangement; missing configuration is advisory and time remains explicitly unclassified. [examples/basic.mjs](examples/basic.mjs) includes the calendar, policy
and arrangement needed for a complete reviewable workflow.

## Rules that matter

Intervals are half-open integer epoch milliseconds. Local dates and IANA time
zones are explicit. No Temporal global is required. A roster date can differ
from the physical date of part of an overnight assignment.

Published plans describe expected work. Missing attendance stays unexplained.
Confirming a plan records its exact revision. Later plan edits do not change
recorded attendance.

Physical work is a union, so overlapping activity records do not multiply hours.
Paid breaks can receive credit but remain breaks. Daily overtime is classified
first; weekly thresholds apply to remaining non-daily-overtime work. Complete
applicable days/weeks are calculated before clipping to the requested report.

Mutations default to optimistic record writes; optional atomic command publication
uses the same plan and domain checks. An interrupted optimistic command resumes
its saved plan without duplicating applied revisions. Every
mutation has an actor and command identity. Corrections require a reason
and expected revision. Approved reviews preserve output and input references.
Later corrections or inserted facts can make them stale; reopening is explicit.

Engagement summaries retain independent policies and credited quantities.
Person summaries union planned, worked and standby intervals across selected
engagements and warn about overlapping active work. Use
time.summarizePeople(query) for physical elapsed quantities, not a sum of
contract-specific hours.

Adapter authors can import the development-only
runWorkforceStoreConformance suite from the ./conformance subpath. See
[STORAGE.md](STORAGE.md) for the isolated-store fixture contract.

## Documentation

- [API.md](API.md): commands, queries and integration.
- [DOMAIN.md](DOMAIN.md): accounting rules and primary references.
- [STORAGE.md](STORAGE.md): adapter responsibilities.
- [SCOPE.md](SCOPE.md): supported and excluded capabilities.
- [ASSURANCE.md](ASSURANCE.md): verification and remaining release gates.

Inputs and returned values are typed immutable plain data. Callers must not
mutate them. The reference adapter is for tests and small embedded workloads;
it is not a durable database.

Run npm run bench for reproducible synthetic calculation workloads.
