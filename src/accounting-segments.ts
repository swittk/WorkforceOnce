import type { BreakInterval, Interval, WorkIssue } from './model.js';
import { WorkforceError } from './errors.js';
import { assertInterval, overlaps, subtractIntervals, unionIntervals } from './intervals.js';
import { exceptionRange, recordAttributedTo } from './accounting-context.js';
import type { FactGroup } from './accounting-context.js';
import type { AccountingDates } from './accounting-dates.js';
import { intersectSortedIntervals, overlap } from './accounting-sweep.js';
import type { TimeSpan } from './accounting-sweep.js';
import type { MutableSummary } from './accounting-output.js';

export interface PreparedGroup {
  readonly spans: readonly TimeSpan[];
  readonly issues: readonly WorkIssue[];
  readonly actual: readonly Interval[];
  readonly exceptionCoverage: readonly Interval[];
  readonly expectedByAssignment: ReadonlyMap<
    string,
    { readonly pieces: readonly Interval[]; readonly originalStartMs: number }
  >;
}

function checkBreaks(breaks: readonly BreakInterval[], owner: Interval): void {
  for (const pause of breaks) {
    assertInterval(pause);
    if (pause.startMs < owner.startMs || pause.endMs > owner.endMs) {
      throw new WorkforceError(
        'INVALID_RECORD',
        'Break intervals must be contained within their work interval.',
      );
    }
  }
}

/** Count distinct authored duties and activity attribution in the preparation pass. */
class DutyCounts {
  private readonly seen = new Set<string>();
  private readonly byActivity = new Map<string, Set<string>>();
  constructor(private readonly totals: Record<string, number>) {}
  add(key: string, activityId: string | undefined): void {
    this.seen.add(key);
    if (activityId === undefined) return;
    let duties = this.byActivity.get(activityId);
    if (!duties) {
      duties = new Set();
      this.byActivity.set(activityId, duties);
    }
    if (duties.has(key)) return;
    duties.add(key);
    this.totals[activityId] = (this.totals[activityId] ?? 0) + 1;
  }
  get count(): number {
    return this.seen.size;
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
  const spans: TimeSpan[] = [];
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
  const workedDuties = new DutyCounts(summary.workedDutiesByActivity);
  const day = (date: string, zone: string) => dates.day(date, zone);
  const issue = (
    code: string,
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
    if (overlaps(dates.day(assignment.rosterDate, assignment.timeZone), query)) {
      summary.assignmentCount++;
      plannedDuties.add(
        assignment.dutyId === undefined ? 'a' + assignment.id : 'd' + assignment.dutyId,
        assignment.activityId,
      );
    }
    assertInterval(assignment);
    checkBreaks(assignment.breaks, assignment);
    if (assignment.kind !== 'active') continue;
    const full = assignment.breaks.length
      ? subtractIntervals([assignment], assignment.breaks)
      : [assignment];
    const pieces: Interval[] | undefined = includeIssues ? [] : undefined;
    for (const piece of full) {
      if (fullExpected) fullExpected.push(piece);
      const startMs = Math.max(piece.startMs, context.startMs),
        endMs = Math.min(piece.endMs, context.endMs);
      if (startMs >= endMs) continue;
      const span: TimeSpan = { startMs, endMs, kind: 'expected', source: assignment };
      spans.push(span);
      pieces?.push(span);
    }
    if (pieces?.length)
      expectedByAssignment.set(assignment.id, { pieces, originalStartMs: full[0]!.startMs });
  }

  summary.plannedDutyCount = plannedDuties.count;
  for (const record of group.records) {
    if (reconciled) for (const eventId of record.evidence.eventIds ?? []) reconciled.add(eventId);
    // Duty attribution follows the authored roster day, independently of the
    // physical calculation window. Preserve the closed positive work test.
    if (
      record.state === 'current' &&
      record.kind === 'active' &&
      record.endMs !== null &&
      !record.pendingBreak &&
      recordAttributedTo(record, query, day)
    ) {
      let worked = record.endMs - record.startMs;
      for (const pause of record.breaks) worked -= pause.endMs - pause.startMs;
      if (worked > 0)
        workedDuties.add(
          record.dutyId !== undefined
            ? 'd' + record.dutyId
            : record.assignmentId !== undefined
              ? 'a' + record.assignmentId
              : 'r' + record.id,
          record.activityId,
        );
    }
    // Deliberate discard or correction retains ownership of immutable evidence.
    if (
      record.state === 'voided' ||
      record.startMs >= context.endMs ||
      (record.endMs !== null && record.endMs <= context.startMs)
    )
      continue;
    if (includeIssues)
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
    checkBreaks(record.breaks, physical);
    const pieces = record.breaks.length ? subtractIntervals([physical], record.breaks) : [physical];
    const kind = record.kind === 'active' ? 'work' : 'standby';
    for (const piece of pieces) {
      const startMs = Math.max(piece.startMs, context.startMs),
        endMs = Math.min(piece.endMs, context.endMs);
      if (startMs >= endMs) continue;
      const span: TimeSpan = { startMs, endMs, kind, source: record };
      spans.push(span);
      if (includeIssues && kind === 'work') actual.push(span);
    }
    for (const pause of record.breaks) {
      const piece = overlap(pause, context);
      if (piece) spans.push({ ...piece, kind: 'break', source: record, paid: pause.paid });
    }
  }

  summary.workedDutyCount = workedDuties.count;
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
      spans.push({ ...piece, kind: 'exception', source: exception, paid: exception.paid });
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
    spans,
    issues,
    expectedByAssignment,
    actual: actual.length ? unionIntervals(actual) : [],
    exceptionCoverage: exceptionCoverage.length ? unionIntervals(exceptionCoverage) : [],
  };
}
