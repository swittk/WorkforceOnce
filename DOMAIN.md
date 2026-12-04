# Domain semantics

## Facts and time

Inputs are immutable plain typed data. Scope identifiers isolate independent organizations; person and engagement identifiers are opaque. Assignments describe plans, records actual work, and events raw evidence. Rescheduling never edits attendance. Confirming planned work captures exact intervals and the assignment revision.

Physical intervals use integer epoch milliseconds, half-open [startMs,endMs). Local date ranges are also half-open. Roster date remains separate from physical date. Recurrence uses its original anchor; untilDate is exclusive. Weekly cadence uses consecutive seven-day blocks from anchorDate, filtered by weekdays. Authored local times reject gaps/folds unless earlier/later disambiguation is requested.

Worked time is the union of active intervals after subtracting all breaks per record. Paid breaks remain breaks; an include policy credits them separately. Thresholds use physical worked time only. Simultaneous active work takes precedence over a break on another record. Standby is measured independently and is never added to activation as physical work. Activity/location/code totals can overlap and must not be summed as person totals.

## Accounting

Only published assignments create expected work. Draft/cancelled plans do not imply absence. Open records produce blocking issues without invented end times. Missing records mean unresolved attendance, never automatic absence.

Approved date-based leave resolves through expected active intervals, excluding breaks. A working day is not 24 hours of leave. Resolve expected intervals across the entire approved date-based exception before clipping its quantities to the engagement's accounting context. Without expected intervals anywhere in that exception, date-based leave needs explicit reconciliation. Actual work intersecting approved leave remains recorded and produces a blocking conflict; overlapping exception codes cannot silently double credit time. Requested leave has no credited effect.

Calendars require seven explicit weekday classifications and apply dated overrides. Arrangements apply from effectiveFrom inclusive to effectiveTo exclusive; at most one applies per engagement/local date. Work without an arrangement is counted without thresholds, with an issue before approval. Weekly expected hours are expectations, distinct from overtime limits.

Daily overtime is allocated chronologically beyond its daily threshold. Weekly overtime is then allocated beyond its weekly threshold from the remaining non-daily-overtime work. No minute receives both classifications. Complete relevant local days/weeks are evaluated independently for each engagement before report clipping. A wider shared fetch envelope does not enlarge another engagement's accounting context. A weekly threshold, week-start, timezone or calendar change within one counting week produces a policy conflict. These rules are configurable accounting semantics, not statutory compliance.

Time-window labels and activity codes are additive dimensions. Lateness tolerances only flag discrepancies, never round time. Arrival warnings require the original required arrival boundary to be within the fetched context; clipping an overnight assignment at midnight never invents a new arrival.

## Mutations and review

Every command has an actor and idempotency key. Updates require the exact revision. Related changes publish atomically. Raw events are immutable; actual-work corrections create revisions with reasons. Reusing a command key with changed input is an error.

Review captures calculated entries, totals, context and exact input revisions. Freshness compares the complete relevant fact set, including late insertions and calendar/policy changes. Historical approved results remain available after correction; reopening does not erase previous versions. Downstream financial systems consume an approved snapshot.

The host authenticates actors and permissions. The library enforces transitions and consistency preconditions. Ordinary reads use bounded indexed queries. Pure calculations require a declared complete context; final approval cannot accept blocking issues.

## Public references

- [RFC 5545](https://www.rfc-editor.org/rfc/rfc5545): recurrence and local time. This library supports a documented subset, not all iCalendar rules.
- [INRC-II](https://doi.org/10.1007/s10479-018-2816-0): historical context across planning boundaries.
- [Temporal semantics](<https://doi.org/10.1016/0306-4379(96)00017-8>): effective date and recorded revision are distinct.
