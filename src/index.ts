export {
  expandAvailability,
  type RecurringAvailability,
  type AvailabilityWindow,
} from './availability.js';
export {
  checkPlanning,
  type PlanningQuery,
  type PlanningAvailability,
  type PlanningPersonTags,
  type PlanningSelector,
  type QualificationRequirement,
  type StaffingRequirement,
  type PlanningAssignment,
  type PlanningFinding,
  type PlanningFindingCode,
  type StaffingSlice,
  type StaffingCoverage,
  type PlanningResult,
} from './planning-checks.js';
export type {
  LeaveBalanceInput,
  LeaveBalance,
  LeaveLotBalance,
  TrackedLeavePeriod,
  LeaveBalanceResource,
} from './leave-balances.js';
export {
  checkWorkConstraints,
  requiredConstraintContext,
  type ConstraintQuery,
  type WorkConstraints,
  type ConstraintResult,
  type ConstraintFinding,
  type ConstraintFindingCode,
  type ConstraintResource,
} from './constraints.js';
export type * from './model.js';
export type * from './storage.js';
export { executeCommand } from './commands.js';
export {
  createWorkforceStoreFromRows,
  workforceRowColumns,
  workforceRowIndexes,
  workforceJournalRowColumns,
  workforceJournalRowIndexes,
  workforceRowRole,
  workforceRowKey,
  workforceHistoryKey,
} from './rows.js';
export type { WorkforceOptions } from './session.js';
export type {
  FindInput,
  ResourcePage,
  ReadResource,
  ConfigInput,
  ConfigResource,
} from './resources.js';
export type {
  AssignmentInput,
  ActivityAssignmentInput,
  AssignmentResource,
} from './assignments.js';
export type {
  RecordInput,
  RecordCorrection,
  ConfirmationInput,
  AttendanceResource,
} from './attendance.js';
export type { ExceptionInput, ExceptionResource } from './exceptions.js';
export type { EventInput, EventResource, EventReconciliation } from './events.js';
export type { PatternInput, PatternResource } from './patterns.js';
export type {
  ReviewAcknowledgement,
  ReviewTarget,
  EngagementReviewTarget,
  SkippedReview,
  ReviewResource,
} from './reviews.js';
export type {
  WorkforceQuery,
  WorkforceQueryResult,
  DefaultWorkforceQueryResult,
  SelectedWorkforceQueryResult,
  QueryInclude,
  QueryResource,
} from './query.js';
export type { TimeResource } from './calculations.js';
export {
  WorkforceError,
  WorkforceCommandError,
  WorkforceReviewError,
  type ErrorCode,
} from './errors.js';
export { groupWorkIssues, type WorkIssueGroup } from './issues.js';
export { createMemoryStore } from './memory-store.js';
export { calculateWork, requiredContext, calculationInputKey } from './accounting.js';
export { reconcileWorkEvents } from './events.js';
export { expandWorkPattern, patternMatchesDate, resolveCalendarDay } from './planning.js';
export {
  resolveLocalDateTime,
  localDateAt,
  localDateTimeAt,
  localDayInterval,
  addLocalDays,
  startOfWeekDate,
  expandCalculationContext,
} from './time.js';
export {
  unionIntervals,
  intersectIntervals,
  subtractIntervals,
  clipIntervals,
  sumDurationMs,
  splitInterval,
} from './intervals.js';
import { createRunner, type WorkforceOptions } from './session.js';
import { createWorkforceStoreFromRows, type WorkforceRowStore } from './rows.js';
import { configResource, type ConfigResource } from './resources.js';
import { assignmentResource, type AssignmentResource } from './assignments.js';
import { patternResource, type PatternResource } from './patterns.js';
import { eventResource, type EventResource } from './events.js';
import { attendanceResource, type AttendanceResource } from './attendance.js';
import { exceptionResource, type ExceptionResource } from './exceptions.js';
import { timeResource, type TimeResource } from './calculations.js';
import { reviewResource, type ReviewResource } from './reviews.js';
import { queryResource, type QueryResource } from './query.js';
import { constraintResource, type ConstraintResource } from './constraints.js';
import { leaveBalanceResource, type LeaveBalanceResource } from './leave-balances.js';
/** The application-facing API: plan work, record what happened, calculate and review.
 * All resources share one tenant, actor configuration and storage adapter.
 */
export interface Workforce {
  /** Reusable work categories, such as service, production, training or administration. */
  activities: ConfigResource<'activities'>;
  /** Working days, rest days and dated holiday overrides. */
  calendars: ConfigResource<'calendars'>;
  /** Overtime threshold/eligibility rules, paid-break credit and time labels. */
  policies: ConfigResource<'policies'>;
  /** Effective-dated configuration of a working relationship: zone, calendar, policy and optional weekly target. */
  arrangements: ConfigResource<'arrangements'>;
  /** Repeat a shift or activity on selected dates; preview before creating assignments. */
  patterns: PatternResource;
  /** Concrete planned work: create, publish, reschedule, copy, swap or cancel. */
  assignments: AssignmentResource;
  /** Immutable check-in, check-out and break evidence, when using clock events. */
  events: EventResource;
  /** Actual work: record, confirm a plan, reconcile events, correct or void. */
  attendance: AttendanceResource;
  /** Explicit leave and absence; request, approve, reject or cancel. */
  exceptions: ExceptionResource;
  /** Calculate physical and policy-classified quantities without changing records. */
  time: TimeResource;
  /** Save a reviewed time calculation, detect changed evidence, and reopen for reapproval. */
  reviews: ReviewResource;
  /**
   * Load selected views together. Raw location/activity filters narrow displayed facts, never the
   * accounting evidence.
   */
  query: QueryResource;
  /** Read-only planning, coverage and work/rest evaluations against explicit caller rules. */
  constraints: ConstraintResource;
  /** Optional dated leave entitlements, accrual, reservation and balances. */
  leaveBalances: LeaveBalanceResource;
}

/**
 * Bind a workforce facade to one application scope and storage adapter.
 *
 * Start with a person ID and either a planned assignment or actual attendance.
 * Calendars, arrangements and policies may be configured later. Missing policy
 * leaves worked time unclassified rather than assuming regular or overtime.
 * Authentication and permission checks belong to the host.
 *
 * @example
 * const workforce = createWorkforce({
 *   store: createMemoryStore(),
 *   scopeId: 'workspace-a',
 *   actorId: 'supervisor',
 *   defaultTimeZone: 'Asia/Bangkok',
 * });
 */
export function createWorkforce(options: WorkforceOptions): Workforce {
  const runner = createRunner(options);
  return {
    activities: configResource(runner, 'activities'),
    calendars: configResource(runner, 'calendars'),
    policies: configResource(runner, 'policies'),
    arrangements: configResource(runner, 'arrangements'),
    patterns: patternResource(runner),
    assignments: assignmentResource(runner),
    events: eventResource(runner),
    attendance: attendanceResource(runner),
    exceptions: exceptionResource(runner),
    time: timeResource(runner),
    reviews: reviewResource(runner),
    query: queryResource(runner),
    constraints: constraintResource(runner),
    leaveBalances: leaveBalanceResource(runner),
  };
}

/** Options for the standard generic optimistic row adapter, independent of physical table count. */
export type WorkforceRowsOptions = Omit<WorkforceOptions, 'store'> & {
  readonly rows: WorkforceRowStore;
};
/** Bind the normal Workforce facade to a generic indexed row provider.
 * The library owns row encoding, selectors, histories and recoverable commands.
 * Supply native indexed row reads/writes and key-local exclusion. The provider
 * chooses physical table/collection names and grouping; see workforceRowRole. */
export function createWorkforceFromRows(options: WorkforceRowsOptions): Workforce {
  const { rows, ...rest } = options;
  return createWorkforce({ ...rest, store: createWorkforceStoreFromRows(rows) });
}
