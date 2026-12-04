# Storage contract

Implement the six WorkforceStore methods: read, command, prepare, write,
complete and history. Types are exported from the package root and ./storage.

## Reads

Read named, bounded current-row pages with ordinary indexed predicates. All
predicates are ANDed; empty selector arrays match no rows. Interval overlap
uses start < query.end and end > query.start; open attendance has no finite
end. Point events include the lower boundary and exclude the upper boundary.

Rows are ordered by ID using ordinary string ordering. afterId is exclusive.
The facade fetches necessary pages, with a 100,000-row limit per internal
lookup. No organization-wide snapshot token or generation is required.
Concurrent writes can affect later pages; a fresh calculation can detect
changed relevant inputs. Do not promise a database snapshot.

Index scope, identity, person/engagement, interval boundaries, roster date,
activity, location, state, source, raw event, occurrence and history lookups.
Use actual indexed selectors, not a scan through opaque values. The reference
memory adapter is for tests and small embedded workloads.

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

## Host responsibilities

- Authorize scope and operation, supply a trustworthy clock and typed plain data.
- Use durable command identities, bounded queries and indexed uniqueness checks.
- Exclude competing writes to the same record or claimed key. Preserve raw
  event ownership even after attendance is voided.
- Preserve audit, history, command plans and receipts through retention/backup.
- Retry with unchanged input and command ID; do not silently change revisions.
- Test interrupted writes, response loss, concurrent unrelated and conflicting
  mutations, history recovery and exact retry against the actual durable adapter.

The sources selector matches any selected source identity; activityIds,
locationIds and states select scalar fields. eventIds selects records
referencing any requested raw event. rosterDateRange is a half-open local-date
range independent of physical overlap. These selectors combine with AND.

No specific database or storage engine is required.
