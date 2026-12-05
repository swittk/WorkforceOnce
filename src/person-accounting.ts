import type { PersonWorkSummary, WorkSummary, WorkIssue, Interval } from './model.js';
import { overlap, sweepActiveTime, type TimeSpan, type ActiveSpans } from './accounting-sweep.js';
import { sourceIds } from './accounting-output.js';
import { sumDurationMs, unionIntervals } from './intervals.js';

/** Common single-engagement path: the existing quantities already are physical unions. */
export function personSummaryFromEngagement(summary: WorkSummary): PersonWorkSummary {
  return {
    personId: summary.personId,
    engagementIds: [summary.engagementId],
    plannedWorkMs: summary.plannedWorkMs,
    plannedStandbyMs: summary.plannedStandbyMs,
    workedMs: summary.workedMs,
    standbyMs: summary.standbyMs,
    overlappingPlannedWorkMs: 0,
    overlappingWorkedMs: 0,
  };
}

function spansMultipleEngagements(spans: ActiveSpans): boolean {
  if (spans.size < 2) return false;
  const first = spans.first!.source.engagementId;
  for (const span of spans) if (span.source.engagementId !== first) return true;
  return false;
}

/** All spans are the already-prepared physical contributions, with original provenance.
 * No overtime, credited time, leave or policy is recomputed at person level.
 */
export function summarizePerson(
  personId: string,
  engagementIds: readonly string[],
  spans: readonly TimeSpan[],
  plannedStandby: readonly Interval[],
  query: Interval,
  issues: WorkIssue[] | undefined,
): PersonWorkSummary {
  let plannedWorkMs = 0,
    workedMs = 0,
    standbyMs = 0;
  let overlappingPlannedWorkMs = 0,
    overlappingWorkedMs = 0;
  for (const slice of sweepActiveTime(spans, [])) {
    const interval = overlap(slice, query);
    if (!interval) continue;
    const duration = interval.endMs - interval.startMs;
    if (slice.expected.size) plannedWorkMs += duration;
    if (slice.work.size) workedMs += duration;
    if (slice.standby.size) standbyMs += duration;
    if (spansMultipleEngagements(slice.expected)) {
      overlappingPlannedWorkMs += duration;
      issues?.push({
        code: 'cross-engagement-plan-overlap',
        severity: 'warning',
        message: 'Published active work overlaps across engagements for this person.',
        personId,
        sourceIds: sourceIds(slice.expected),
        interval,
      });
    }
    if (spansMultipleEngagements(slice.work)) {
      overlappingWorkedMs += duration;
      issues?.push({
        code: 'cross-engagement-work-overlap',
        severity: 'warning',
        message:
          'Actual active work overlaps across engagements; person-level elapsed work counts it once.',
        personId,
        sourceIds: sourceIds(slice.work),
        interval,
      });
    }
  }
  return {
    personId,
    engagementIds,
    plannedWorkMs,
    plannedStandbyMs: plannedStandby.length ? sumDurationMs(unionIntervals(plannedStandby)) : 0,
    workedMs,
    standbyMs,
    overlappingPlannedWorkMs,
    overlappingWorkedMs,
  };
}
