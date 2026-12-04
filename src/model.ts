/** Immutable plain-data types. Physical intervals and quantities use integer epoch milliseconds. */
export type LocalDate = string;
export type DayKind = 'workday' | 'rest-day' | 'holiday';
export type WorkKind = 'active' | 'standby';
export interface Interval {
  readonly startMs: number;
  readonly endMs: number;
}
export interface BreakInterval extends Interval {
  readonly paid: boolean;
}
export interface SourceRef {
  readonly system: string;
  readonly id: string;
}
export interface Entity {
  readonly id: string;
  readonly scopeId: string;
  readonly revision: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}
export interface LocalSegment {
  readonly startMinute: number;
  readonly startDayOffset: number;
  readonly endMinute: number;
  readonly endDayOffset: number;
  readonly kind: WorkKind;
  readonly breaks?: readonly {
    readonly startMinute: number;
    readonly endMinute: number;
    readonly startDayOffset: number;
    readonly endDayOffset: number;
    readonly paid: boolean;
  }[];
}
export interface WorkActivityDefinition extends Entity {
  readonly code: string;
  readonly name: string;
  readonly kind: WorkKind;
  readonly classificationCodes: readonly string[];
  readonly defaultSegments?: readonly LocalSegment[];
}
export interface WorkCalendar extends Entity {
  /** Sunday=0; supply all seven days explicitly. */
  readonly week: readonly DayKind[];
  readonly overrides: Readonly<
    Record<LocalDate, { readonly kind: DayKind; readonly name?: string }>
  >;
}
export interface TimeWindow {
  readonly code: string;
  readonly startMinute: number;
  readonly endMinute: number;
  readonly dayKinds?: readonly DayKind[];
}
export interface WorkTimePolicy extends Entity {
  readonly dailyThresholdMinutes?: number;
  readonly weeklyThresholdMinutes?: number;
  readonly weekStartsOn: number;
  readonly paidBreaks: 'include' | 'exclude';
  readonly latenessToleranceMinutes: number;
  readonly windows: readonly TimeWindow[];
}
export interface WorkArrangement extends Entity {
  readonly personId: string;
  readonly engagementId: string;
  readonly effectiveFrom: LocalDate;
  readonly effectiveTo?: LocalDate;
  readonly timeZone: string;
  readonly calendarId?: string;
  readonly policyId?: string;
  readonly expectation:
    | { readonly kind: 'assignments' }
    | { readonly kind: 'weekly'; readonly minutes: number }
    | { readonly kind: 'none' };
}
export interface WorkAssignment extends Entity, Interval {
  readonly personId: string;
  readonly engagementId: string;
  readonly activityId?: string;
  readonly locationId?: string;
  readonly rosterDate: LocalDate;
  readonly timeZone: string;
  readonly kind: WorkKind;
  readonly breaks: readonly BreakInterval[];
  readonly classificationCodes: readonly string[];
  readonly state: 'draft' | 'published' | 'cancelled';
  readonly source?: SourceRef;
  readonly patternId?: string;
  readonly occurrenceKey?: string;
  /** Groups physical segments belonging to one authored duty occurrence. */
  readonly dutyId?: string;
}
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
export interface WorkEvent extends Entity {
  readonly personId: string;
  readonly engagementId: string;
  readonly atMs: number;
  readonly type: 'check-in' | 'check-out' | 'break-start' | 'break-end';
  readonly paid?: boolean;
  readonly source: SourceRef;
}
export interface WorkRecord extends Entity {
  readonly personId: string;
  readonly engagementId: string;
  readonly startMs: number;
  readonly endMs: number | null;
  readonly kind: WorkKind;
  readonly breaks: readonly BreakInterval[];
  readonly pendingBreak?: { readonly startMs: number; readonly paid: boolean };
  readonly assignmentId?: string;
  readonly assignmentRevision?: number;
  readonly activityId?: string;
  readonly locationId?: string;
  readonly rosterDate?: LocalDate;
  readonly timeZone?: string;
  readonly dutyId?: string;
  readonly classificationCodes: readonly string[];
  readonly evidence: {
    readonly kind: 'manual' | 'confirmation' | 'events' | 'import';
    readonly eventIds?: readonly string[];
    readonly source?: SourceRef;
  };
  readonly state: 'current' | 'voided';
  readonly issues?: readonly WorkIssue[];
}
export interface WorkException extends Entity {
  readonly personId: string;
  readonly engagementId: string;
  readonly type: 'leave' | 'absence';
  readonly code: string;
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
}
export interface WorkIssue {
  readonly code: string;
  readonly severity: 'warning' | 'blocking';
  readonly message: string;
  readonly personId?: string;
  readonly engagementId?: string;
  readonly sourceIds: readonly string[];
  readonly interval?: Interval;
}
export interface InputReference {
  readonly table: FactTable;
  readonly id: string;
  readonly revision: number;
}
export interface WorkEntry extends Interval {
  readonly personId: string;
  readonly engagementId: string;
  readonly kind: 'work' | 'standby' | 'break' | 'leave' | 'absence';
  readonly timeClass: 'regular' | 'daily-overtime' | 'weekly-overtime' | 'unclassified' | null;
  readonly quantityMs: number;
  readonly creditedMs: number;
  readonly dayKind: DayKind | null;
  readonly localDate: LocalDate;
  readonly paid: boolean;
  readonly codes: readonly string[];
  readonly activityIds: readonly string[];
  readonly locationIds: readonly string[];
  readonly sourceIds: readonly string[];
  readonly policyId?: string;
  readonly policyRevision?: number;
}
export interface WorkSummary {
  readonly personId: string;
  readonly engagementId: string;
  readonly plannedMs: number;
  readonly workedMs: number;
  readonly creditedMs: number;
  readonly regularMs: number;
  readonly unclassifiedMs: number;
  readonly dailyOvertimeMs: number;
  readonly weeklyOvertimeMs: number;
  readonly breakMs: number;
  readonly paidBreakMs: number;
  readonly standbyMs: number;
  readonly paidLeaveMs: number;
  readonly unpaidLeaveMs: number;
  readonly absenceMs: number;
  readonly outsidePlanMs: number;
  readonly unexplainedMs: number;
  readonly assignmentCount: number;
  /** Distinct planned/observed duty occurrences, attributed to their roster dates. */
  readonly plannedDutyCount: number;
  readonly workedDutyCount: number;
  readonly plannedDutiesByActivity: Readonly<Record<string, number>>;
  readonly workedDutiesByActivity: Readonly<Record<string, number>>;
  readonly expectedWeeklyMinutes?: number;
  readonly byDayKind: Readonly<Record<DayKind, number>>;
  readonly byCode: Readonly<Record<string, number>>;
  readonly byActivity: Readonly<Record<string, number>>;
  readonly byLocation: Readonly<Record<string, number>>;
}
/** Physical quantities across the person's selected engagements, never contractual credit. */
export interface PersonWorkSummary {
  readonly personId: string;
  readonly engagementIds: readonly string[];
  /** Union of published active work, excluding planned breaks. */
  readonly plannedMs: number;
  /** Union of closed, current active work, excluding actual breaks. */
  readonly workedMs: number;
  /** Union of observed standby, measured independently of active work. */
  readonly standbyMs: number;
  /** Time with active plans in at least two distinct selected engagements. */
  readonly overlappingPlannedMs: number;
  /** Time with actual active work in at least two distinct selected engagements. */
  readonly overlappingWorkedMs: number;
}
export interface WorkQuery extends Interval {
  readonly personIds: readonly string[];
  readonly engagementIds?: readonly string[];
}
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
export interface WorkCalculation {
  readonly query: WorkQuery;
  readonly context: Interval;
  readonly entries: readonly WorkEntry[];
  /** Contract-specific quantities; do not sum across engagements as elapsed person time. */
  readonly summaries: readonly WorkSummary[];
  readonly personSummaries: readonly PersonWorkSummary[];
  readonly issues: readonly WorkIssue[];
  readonly inputs: readonly InputReference[];
}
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
}
export type Table = keyof Tables;
export type FactTable = Exclude<Table, 'reviews'>;
export type Data<T extends Entity> = Omit<T, keyof Entity>;
export type CreateInput<T extends Entity> = Data<T> & { readonly id: string };
export interface CommandContext {
  readonly commandId: string;
  readonly actorId?: string;
}
export interface Audit {
  readonly commandId: string;
  readonly actorId: string;
  readonly atMs: number;
  readonly reason?: string;
}
