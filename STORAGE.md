# Storage contract

Choose one WorkforceStore guarantee. Both expose read, command and history.

- Default optimistic: prepare, write and complete.
- Optional atomic (guarantee: 'atomic'): executeAtomic instead of those three methods.

Types are exported from the package root and ./storage. One facade prepares
the same ordered CommandPlan for either guarantee. There is no fallback from
one guarantee to the other after an error.

## Recommended: one generic indexed row store

Most applications should supply a WorkforceRowStore and use
createWorkforceFromRows (or createWorkforceStoreFromRows with the normal
factory). The standard helper implements the optimistic WorkforceStore
below. The host has no per-entity schema or command state machine to build.

```ts
import {
  createWorkforceFromRows,
  workforceRowColumns,
  workforceRowIndexes,
  type WorkforceRowStore,
} from '@workforceonce/core';

const rows: WorkforceRowStore = createYourIndexedRowProvider();
const workforce = createWorkforceFromRows({
  rows,
  scopeId,
  actorId,
  defaultTimeZone,
});
```

The provider chooses physical collection names and count. Install the
columns and indexes from the exported descriptors in one physical
table/collection, or separate current rows from journal rows.
workforceRowRole(kind) distinguishes current, history and command rows.
The minimal workforceJournalRowColumns/workforceJournalRowIndexes are
sufficient for history and receipts, together or in separate collections. Only scopeId, kind, rowKey, version and valueJson
are mandatory; the remaining fields are copied search values. A kind is one
logical entity table, history:<table>, or command. The unique identity is
(scopeId, kind, rowKey). Encoded rowKey strings preserve the core's UTF-16
ID order. Do not generate them in application workflows. Each entity,
history revision and command receipt has its own independent row; this is
not one document per organization. The library writes authoritative
valueJson and the search projections together.

The provider needs only these operations:

| Operation                    | Required behavior                                                                                                                                                                 |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| list(query)                  | Native AND predicates within scopeId/kind, ascending rowKey, at most the requested limit (1–1000). 'in' on an array field selects any matching member. Absent fields never match. |
| runLocked(keys, work)        | Hold all requested keys for the callback, shared across every writer instance. Acquire in stable order; release on error. No mandatory database transaction.                      |
| unit.insert(row)             | Create a unique row identity, rejecting duplicates.                                                                                                                               |
| unit.replace(previous, next) | Replace the exact version read by the same unit. Remove omitted search fields. Preserve identity and require next.version = previous.version + 1.                                 |

The locked unit also implements list. Retain the provider's native row handle
for each returned object during the callback if this avoids a second lookup
on replace. No cross-command read cache. Database uniqueness and shared
key-local exclusion must be real; local mutexes are sufficient only for a
single writer process. A failure can be ambiguous, so throw rather than
claim success. The helper handles frozen command plans, archived revisions,
exact retry, source/occurrence/evidence ownership and arrangement overlaps.

Host providers translate scalar equality, in, gt, gte and lt to native
indexed comparisons. In particular, event-array membership must not become
a scan through opaque valueJson. Use the full descriptors for current/unified storage and the minimal
journal descriptors for separated history and receipt storage. The encoded
history key range identifies an exact entity without an extra copied field. Never post-filter a truncated database page.

Use the same conformance suite on createWorkforceStoreFromRows(rows).
The row helper does not promise atomic command publication; for a native
atomic implementation use the full WorkforceStore contract below.

## Reads

Read named, bounded current-row pages with ordinary indexed predicates. All
predicates are ANDed; empty selector arrays match no rows. Interval overlap
uses start < query.end and end > query.start; open attendance has no finite
end. Point events include the lower boundary and exclude the upper boundary.

Rows are ordered by ID using ordinary string ordering. afterId is exclusive.
StoreQuery.limit defaults to 1,000 and must be an integer from 1 through
10,000; invalid limits throw LIMIT_EXCEEDED. The generic row helper pages
its native provider at no more than 1,000 rows.
The facade fetches necessary pages, with a 100,000-row limit per internal
lookup. No organization-wide snapshot token or generation is required.
Concurrent writes can affect later pages; a fresh calculation can detect
changed relevant inputs. Do not promise a database snapshot.

Index scope, identity, person/engagement, interval boundaries, roster date,
activity, location, state, source, raw event, logical duty, linked assignment, occurrence and history lookups.
Use actual indexed selectors, not a scan through opaque values. The reference
memory adapter is for tests and small embedded workloads.

### Selector applicability

All selectors combine with AND. Empty selector arrays match nothing.
Identity and pagination apply to every logical table. Person/engagement,
activity/location, state, roster-date, source, pattern, duty and
assignment selectors match only rows with the respective field; a missing
field does not match. A raw event selector matches any retained evidence
event ID on attendance.

Physical overlap is applied to assignments and attendance intervals, explicit
exceptions (including resolved local-date ranges), and review snapshot query
intervals. Raw events use point containment. A skipped local date with an
empty physical exception interval matches no overlap. Other entity types,
including effective-dated arrangements, ignore physical overlap; use their
appropriate owner/identity selectors and effective dates.

Source or occurrence ownership conflicts and competing raw event claims
throw IDEMPOTENCY_CONFLICT. Dropping already-owned raw events on a revision
throws INVALID_TRANSITION. Wrong current revision throws REVISION_CONFLICT;
overlapping arrangements for one owner throw INVALID_RECORD. Exact retries
recognize the applied revision by its audit identity, not by guessing values.

## Optimistic commands

The facade validates the input and prepares the concrete row changes before
publication. A prepared command is persisted once, keyed by scope and command
ID. The store returns the existing pending plan or completed result on an
identical retry. Changed authored input under the same key is a conflict.

Apply the saved changes in order. Each write checks the expected record
revision, preserves retained raw event ownership, checks claimed source and
occurrence identities and prevents overlapping arrangements for the same
person/engagement. Use record/key-local exclusion or equivalent conditional
writes. No database-wide or scope-wide lock is required.

New records start at revision 1. Updates increment by one. One command changes
an entity at most once. Save current audit identity with the record, retain
previous immutable revisions, and recognize an already applied write by its
revision and command ID even if a later correction has replaced the row.
For example, a store may archive the current revision before replacing it,
then save the next value and audit together in one row. An interrupted archive
does not change the current revision. History must not duplicate it.

After all writes succeed, complete the command with its original result.
There is no all-or-nothing batch guarantee. If a write or completion response
fails, a prefix may already have been saved. WorkforceCommandError reports
the confirmed write count and total; the interrupted row might also have
been saved. Retry the same command and input to resume the persisted plan.
Never rerun the business calculation against changed records as a retry.
If an expected revision no longer matches, retain the already published rows,
report the conflict, and let the caller decide a new corrective command.
Unrelated work can continue while a command is pending.

Reviews retain their exact observed entries and input references. A concurrent
fact change can make the result stale as soon as it is saved; freshness is
computed against current relevant facts. Approval is not a scope lock.

Tracked leave accounts add one entity type. They use the ordinary
record-revision/history contract, not a second financial store. Each
leave request publishes its capacity reservation revision before its
uniquely identified exception. Concurrent requests must not both succeed
against one account revision. Missing linked exceptions are conservatively
reserved until exact command resumption; terminal exception states release
the capacity logically without a second cross-row debit. Store selectors
dutyIds and assignmentIds support bounded complete-duty constraint reads
on their respective scalar fields.

## Optional atomic commands

An atomic adapter accepts the same CommandPlan in executeAtomic and returns
a CompletedCommandReceipt. It checks the command key within the transaction:
an existing matching command returns its original result, and changed input
conflicts. Otherwise it applies the same ordered row revision, uniqueness,
arrangement and evidence checks as the optimistic adapter.

All changed rows, their history and the completed receipt must publish or
roll back together. Do not persist a pending optimistic plan or run a separate
optimistic write path. Native bulk writes are permitted if they preserve the
same ordered invariants. An atomic adapter does not promise arbitrary unique
key exchanges that would fail those ordered checks.

A known rejected command leaves no partial writes or receipt. A lost or
ambiguous commit response must throw; retry the exact command identity and
input to recover a committed result. Never automatically retry it through
the optimistic path. The atomic adapter returns only completed receipts.

Atomic execution applies to publication of one command, not the preceding
reads, calculation, unrelated work, or downstream effects. Reviews can still
become stale during publication. No global generation, scope-wide lock or
cross-command read snapshot is needed.

createMemoryStore() selects the optimistic reference adapter.
createMemoryStore({ guarantee: 'atomic' }) selects the atomic reference
adapter; its synchronous rollback journal is limited to the changed rows.

## Reusable adapter conformance

Use the separate, development-only package subpath in an isolated fresh store:

```ts
import { runWorkforceStoreConformance } from '@workforceonce/core/conformance';

const result = await runWorkforceStoreConformance({
  createStore: () => createTestStore(),
  disposeStore: (store) => closeTestStore(store),
});
```

The runner writes synthetic records to dedicated conformance scopes. Never
point it at a live database. It discovers the store's guarantee, runs the
same canonical selector, pagination, revision, receipt, concurrent ownership,
failure and full facade round-trip tests, and returns named passed cases. It
throws a named case failure and runs optional cleanup in either outcome.

The suite validates observable adapter behavior. It does not prove native
index plans, real process failure durability, or multi-process distributed
coordination. Durable consumers must supplement it with those host-specific
checks. The runtime entry point does not import this module.

## Host responsibilities

- Authorize scope and operation, supply a trustworthy clock and typed plain data.
- Use durable command identities, bounded queries and indexed uniqueness checks.
- Exclude competing writes to the same record or claimed key. Preserve raw
  event ownership even after attendance is voided.
- Preserve audit, history, command plans and receipts through retention/backup.
- Retry with unchanged input and command ID; do not silently change revisions.
- Test response loss, concurrent unrelated and conflicting mutations, history
  and exact retry against the actual durable adapter; test interrupted prefixes
  in optimistic mode or rollback in atomic mode.

The sources selector matches any selected source identity; activityIds,
locationIds and states select scalar fields. eventIds selects records
referencing any requested raw event. rosterDateRange is a half-open local-date
range independent of physical overlap. These selectors combine with AND.

No specific database or storage engine is required.
