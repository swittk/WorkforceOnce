export type * from './model.js';
export type * from './storage.js';
export { executeCommand } from './commands.js';
export type { WorkforceOptions } from './session.js';
export type { FindInput, ResourcePage, ConfigInput } from './resources.js';
export type { AssignmentInput, ActivityAssignmentInput } from './assignments.js';
export type { RecordInput, RecordCorrection, ConfirmationInput } from './attendance.js';
export type { ExceptionInput } from './exceptions.js';
export type { EventInput } from './events.js';
export type { PatternInput } from './patterns.js';
export type {
  ReviewAcknowledgement,
  ReviewTarget,
  EngagementReviewTarget,
  SkippedReview,
} from './reviews.js';
export type { WorkforceQuery, WorkforceQueryResult, QueryInclude } from './query.js';
export { WorkforceError, WorkforceCommandError } from './errors.js';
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
import { configResource } from './resources.js';
import { assignmentResource } from './assignments.js';
import { patternResource } from './patterns.js';
import { eventResource } from './events.js';
import { attendanceResource } from './attendance.js';
import { exceptionResource } from './exceptions.js';
import { timeResource } from './calculations.js';
import { reviewResource } from './reviews.js';
import { queryResource } from './query.js';
/** Scope is a tenant/workspace boundary. Authorization remains the host application's responsibility. */
export function createWorkforce(options: WorkforceOptions) {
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
  };
}
export type Workforce = ReturnType<typeof createWorkforce>;
