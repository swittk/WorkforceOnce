/** Immutable plain-data types. Physical intervals and quantities use integer epoch milliseconds. */
export type LocalDate = string;
/** Classification of a local day by the configured calendar, not by law. */
export type DayKind = 'workday' | 'rest-day' | 'holiday';
/** Active work versus standby; standby is not added to active worked time. */
export type WorkKind = 'active' | 'standby';
/** A nonempty half-open physical interval: start inclusive, end exclusive, integer epoch milliseconds. */
export interface Interval {
  readonly startMs: number;
  readonly endMs: number;
}
/** An explicit pause within a planned or observed interval. */
export interface BreakInterval extends Interval {
  /** Explicit paid designation, independent of physical work and overtime eligibility. */
  readonly paid: boolean;
}
/** Stable external identity used to deduplicate imports within a resource and scope. */
export interface SourceRef {
  readonly system: string;
  readonly id: string;
}
/** Persisted record identity and library-managed revision/audit timestamps. */
export interface Entity {
  /** Stable logical record ID, normally supplied by the application on creation. */
  readonly id: string;
  /** Tenant/workspace ID supplied by the bound facade. */
  readonly scopeId: string;
  /** Starts at 1 and increases on each saved change. Pass the displayed value as expectedRevision when editing. */
  readonly revision: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}
/**
 * Local-clock segment relative to the authored roster date. Use day offsets for overnight/split
 * work; do not infer overnight from reversed clocks.
 */
export interface LocalInterval {
  readonly startMinute: number;
  readonly startDayOffset: number;
  readonly endMinute: number;
  readonly endDayOffset: number;
}
/** A recurring work segment, including optional planned pauses. */
export interface LocalSegment extends LocalInterval {
  readonly kind: WorkKind;
  readonly breaks?: readonly {
    readonly startMinute: number;
    readonly endMinute: number;
    readonly startDayOffset: number;
    readonly endDayOffset: number;
    readonly paid: boolean;
  }[];
}
/** Reusable work category (for example clinic or ward duty), optionally with default local-clock segments. */
export interface WorkActivityDefinition extends Entity {
  readonly code: string;
  readonly name: string;
  readonly kind: WorkKind;
  readonly classificationCodes: readonly string[];
  readonly defaultSegments?: readonly LocalSegment[];
}
/** Working-day, rest-day and holiday classifications with dated overrides. */
export interface WorkCalendar extends Entity {
  /** Sunday=0; supply all seven days explicitly. */
  readonly week: readonly DayKind[];
  readonly overrides: Readonly<
    Record<LocalDate, { readonly kind: DayKind; readonly name?: string }>
  >;
}
/** A policy-supplied clock-window label, not a wage or overtime threshold. */
export interface TimeWindow {
  readonly code: string;
  readonly startMinute: number;
  readonly endMinute: number;
  readonly dayKinds?: readonly DayKind[];
}
/** Reconciled time categories. A physical instant enters overtime counting at most once. */
export type TimeCategory =
  | 'work'
  | 'standby'
  | 'paid-break'
  | 'unpaid-break'
  | 'paid-leave'
  | 'unpaid-leave'
  | 'paid-absence'
  | 'unpaid-absence';

/** Select a category, optionally restricted to any of the named attribution codes. */
export interface TimeSelection {
  readonly category: TimeCategory;
  readonly codes?: readonly string[];
}
/** Cumulative allocated overtime limit (minutes); the final tier must have no limit. */
export interface OvertimeTier {
  readonly code: string;
  readonly upToMinutes?: number;
}
/**
 * Classify counted time above a threshold. 'planned' uses the union of
 * published active assignments (excluding breaks) in the complete bucket.
 * Count and eligible both default to active work. Eligible is intersected
 * with count; count-only time advances the threshold but cannot earn overtime.
 */
export interface OvertimeRule {
  readonly thresholdMinutes: number | 'planned';
  readonly count?: readonly TimeSelection[];
  readonly eligible?: readonly TimeSelection[];
  /** Count-only time reserves threshold capacity first by default, or counts in chronological order. */
  readonly countOnlyOrder?: 'first' | 'chronological';
  readonly tiers?: readonly OvertimeTier[];
}
/** Local calendar week (default), calendar month, or anchored whole-week blocks. */
export type OvertimePeriod =
  | { readonly kind: 'week' }
  | { readonly kind: 'month' }
  | { readonly kind: 'fixed-weeks'; readonly weeks: number; readonly anchorDate: LocalDate };
export interface PeriodOvertimeRule extends OvertimeRule {
  /** Omit for a local calendar week. */
  readonly period?: OvertimePeriod;
}
/** Authored work labels that bypass automatic thresholds, without double counting. */
export interface DesignatedOvertime {
  readonly codes: readonly string[];
  readonly tierCode?: string;
}
export type TimeClass =
  | 'regular'
  | 'daily-overtime'
  | 'period-overtime'
  | 'designated-overtime'
  | 'unclassified';

/** Additional classification of already reconciled time. No cascading rules or monetary rates. */
export interface DerivedTimeCode {
  readonly code: string;
  readonly select: {
    /** 'overtime' selects all three allocated overtime classes; omit for any reconciled category. */
    readonly timeClass?: TimeClass | 'overtime';
    readonly categories?: readonly TimeSelection[];
    readonly dayKinds?: readonly DayKind[];
    readonly overtimeTiers?: readonly string[];
  };
  /** Tag the selected time after this cumulative threshold; defaults to zero. */
  readonly afterMinutes?: number;
  /** Counting bucket; defaults to a local day. */
  readonly period?: OvertimePeriod | { readonly kind: 'day' };
}

/** Time quantities and overtime rules; no monetary rates or statutory defaults. */
export interface WorkTimePolicy extends Entity {
  /** Optional local-day overtime calculation. */
  readonly dailyOvertime?: OvertimeRule;
  /** Optional longer-period calculation, excluding time already allocated daily/designated overtime. */
  readonly periodOvertime?: PeriodOvertimeRule;
  /** Explicitly designated actual work, allocated before threshold calculations. */
  readonly designatedOvertime?: DesignatedOvertime;
  /** Independent, additive labels on classified quantities. */
  readonly derivedTimeCodes?: readonly DerivedTimeCode[];
  /** Calendar-week start: Sunday=0 through Saturday=6. Ignored for monthly or anchored blocks. */
  readonly weekStartsOn: number;
  /** Include undisputed paid breaks in credited time; defaults true on creation. Does not affect overtime. */
  readonly creditPaidBreaks: boolean;
  /** Advisory lateness tolerance; does not round or change actual elapsed time. */
  readonly latenessToleranceMinutes: number;
  /** Clock-window attribution labels applied during calculation. */
  readonly windows: readonly TimeWindow[];
}
/**
 * Effective-dated configuration for one working relationship: time zone, calendar,
 * time policy and optional weekly target. Not a job title, roster or pay-rate record.
 */
export interface WorkArrangement extends Entity {
  readonly personId: string;
  /**
   * Independent working relationship whose contractual time quantities are calculated
   * separately. Usually one default per person; do not split by department,
   * activity, location or rate unless separate accounting is actually required.
   */
  readonly engagementId: string;
  /** Inclusive local date of applicability. */
  readonly effectiveFrom: LocalDate;
  /** Exclusive local date of applicability; omit for no known end. */
  readonly effectiveTo?: LocalDate;
  readonly timeZone: string;
  readonly calendarId?: string;
  readonly policyId?: string;
  /** Optional contractual weekly target, in minutes. Published plans remain expected regardless. */
  readonly weeklyTargetMinutes?: number;
}
/**
 * Concrete planned work. Only published active portions establish expected work; actual attendance
 * is separate.
 */
export interface WorkAssignment extends Entity, Interval {
  readonly personId: string;
  readonly engagementId: string;
  readonly activityId?: string;
  readonly locationId?: string;
  /** Authored duty date, which may differ from the physical start date for overnight work. */
  readonly rosterDate: LocalDate;
  readonly timeZone: string;
  readonly kind: WorkKind;
  readonly breaks: readonly BreakInterval[];
  /** Caller-defined attribution labels; not automatic overtime classes. */
  readonly classificationCodes: readonly string[];
  /** Draft is tentative; published contributes to planned quantities; cancelled retains history but is not planned. */
  readonly state: 'draft' | 'published' | 'cancelled';
  readonly source?: SourceRef;
  readonly patternId?: string;
  readonly occurrenceKey?: string;
  /** Groups physical segments belonging to one authored duty occurrence. */
  readonly dutyId?: string;
}
/** Recurring rule for creating concrete assignments; editing it does not rewrite materialized occurrences. */
export interface WorkPattern extends Entity {
  readonly personId: string;
  readonly engagementId: string;
  readonly activityId?: string;
  readonly locationId?: string;
  readonly timeZone: string;
  readonly anchorDate: LocalDate;
  /** Exclusive last roster date. */
  readonly untilDate?: LocalDate;
  readonly recurrence: {
    readonly frequency: 'daily' | 'weekly';
    readonly interval: number;
    readonly weekdays?: readonly number[];
  };
  readonly segments: readonly LocalSegment[];
  readonly classificationCodes: readonly string[];
  readonly excludedDates: readonly LocalDate[];
  readonly overrides: Readonly<Record<LocalDate, readonly LocalSegment[] | null>>;
  readonly disambiguation: 'reject' | 'earlier' | 'later';
}
/** Immutable raw check-in/out or break evidence, before reconciliation into actual attendance. */
export interface WorkEvent extends Entity {
  readonly personId: string;
  readonly engagementId: string;
  readonly atMs: number;
  readonly type: 'check-in' | 'check-out' | 'break-start' | 'break-end';
  readonly paid?: boolean;
  readonly source: SourceRef;
}
/**
 * Observed attendance, with breaks, optional planned-work reference and evidence. Open or voided
 * records do not contribute completed worked time.
 */
export interface WorkRecord extends Entity {
  readonly personId: string;
  readonly engagementId: string;
  readonly startMs: number;
  /** Null means unfinished attendance; no check-out time is invented. */
  readonly endMs: number | null;
  readonly kind: WorkKind;
  /** Actual pauses, not inferred from the linked assignment. */
  readonly breaks: readonly BreakInterval[];
  /** An unfinished pause; the record remains unresolved. */
  readonly pendingBreak?: { readonly startMs: number; readonly paid: boolean };
  readonly assignmentId?: string;
  /** Revision of the linked assignment when the observation was recorded; not the attendance record revision. */
  readonly assignmentRevision?: number;
  readonly activityId?: string;
  readonly locationId?: string;
  readonly rosterDate?: LocalDate;
  readonly timeZone?: string;
  readonly dutyId?: string;
  readonly classificationCodes: readonly string[];
  /** How attendance was obtained and its retained source identity. */
  readonly evidence: {
    readonly kind: 'manual' | 'confirmation' | 'events' | 'import';
    readonly eventIds?: readonly string[];
    readonly source?: SourceRef;
  };
  /** Voided attendance is excluded from quantities but retains history and raw evidence ownership. */
  readonly state: 'current' | 'voided';
  readonly issues?: readonly WorkIssue[];
}
/**
 * Explicit leave or absence request/decision. Approved local-date exceptions resolve through
 * expected active work.
 */
export interface WorkException extends Entity {
  readonly personId: string;
  readonly engagementId: string;
  /** Leave is authorized time off; absence records nonattendance. Neither implies paid status. */
  readonly type: 'leave' | 'absence';
  readonly code: string;
  /** Explicit recorded paid status, independent of leave/absence type. */
  readonly paid: boolean;
  readonly period:
    | ({ readonly kind: 'interval' } & Interval)
    | {
        readonly kind: 'dates';
        readonly startDate: LocalDate;
        readonly endDate: LocalDate;
        readonly timeZone: string;
      };
  readonly state: 'requested' | 'approved' | 'rejected' | 'cancelled';
  /** Reserved entitlement quantity, created exclusively by leaveBalances.request. */
  readonly leaveBalance?: { readonly accountId: string; readonly quantity: number };
}
/** Discrepancies in resolving recorded attendance and configured time policy. */
export type EventIssueCode =
  | 'DUPLICATE_CHECK_IN'
  | 'UNPAIRED_EVENT'
  | 'DUPLICATE_BREAK_START'
  | 'UNPAIRED_BREAK_END'
  | 'INVALID_BREAK'
  | 'INVALID_CHECK_OUT'
  | 'UNCLOSED_BREAK';

export type CalendarIssueCode =
  | 'missing-arrangement'
  | 'overlapping-arrangements'
  | 'unconfigured-policy'
  | 'missing-policy'
  | 'unconfigured-calendar'
  | 'missing-calendar';

/** Stable, exhaustive codes for library-produced reconciliation findings. */
export type WorkIssueCode =
  | EventIssueCode
  | CalendarIssueCode
  | 'late-arrival'
  | 'unexplained-attendance'
  | 'overlapping-exceptions'
  | 'work-exception-conflict'
  | 'break-treatment-conflict'
  | 'incomplete-attendance'
  | 'unresolved-leave'
  | 'unresolved-absence'
  | 'unreconciled-event'
  | 'period-policy-conflict'
  | 'derived-policy-conflict'
  | 'cross-engagement-plan-overlap'
  | 'cross-engagement-work-overlap';

/** A time-reconciliation discrepancy. Blocking issues require resolution or
 * explicit acknowledgement for review; independent constraints do not use this type. */
export interface WorkIssue {
  readonly code: WorkIssueCode;
  readonly severity: 'warning' | 'blocking';
  readonly message: string;
  readonly personId?: string;
  readonly engagementId?: string;
  readonly sourceIds: readonly string[];
  readonly interval?: Interval;
}
/** Exact persisted revision used to calculate or review time. */
export interface InputReference {
  readonly table: FactTable;
  readonly id: string;
  readonly revision: number;
}
/**
 * One classified physical interval. Attribution dimensions may overlap, but worked time is counted
 * once within an engagement.
 */
export interface WorkEntry extends Interval {
  readonly personId: string;
  readonly engagementId: string;
  readonly kind: 'work' | 'standby' | 'break' | 'leave' | 'absence';
  readonly timeClass: TimeClass | null;
  /** Configured overtime quantity label, not a pay rate. */
  readonly overtimeTier?: string;
  /** Calculated labels, separate from authored and clock-window codes. */
  readonly derivedCodes?: readonly string[];
  readonly quantityMs: number;
  readonly creditedMs: number;
  readonly dayKind: DayKind | null;
  readonly localDate: LocalDate;
  /** Declared break/exception paid status; null for active work, standby or disputed break treatment. */
  readonly paid: boolean | null;
  readonly codes: readonly string[];
  readonly activityIds: readonly string[];
  readonly locationIds: readonly string[];
  readonly sourceIds: readonly string[];
  readonly policyId?: string;
  readonly policyRevision?: number;
}
/**
 * Quantities for one person and one engagement. This is not a payslip or a cross-engagement
 * elapsed-time total.
 */
export interface WorkSummary {
  readonly personId: string;
  readonly engagementId: string;
  /** Published active planned time after planned breaks, unioned within the engagement. */
  readonly plannedWorkMs: number;
  /** Published standby after planned breaks, independently unioned. */
  readonly plannedStandbyMs: number;
  /** Closed current active attendance after actual breaks, unioned within the engagement. */
  readonly workedMs: number;
  /**
   * Active work plus credited paid breaks and approved paid leave/absence, without
   * double credit for overlaps. Not a wage, overtime basis or payroll entitlement.
   */
  readonly creditedMs: number;
  /** Active work not allocated overtime under a resolved policy. */
  readonly regularMs: number;
  /** Worked time without a resolved policy; never assume it is regular or overtime. */
  readonly unclassifiedMs: number;
  /** All time allocated by the daily rule (may include eligible nonwork categories). */
  readonly dailyOvertimeMs: number;
  /** All time allocated by the longer-period rule, excluding daily/designated overtime. */
  readonly periodOvertimeMs: number;
  /** Active work explicitly designated overtime by the configured authored labels. */
  readonly designatedOvertimeMs: number;
  /** Overtime allocated to active work, a subset of total overtime. */
  readonly workedOvertimeMs: number;
  /** All allocated overtime, counted once across rules and categories. */
  readonly overtimeMs: number;
  /** Allocated overtime by selected physical category. */
  readonly overtimeByCategory: Readonly<Partial<Record<TimeCategory, number>>>;
  /** Allocated overtime in configured named tiers; unlabeled overtime has no tier. */
  readonly overtimeByTier: Readonly<Record<string, number>>;
  /** Optional independently tagged elapsed quantities. Different tags can overlap. */
  readonly byDerivedCode?: Readonly<Record<string, number>>;
  /** Observed break time, excluding simultaneous active work. */
  readonly breakMs: number;
  /** Observed break time with unambiguous paid status. */
  readonly paidBreakMs: number;
  /** Paid breaks included in creditedMs, excluding time already credited as paid leave/absence. */
  readonly creditedBreakMs: number;
  /** Overlapping paid/unpaid break evidence needing reconciliation. */
  readonly disputedBreakMs: number;
  /** Observed standby, measured independently of active work. */
  readonly standbyMs: number;
  /** Approved paid leave quantity after resolving its period and conflicting work. */
  readonly paidLeaveMs: number;
  /** Approved unpaid leave quantity. */
  readonly unpaidLeaveMs: number;
  /** Explicit approved absence quantity, not inferred from missing attendance. */
  readonly absenceMs: number;
  /** Paid subset of approved absence time. */
  readonly paidAbsenceMs: number;
  /** Actual active work outside published active planned time. */
  readonly outsidePlanMs: number;
  /** Expected active time with neither reconciled active attendance nor approved exception. */
  readonly unexplainedMs: number;
  /** Number of published planned segments attributed to the requested roster dates. */
  readonly assignmentCount: number;
  /** Distinct published logical duties (active work or standby), attributed to roster dates. */
  readonly plannedDutyCount: number;
  /** Distinct logical duties with positive closed actual active work, attributed to their roster dates. */
  readonly workedDutyCount: number;
  /** Distinct logical duties with positive closed active or standby attendance; not proof of full completion. */
  readonly attendedDutyCount: number;
  /** Planned duty counts by activity; one logical duty may appear under multiple activities. */
  readonly plannedDutiesByActivity: Readonly<Record<string, number>>;
  /** Duties with positive active work by activity; not a count of fully completed duties. */
  readonly workedDutiesByActivity: Readonly<Record<string, number>>;
  /** Duties with positive active or standby attendance by activity; subtotals may overlap. */
  readonly attendedDutiesByActivity: Readonly<Record<string, number>>;
  /** Configured weekly target when consistent; not a threshold or a prorated amount. */
  readonly weeklyTargetMinutes?: number;
  /** Worked-time classification by known calendar day kind. */
  readonly byDayKind: Readonly<Record<DayKind, number>>;
  /** Worked-time attribution by label. Multiple labels may describe the same interval. */
  readonly byCode: Readonly<Record<string, number>>;
  /** Worked-time attribution by activity; dimensional totals may overlap. */
  readonly byActivity: Readonly<Record<string, number>>;
  /** Worked-time attribution by location; dimensional totals may overlap. */
  readonly byLocation: Readonly<Record<string, number>>;
}
/** Physical quantities across the person's selected engagements, never contractual credit. */
export interface PersonWorkSummary {
  readonly personId: string;
  readonly engagementIds: readonly string[];
  /** Union of published active work, excluding planned breaks. */
  readonly plannedWorkMs: number;
  /** Union of published standby, excluding planned breaks. */
  readonly plannedStandbyMs: number;
  /** Union of closed, current active work, excluding actual breaks. */
  readonly workedMs: number;
  /** Union of observed standby, measured independently of active work. */
  readonly standbyMs: number;
  /** Time with active plans in at least two distinct selected engagements. */
  readonly overlappingPlannedWorkMs: number;
  /** Time with actual active work in at least two distinct selected engagements. */
  readonly overlappingWorkedMs: number;
}
/**
 * Requested reporting interval and people. Relevant complete local days/counting periods are calculated before
 * clipping to it.
 */
export interface WorkQuery extends Interval {
  /** Select explicit people; empty selection produces no person results. */
  readonly personIds: readonly string[];
  /** Omit to include all applicable engagements of the selected people. */
  readonly engagementIds?: readonly string[];
}
/**
 * Plain records needed by the pure calculation API. Supply a coherent, complete fact set for the
 * declared accounting context.
 */
export interface WorkFacts {
  readonly activities: readonly WorkActivityDefinition[];
  readonly calendars: readonly WorkCalendar[];
  readonly policies: readonly WorkTimePolicy[];
  readonly arrangements: readonly WorkArrangement[];
  readonly assignments: readonly WorkAssignment[];
  readonly patterns: readonly WorkPattern[];
  readonly events: readonly WorkEvent[];
  readonly records: readonly WorkRecord[];
  readonly exceptions: readonly WorkException[];
}
/** Read-only calculated quantities, detailed entries, discrepancies and input provenance. */
export interface WorkCalculation {
  readonly query: WorkQuery;
  /** Complete fetch envelope needed for the calculation, not the requested report period. */
  readonly context: Interval;
  /** Detailed time intervals clipped to the report period. */
  readonly entries: readonly WorkEntry[];
  /** Contract-specific quantities; do not sum across engagements as elapsed person time. */
  readonly summaries: readonly WorkSummary[];
  /** Elapsed time union across selected engagements of each person. */
  readonly personSummaries: readonly PersonWorkSummary[];
  /** Advisories and unresolved evidence for this calculation. */
  readonly issues: readonly WorkIssue[];
  /** Relevant fact IDs and revisions used for review freshness. */
  readonly inputs: readonly InputReference[];
}
/**
 * Saved observed result with actor and input identity. Later changes can make it stale without
 * rewriting the snapshot.
 */
export interface WorkReview extends Entity {
  readonly state: 'approved' | 'reopened';
  readonly snapshot: WorkCalculation;
  readonly inputKey: string;
  readonly approvedBy: string;
  readonly approvedAtMs: number;
  /** Explicitly acknowledged unresolved facts are not certified complete. */
  readonly acknowledgement?: { readonly reason: string; readonly inputKey: string };
  readonly reopenReason?: string;
}
/** Entitlement unit is explicit; a day is never assumed to be eight hours. */
export type LeaveUnit = 'days' | 'minutes';
export interface LeaveGrant {
  readonly id: string;
  readonly quantity: number;
  readonly availableFrom: LocalDate;
  /** Exclusive last-use date; omit for a grant that does not expire. */
  readonly expiresOn?: LocalDate;
  readonly carriedFrom?: string;
}
export interface LeaveReservation {
  readonly exceptionId: string;
  readonly quantity: number;
  readonly startDate: LocalDate;
  readonly endDate: LocalDate;
  readonly allocations: readonly { readonly grantId: string; readonly quantity: number }[];
}
/** One revision-checked leave bucket. Grant and reservation history share the
 * ordinary entity revision/audit contract; exception state determines usage. */
export interface LeaveAccount extends Entity {
  readonly personId: string;
  readonly engagementId: string;
  readonly code: string;
  readonly unit: LeaveUnit;
  readonly timeZone: string;
  readonly grants: readonly LeaveGrant[];
  readonly reservations: readonly LeaveReservation[];
}
export interface Tables {
  activities: WorkActivityDefinition;
  calendars: WorkCalendar;
  policies: WorkTimePolicy;
  arrangements: WorkArrangement;
  assignments: WorkAssignment;
  patterns: WorkPattern;
  events: WorkEvent;
  records: WorkRecord;
  exceptions: WorkException;
  reviews: WorkReview;
  leaveAccounts: LeaveAccount;
}
export type Table = keyof Tables;
export type FactTable = Exclude<Table, 'reviews' | 'leaveAccounts'>;
export type Data<T extends Entity> = Omit<T, keyof Entity>;
export type CreateInput<T extends Entity> = Data<T> & { readonly id: string };
/** Stable mutation identity and optional actor; retry with the same command ID and unchanged input. */
export interface CommandContext {
  /**
   * Idempotency key for one intended mutation, unique within the scope across resources.
   * Generate once per user/system action and retain it with the exact operation, input
   * and effective actor until the outcome is known. Retry with that same identity and
   * input: a saved pending command resumes, or a completed command returns its original
   * result (not necessarily the latest record revision). Reusing a prepared/completed
   * key for changed input rejects with IDEMPOTENCY_CONFLICT. Use a new key for new intent.
   * This is not the ID of the record being changed.
   */
  readonly commandId: string;
  /** Authenticated host actor, required if not bound to the facade. */
  readonly actorId?: string;
}
/** Who performed a revision, when, and why. */
export interface Audit {
  /** Mutation identity that produced this revision; useful for exact recovery and audit. */
  readonly commandId: string;
  readonly actorId: string;
  readonly atMs: number;
  readonly reason?: string;
}
