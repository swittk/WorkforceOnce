# Storage contract

Implement the four WorkforceStore methods: read, command, commit and history.
Their types are exported from the package root and the ./storage subpath.

## Reads

A read returns named paginated result sets from one coherent scope snapshot.
All predicates are ANDed. Empty selector arrays match no rows. Interval overlap
uses start < query.end and end > query.start; an open record has no finite end.
Point events include the lower boundary and exclude the upper boundary.

Rows are ordered by ID using ordinary string ordering; afterId is exclusive.
Keep the returned snapshot token for subsequent pages. A stale snapshot must
fail with SNAPSHOT_CONFLICT instead of mixing versions. The facade retrieves
all needed pages, with a 100,000-row limit per internal lookup.

The token must guard changed input membership, including late insertions.
A monotonically increasing per-scope generation is a valid implementation;
it may conservatively conflict on unrelated writes.

Configuration lookups use explicit IDs. Person/engagement and time predicates
bound operational facts. Use native indexes for scope, identity, person,
engagement, interval boundaries, roster date, activity, location, state, source, raw-event ownership,
pattern occurrence and revision history.
The reference adapter indexes identity/person/activity/location/state/source/pattern/event ownership and filters selected buckets for overlap. It does not claim database-scale indexing.

## Commits

In one transaction:

1. Check the command receipt. Matching command ID and exact payload key returns
   the original result, even with stale supplied revisions. Changed input under
   the same command ID fails with IDEMPOTENCY_CONFLICT.
2. Validate the expected scope snapshot and every entity revision.
3. Enforce source, raw-event ownership and pattern-occurrence uniqueness within scope/table.
   Check the final batch state so an atomic exchange can succeed.
4. Write current entities, historical revisions with audit information and the
   exact result receipt atomically. Rejection writes none of these.

New entities have revision 1. Updates increment it by exactly one. One command
changes an entity at most once. Historical values and audits are immutable.

A transaction must enforce the revision, snapshot, receipt and uniqueness checks against concurrent writers. Ordinary read-committed checks alone are insufficient. Use a serialized scope transaction, serializable isolation with conflict retries, or equivalent locking/conditional writes and database uniqueness constraints. Preserve atomic exchanges by checking the final batch state. Sequential unconditional saves cannot safely implement a swap or an approved snapshot.
If the backing service lacks suitable transactions, put the commit operation
behind a server-side authority that provides them.

## Host responsibilities

- Authenticate and authorize the scope and operation.
- Supply correctly typed immutable plain data and a trustworthy clock.
- Use bounded selectors and native indexes.
- Preserve history, receipts and source identities through retention/backup.
- Retry a snapshot conflict with the same command ID and unchanged semantic
  input; do not silently change an expected entity revision.
- Decide retention, encryption, backup and external-data adoption policy.

This draft has no database-specific adapter. Run the storage conformance suite
against each durable adapter and add real concurrent-transaction tests for that
database before adoption.

The sources selector matches any selected source identity; activityIds, locationIds and states select matching scalar fields. All selectors combine with AND. Named result sets may be fetched together and paginated under one snapshot. The eventIds selector returns records referencing any selected event. The
rosterDateRange selector is a half-open local-date range; it is independent of
physical overlap. Event references remain reserved across record revisions, including voided records, so raw evidence cannot silently be reused. A revision cannot drop an existing raw-event reference.
