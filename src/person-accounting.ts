import type { PersonWorkSummary, WorkSummary, WorkIssue, Interval } from './model.js';
import { overlap, sweepTime, type TimeSpan } from './accounting-sweep.js';
import { sourceIds } from './accounting-output.js';

/** Common single-engagement path: the existing quantities already are physical unions. */
export function personSummaryFromEngagement(summary: WorkSummary): PersonWorkSummary {
  return {
    personId: summary.personId,
    engagementIds: [summary.engagementId],
    plannedMs: summary.plannedMs,
    workedMs: summary.workedMs,
    standbyMs: summary.standbyMs,
    overlappingPlannedMs: 0,
    overlappingWorkedMs: 0,
  };
}

function spansMultipleEngagements(spans: readonly TimeSpan[]): boolean {
  if (spans.length < 2) return false;
  const first = spans[0]!.source.engagementId;
  for (let i = 1; i < spans.length; i++) if (spans[i]!.source.engagementId !== first) return true;
  return false;
}

/** All spans are the already-prepared physical contributions, with original provenance.
 * No overtime, credited time, leave or policy is recomputed at person level.
 */
export function summarizePerson(
  personId: string,
  engagementIds: readonly string[],
  spans: readonly TimeSpan[],
  query: Interval,
  issues: WorkIssue[],
): PersonWorkSummary {
  let plannedMs = 0,
    workedMs = 0,
    standbyMs = 0;
  let overlappingPlannedMs = 0,
    overlappingWorkedMs = 0;
  for (const slice of sweepTime(spans, [])) {
    const interval = overlap(slice, query);
    if (!interval) continue;
    const duration = interval.endMs - interval.startMs;
    if (slice.expected.length) plannedMs += duration;
    if (slice.work.length) workedMs += duration;
    if (slice.standby.length) standbyMs += duration;
    if (spansMultipleEngagements(slice.expected)) {
      overlappingPlannedMs += duration;
      issues.push({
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
      issues.push({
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
    plannedMs,
    workedMs,
    standbyMs,
    overlappingPlannedMs,
    overlappingWorkedMs,
  };
}
