# Domain semantics

## Facts and time

Inputs are immutable plain typed data. Scope identifiers isolate independent organizations; person and engagement identifiers are opaque. Assignments describe plans, records actual work, and events raw evidence. Rescheduling never edits attendance. Confirming planned work captures exact intervals and the assignment revision.

Physical intervals use integer epoch milliseconds, half-open [startMs,endMs). Local date ranges are also half-open. Roster date remains separate from physical date. Recurrence uses its original anchor; untilDate is exclusive. Weekly cadence uses consecutive seven-day blocks from anchorDate, filtered by weekdays. Authored local times reject gaps/folds unless earlier/later disambiguation is requested.

Worked time is the union of active intervals after subtracting all breaks per record. Paid breaks remain breaks and receive time credit by default. A policy with creditPaidBreaks false excludes them from credited time without changing their observed paid designation. Overtime counts active worked time by default; configured selections may use other reconciled categories. Simultaneous active work takes precedence over a break on another record. Standby is measured independently and is never added to activation as physical work. Activity/location/code totals can overlap and must not be summed as person totals. These physical and contractual classifications
are first calculated per person and engagement.

Person summaries separately union published active assignments, published
standby assignments, closed current active attendance and observed standby
(all after their respective breaks) across the person's selected engagements. Standby remains independent of active work.
The overlappingPlannedWorkMs and overlappingWorkedMs quantities count elapsed time
covered by two or more distinct engagements once, including when three or more
overlap. Planned and actual cross-engagement overlaps are nonblocking advisories
with person, interval and source IDs. No overtime, contractual credit or leave
is aggregated at person level. Selecting specific engagements limits both the
person summaries and overlap checks to that selection. An engagement-specific
review depends only on its selected facts; another engagement's change does not
invalidate it.

## Planning observations

Availability, qualifications and staffing demand can remain entirely
caller-owned. They are not attendance facts and do not create expected
work, leave credit or entitlement. A planning evaluation selects actual
planned assignment pieces within a window (drafts optionally included),
subtracts their breaks and compares them with supplied availability and
approved exceptions. Person-wide and engagement-specific availability
restrictions intersect. Approved exceptions affect only their engagement.
Qualification requirements use person tags, not inferred qualifications
from assignment labels.

Each staffing requirement independently counts distinct people on
matching intervals, then counts the eligible subset after explicit
restrictions. Staffing requirements do not allocate mutually exclusive
slots. Overlapping active plans for a person are separate findings;
standby remains a separate work kind. Checks retain supporting record
identities and considered revisions, do not mutate facts, and carry no
enforcement severity. No additional persistent entity is required.

## Accounting

Only published assignments create expected work. Draft/cancelled plans do not imply absence. Open records produce blocking issues without invented end times. Missing records mean unresolved attendance, never automatic absence.

Approved date-based leave resolves through expected active intervals, excluding breaks. A working day is not 24 hours of leave. Resolve expected intervals across the entire approved date-based exception before clipping its quantities to the engagement's accounting context. Without expected intervals anywhere in that exception, date-based leave needs explicit reconciliation. Actual work intersecting approved leave remains recorded and produces a blocking conflict; overlapping exception codes cannot silently double credit time. Requested leave has no credited effect.

Calendars require seven explicit weekday classifications and apply dated overrides. Arrangements apply from effectiveFrom inclusive to effectiveTo exclusive; at most one applies per engagement/local date. Work without an arrangement or configured policy is counted as unclassified without invented thresholds; absent optional configuration is advisory, not an operational or approval barrier. Unknown day classifications are null. An optional weeklyTargetMinutes is a contractual target, distinct from overtime thresholds and published planned time. It does not fabricate daily expected work or absence.

Overtime rules use fixed exact minutes or the published active union in a
complete local-day or longer-period bucket. Longer periods are weeks,
calendar months or anchored whole-week blocks. Counted categories and
overtime-eligible categories are independent, with eligibility restricted to
counted time. Count-only quantities reserve threshold capacity first by
default, or advance the counter chronologically when configured.

Valuation selects at most one category per instant: active work, then an
unambiguous approved exception, then an agreed break, then standby. Disputed
breaks are excluded. Independent physical and credited quantities are
preserved. Authored designated overtime bypasses automatic counters. Daily
overtime is allocated first; only actually allocated daily/designated
overtime is excluded from the longer-period count. Named tiers partition
allocated overtime by cumulative duration per rule/bucket. No instant is
allocated overtime twice. Active regular, unclassified and worked overtime
partition active worked time; total overtime can include other eligible
categories.

Complete relevant local days/periods are evaluated independently per
engagement before report clipping. A wider shared fetch envelope does not
enlarge another engagement's accounting context. An incompatible
longer-period rule, counting boundary, timezone or calendar change within
a counting period produces a blocking policy conflict. Different effective
daily rules may apply on different days without resetting an otherwise
unchanged longer-period rule. Relevant future plan and count-only evidence
can affect earlier report quantities and review freshness.

Time-window labels and activity codes are additive dimensions. Lateness tolerances only flag discrepancies, never round time. Arrival warnings require the original required arrival boundary to be within the fetched context; clipping an overnight assignment at midnight never invents a new arrival.

A logical duty may contain multiple physical segments. Group by duty identity
within a person/engagement, count planned segments separately, and count
attended duties when closed positive active or standby observation exists,
and worked duties when positive active work exists. Shared duty IDs deduplicate
mixed work/standby contributions. Roster-date attribution is independent of
physical time classification. Counts do not certify completion of an entire
duty or entitlement to compensation.

## Paid status and credited quantities

Leave and absence represent different facts: authorized time off versus
recorded nonattendance. Paid status is explicit for both and is independent
of the reason code. The host may use configured reason types to select paid
status and any salary fractions.

Within one engagement, creditedMs is the sum of workedMs, creditedBreakMs,
paidLeaveMs and paidAbsenceMs. Credit is assigned at most once per instant.
Active work retains priority over conflicting exception evidence; an approved paid
exception takes credit priority over paid breaks. Conflicting paid/unpaid
break evidence is counted in disputedBreakMs instead of paidBreakMs and
receives no break credit. Source references and issues retain the disagreement.
paidBreakMs denotes agreed paid time, not necessarily credited break time.
WorkEntry.paid is null for active work, standby or disputed break treatment.
Standby itself receives no automatic credit; retain its separate duration
for host compensation rules.

These are explicit library quantities, not statutory definitions of hours
worked or pay entitlement. Overtime can count or classify selected breaks,
leave, absence and standby independently of credit. No wage fractions or
jurisdiction-specific defaults are inferred. The bounded valuation rules do
not implement an arbitrary enterprise rule graph or cumulative premium
decisions across multiple separate rules.

## Derived labels, constraints and entitlement capacity

Derived time codes are additive classifications of reconciled primary
fragments. They select original time classes/categories, authored/window
codes, day kinds or tier names, never other derived codes. Each counter
belongs to its own local date/period and counts only matching time. Complete
tag buckets and upstream primary counting buckets must be read before
clipping. The original physical, credit and overtime partitions remain
unchanged.

Work constraints are an explicit independent read-only evaluation of planned
or observed facts. They use physical unions, complete local counting
buckets and preceding rest/streak context. Minimum-break checks additionally
load target logical-duty identities and their full physical envelopes.
Constraint findings have no enforcement severity. The host owns policy
selection and publication authorization. A check is
not a concurrency lock or a persisted review.

Entitlement accounts carry dated grants and explicit reservation allocations.
They are independent of physical and credited time. An account mutation
uses its exact row revision, so concurrent commands cannot reserve the same
capacity. A tracked leave request reserves first and publishes the exception
second. Unique reserved exception IDs cannot be created by ordinary
exceptions.record. Missing exception rows retain reservations until exact
command recovery; terminal exception state releases capacity. Approval
requires no second debit. Grant adjustments/carry-forward cannot consume
already reserved capacity. Expiry and accrual are effective-dated;
the host supplies the entitlement amounts, units and legal policy.
Account history and exception history retain the evidence without adding
a balance lookup to ordinary time calculations.

## Mutations and review

Every command has an actor (optionally bound once) and idempotency key. Updates require the exact revision. Related changes use one ordered command plan. Optimistic stores save it and resume a persisted prefix after interruption; optional atomic stores publish the command, its history and completed receipt together. Neither requires a cross-command snapshot. Raw events are immutable; actual-work corrections create revisions with reasons. Reusing a command key with changed input is an error.

Review captures calculated entries, totals, context and exact input revisions. A review preserves the observed result; it may already be stale when published. Freshness compares the complete relevant fact set, including late insertions and calendar/policy changes. Historical approved results remain available after correction; reopening does not erase previous versions. Downstream financial systems consume an approved snapshot.

The host authenticates actors and permissions. The library enforces transitions and consistency preconditions. Ordinary reads use bounded indexed queries. Pure calculations require a declared complete context; normal approval cannot accept unresolved blocking issues without an explicit, reasoned acknowledgement of the exact input identity. Granular bulk review skips unresolved engagements and preserves all evidence.

## Public references

- [RFC 5545](https://www.rfc-editor.org/rfc/rfc5545): recurrence and local time. This library supports a documented subset, not all iCalendar rules.
- [INRC-II](https://doi.org/10.1007/s10479-018-2816-0): historical context across planning boundaries.
- [Temporal semantics](<https://doi.org/10.1016/0306-4379(96)00017-8>): effective date and recorded revision are distinct.

## Design references for time semantics

- [Square Labor: Break](https://developer.squareup.com/reference/square/objects/break)
  and [BreakType](https://developer.squareup.com/reference/square/objects/BreakType):
  explicit recorded paid treatment and reusable break definitions.
- [Microsoft Graph shiftActivity](https://learn.microsoft.com/en-us/graph/api/resources/shiftactivity?view=graph-rest-1.0):
  activity code and paid status are independent.
- [SAP time valuation types](https://help.sap.com/docs/successfactors-employee-central/implementing-time-management-in-sap-successfactors/valuation-types?locale=en-US)
  and [Oracle time categories](https://docs.oracle.com/en/cloud/saas/human-resources/faitl/how-time-categories-work-in-a-time-rules.html):
  time categories and threshold/valuation rules are distinct concepts.
- [ILO working-time measurement](https://www.ilo.org/resource/resolution-concerning-measurement-working-time-0)
  and [OECD hours worked](https://www.oecd.org/en/publications/oecd-compendium-of-productivity-indicators-2019_b2774f97-en/full-report/component-40.html):
  paid-for, actual and contractual time require distinct definitions.
- [Frappe HR leave types](https://docs.frappe.io/hr/leave-type):
  leave payment treatment and partial salary calculations are separate from
  the underlying absence duration.

These sources inform terminology and separation of responsibilities, not a
claim of parity with the referenced systems or legal compliance.

Additional valuation references:

- [SAP duration time recording example](https://help.sap.com/docs/successfactors-employee-central/implementing-time-management-in-sap-successfactors/time-recording-profile-for-duration-time-recording-variant):
  schedule-derived thresholds, selected input groups, explicit overtime and
  overtime quantity tiers.
- [SAP flexible valuation periods](https://help.sap.com/docs/successfactors-employee-central/implementing-time-management-in-sap-successfactors/flexible-periods-in-time-valuation):
  multi-week and longer reporting/valuation periods.

The typed rules implement the documented bounded subset; they do not claim
full product parity or legal compliance.

- [Frappe HR leave allocation](https://docs.frappe.io/hr/leave-allocation),
  [carry-forward and expiry](https://docs.frappe.io/hr/leave-management/help-articles/how-do-i-set-up-carry-forward-and-expiry-of-unused-leave),
  and [leave ledger](https://docs.frappe.io/hr/leave-ledger-report): dated
  grants, earned allocations, reservations/consumption and expiry informed
  the separate entitlement domain.
