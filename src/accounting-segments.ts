import type { BreakInterval, Interval, WorkIssue, WorkIssueCode } from './model.js';
import { WorkforceError } from './errors.js';
import { assertInterval, unionIntervals, sumDurationMs } from './intervals.js';
import { exceptionRange, recordAttributedTo } from './accounting-context.js';
import type { FactGroup } from './accounting-context.js';
import type { AccountingDates } from './accounting-dates.js';
import { createTimeStreams, intersectSortedIntervals, overlap } from './accounting-sweep.js';
import type { TimeSpan, TimeStreams } from './accounting-sweep.js';
import type { MutableSummary } from './accounting-output.js';

export interface PreparedGroup {
  readonly streams: TimeStreams;
  readonly plannedStandby: readonly Interval[];
  readonly issues: readonly WorkIssue[];
  readonly actual: readonly Interval[];
  readonly exceptionCoverage: readonly Interval[];
  readonly expectedByAssignment: ReadonlyMap<
    string,
    { readonly pieces: readonly Interval[]; readonly originalStartMs: number }
  >;
}

/** Validate once and sort only when the source breaks are out of order. */
function orderedBreaks(
  breaks: readonly BreakInterval[],
  owner: Interval,
): readonly BreakInterval[] {
  let previous = -Infinity,
    ordered = true;
  for (const pause of breaks) {
    assertInterval(pause);
    if (pause.startMs < owner.startMs || pause.endMs > owner.endMs) {
      throw new WorkforceError(
        'INVALID_RECORD',
        'Break intervals must be contained within their work interval.',
      );
    }
    if (pause.startMs < previous) ordered = false;
    previous = pause.startMs;
  }
  return ordered ? breaks : [...breaks].sort((a, b) => a.startMs - b.startMs);
}

/** Emit gaps between breaks directly into the contribution stream. The cursor
 * merges overlapping exclusions without constructing a second interval array.
 */
function appendActivePieces(
  owner: Interval,
  breaks: readonly BreakInterval[],
  kind: 'expected' | 'work' | 'standby',
  source: TimeSpan['source'],
  context: Interval,
  output: TimeSpan[],
  original?: Interval[],
  clipped?: Interval[],
): number {
  let cursor = owner.startMs;
  let originalStart = Infinity;
  for (let i = 0; i <= breaks.length; i++) {
    const pause = breaks[i];
    const end = pause?.startMs ?? owner.endMs;
    if (cursor < end) {
      if (originalStart === Infinity) originalStart = cursor;
      if (original) original.push({ startMs: cursor, endMs: end });
      const startMs = Math.max(cursor, context.startMs),
        endMs = Math.min(end, context.endMs);
      if (startMs < endMs) {
        const span: TimeSpan = { startMs, endMs, kind, source };
        output.push(span);
        clipped?.push(span);
      }
    }
    if (pause) cursor = Math.max(cursor, pause.endMs);
  }
  return originalStart;
}

/** Count logical identities once, separately retaining which involved
 * active work. Standby-only observations still count as attended duties. */
class DutyCounts {
  private readonly identities: (Map<string, boolean> | undefined)[] = [];
  private readonly activities: (Map<string, Map<string, boolean>> | undefined)[] = [];
  count = 0;
  activeCount = 0;
  constructor(
    private readonly totals: Record<string, number>,
    private readonly activeTotals?: Record<string, number>,
  ) {}
  add(kind: number, id: string, activityId: string | undefined, active = false): void {
    const ids = (this.identities[kind] ??= new Map());
    const previous = ids.get(id);
    if (previous === undefined) this.count++;
    if (active && previous !== true) this.activeCount++;
    if (previous === undefined || (active && !previous)) ids.set(id, active);
    if (activityId === undefined) return;
    const byActivity = (this.activities[kind] ??= new Map());
    let duties = byActivity.get(activityId);
    if (!duties) {
      duties = new Map();
      byActivity.set(activityId, duties);
    }
    const prior = duties.get(id);
    if (prior === undefined) this.totals[activityId] = (this.totals[activityId] ?? 0) + 1;
    if (active && prior !== true && this.activeTotals)
      this.activeTotals[activityId] = (this.activeTotals[activityId] ?? 0) + 1;
    if (prior === undefined || (active && !prior)) duties.set(id, active);
  }
}
/** Convert facts into interval contributions once, retaining each contributing source. */
export function prepareGroup(
  group: FactGroup,
  context: Interval,
  dates: AccountingDates,
  query: Interval,
  summary: MutableSummary,
  includeIssues: boolean,
): PreparedGroup {
  const streams = createTimeStreams();
  const plannedStandby: TimeSpan[] = [];
  const issues: WorkIssue[] = [];
  const expectedByAssignment = new Map<
    string,
    { pieces: readonly Interval[]; originalStartMs: number }
  >();
  // Full planned coverage is only needed for approved date-based leave/absence.
  let fullExpected: Interval[] | undefined;
  for (const exception of group.exceptions)
    if (exception.period.kind === 'dates') {
      fullExpected = [];
      break;
    }
  const actual: Interval[] = [];
  const exceptionCoverage: Interval[] = [];
  const reconciled = includeIssues ? new Set<string>() : undefined;
  const plannedDuties = new DutyCounts(summary.plannedDutiesByActivity);
  const attendedDuties = new DutyCounts(
    summary.attendedDutiesByActivity,
    summary.workedDutiesByActivity,
  );
  const issue = (
    code: WorkIssueCode,
    message: string,
    sourceIds: readonly string[],
    interval?: Interval,
  ): void => {
    if (!includeIssues) return;
    issues.push({
      code,
      severity: 'blocking',
      message,
      personId: group.personId,
      engagementId: group.engagementId,
      sourceIds,
      ...(interval ? { interval } : {}),
    });
  };

  for (const assignment of group.assignments) {
    if (dates.rosterDayMatches(assignment.rosterDate, assignment.timeZone)) {
      summary.assignmentCount++;
      plannedDuties.add(
        assignment.dutyId === undefined ? 0 : 1,
        assignment.dutyId ?? assignment.id,
        assignment.activityId,
      );
    }
    assertInterval(assignment);
    const breaks = orderedBreaks(assignment.breaks, assignment);
    if (assignment.kind === 'standby') {
      // No overtime or unexplained-work calculation uses standby plans.
      // Keep their own physical union without an extra hot-path sweep.
      appendActivePieces(assignment, breaks, 'standby', assignment, query, plannedStandby);
      continue;
    }
    const pieces: Interval[] | undefined = includeIssues ? [] : undefined;
    const originalStartMs = appendActivePieces(
      assignment,
      breaks,
      'expected',
      assignment,
      context,
      streams.expected,
      fullExpected,
      pieces,
    );
    if (pieces?.length) expectedByAssignment.set(assignment.id, { pieces, originalStartMs });
  }

  summary.plannedDutyCount = plannedDuties.count;
  if (plannedStandby.length)
    summary.plannedStandbyMs = sumDurationMs(unionIntervals(plannedStandby));
  for (const record of group.records) {
    if (reconciled) for (const eventId of record.evidence.eventIds ?? []) reconciled.add(eventId);
    // Voided evidence retains ownership but never contributes attendance.
    if (record.state === 'voided') continue;
    const inContext =
      record.startMs < context.endMs && (record.endMs === null || record.endMs > context.startMs);
    // Roster attribution may select an entire overnight duty even when
    // its physical interval lies outside the requested calculation window.
    const attributed =
      record.state === 'current' &&
      record.endMs !== null &&
      !record.pendingBreak &&
      recordAttributedTo(record, query, dates);
    if (!inContext && !attributed) continue;
    if (includeIssues && inContext)
      for (const problem of record.issues ?? []) {
        const interval = problem.interval ? overlap(problem.interval, context) : undefined;
        if (problem.interval && !interval) continue;
        issues.push({
          ...problem,
          personId: group.personId,
          engagementId: group.engagementId,
          sourceIds: problem.sourceIds.length ? problem.sourceIds : [record.id],
          ...(interval ? { interval } : {}),
        });
      }
    if (record.endMs === null || record.pendingBreak) {
      issue(
        'incomplete-attendance',
        'An open attendance interval or break needs explicit reconciliation.',
        [record.id],
        { startMs: Math.max(record.startMs, context.startMs), endMs: context.endMs },
      );
      continue;
    }
    const physical = { startMs: record.startMs, endMs: record.endMs };
    assertInterval(physical);
    const breaks = orderedBreaks(record.breaks, physical);
    const kind = record.kind === 'active' ? 'work' : 'standby';
    const originalStart = appendActivePieces(
      physical,
      breaks,
      kind,
      record,
      context,
      streams[kind],
      undefined,
      includeIssues && kind === 'work' ? actual : undefined,
    );
    if (attributed && originalStart !== Infinity)
      attendedDuties.add(
        record.dutyId !== undefined ? 1 : record.assignmentId !== undefined ? 0 : 2,
        record.dutyId ?? record.assignmentId ?? record.id,
        record.activityId,
        record.kind === 'active',
      );
    for (const pause of record.breaks) {
      const startMs = Math.max(pause.startMs, context.startMs),
        endMs = Math.min(pause.endMs, context.endMs);
      if (startMs < endMs)
        streams.break.push({ startMs, endMs, kind: 'break', source: record, paid: pause.paid });
    }
  }

  summary.attendedDutyCount = attendedDuties.count;
  summary.workedDutyCount = attendedDuties.activeCount;
  const expectedUnion = fullExpected ? unionIntervals(fullExpected) : [];
  for (const exception of group.exceptions) {
    const range = exceptionRange(exception, dates);
    assertInterval(range);
    const relevant = overlap(range, context);
    if (!relevant) continue;
    const dateBased = exception.period.kind === 'dates';
    const resolved = dateBased ? intersectSortedIntervals(expectedUnion, range) : [range];
    const pieces = intersectSortedIntervals(resolved, context);
    if (dateBased && resolved.length === 0) {
      issue(
        exception.type === 'leave' ? 'unresolved-leave' : 'unresolved-absence',
        'A date-based exception has no expected active intervals; supply explicit intervals or reconcile the plan.',
        [exception.id],
        relevant,
      );
    }
    for (const piece of pieces) {
      if (includeIssues) exceptionCoverage.push(piece);
      streams.exception.push({
        ...piece,
        kind: 'exception',
        source: exception,
        paid: exception.paid,
      });
    }
  }
  if (reconciled)
    for (const event of group.events) {
      if (!reconciled.has(event.id)) {
        issue(
          'unreconciled-event',
          'A raw attendance event is not covered by a current reconciled record.',
          [event.id],
          overlap({ startMs: event.atMs, endMs: event.atMs + 1 }, context),
        );
      }
    }
  return {
    streams,
    plannedStandby,
    issues,
    expectedByAssignment,
    actual: actual.length ? unionIntervals(actual) : [],
    exceptionCoverage: exceptionCoverage.length ? unionIntervals(exceptionCoverage) : [],
  };
}
