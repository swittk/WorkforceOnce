import type { BreakInterval, Interval, WorkIssue } from './model.js';
import { WorkforceError } from './errors.js';
import { assertInterval, subtractIntervals, unionIntervals } from './intervals.js';
import { exceptionRange } from './accounting-context.js';
import type { FactGroup } from './accounting-context.js';
import type { AccountingDates } from './accounting-dates.js';
import { intersectSortedIntervals, overlap } from './accounting-sweep.js';
import type { TimeSpan } from './accounting-sweep.js';

export interface PreparedGroup {
  readonly spans: readonly TimeSpan[];
  readonly issues: readonly WorkIssue[];
  readonly actual: readonly Interval[];
  readonly exceptionCoverage: readonly Interval[];
  readonly expectedByAssignment: ReadonlyMap<string, readonly Interval[]>;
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

/** Convert facts into interval contributions once, retaining each contributing source. */
export function prepareGroup(
  group: FactGroup,
  context: Interval,
  dates: AccountingDates,
): PreparedGroup {
  const spans: TimeSpan[] = [];
  const issues: WorkIssue[] = [];
  const expectedByAssignment = new Map<string, readonly Interval[]>();
  // Full planned coverage is only needed for approved date-based leave/absence.
  let fullExpected: Interval[] | undefined;
  for (const exception of group.exceptions)
    if (exception.period.kind === 'dates') {
      fullExpected = [];
      break;
    }
  const actual: Interval[] = [];
  const exceptionCoverage: Interval[] = [];
  const reconciled = new Set<string>();
  const issue = (
    code: string,
    message: string,
    sourceIds: readonly string[],
    interval?: Interval,
  ): void => {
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
    assertInterval(assignment);
    checkBreaks(assignment.breaks, assignment);
    if (assignment.kind !== 'active') continue;
    const full = subtractIntervals([assignment], assignment.breaks);
    if (fullExpected) for (const piece of full) fullExpected.push(piece);
    const pieces = intersectSortedIntervals(full, context);
    expectedByAssignment.set(assignment.id, pieces);
    for (const piece of pieces) {
      spans.push({ ...piece, kind: 'expected', source: assignment });
    }
  }

  for (const record of group.records) {
    for (const eventId of record.evidence.eventIds ?? []) reconciled.add(eventId);
    // Deliberate discard or correction retains ownership of immutable evidence.
    if (
      record.state === 'voided' ||
      record.startMs >= context.endMs ||
      (record.endMs !== null && record.endMs <= context.startMs)
    )
      continue;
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
    const pieces = intersectSortedIntervals(subtractIntervals([physical], record.breaks), context);
    const kind = record.kind === 'active' ? 'work' : 'standby';
    for (const piece of pieces) {
      spans.push({ ...piece, kind, source: record });
      if (kind === 'work') actual.push(piece);
    }
    for (const pause of record.breaks) {
      const piece = overlap(pause, context);
      if (piece) spans.push({ ...piece, kind: 'break', source: record, paid: pause.paid });
    }
  }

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
      exceptionCoverage.push(piece);
      spans.push({ ...piece, kind: 'exception', source: exception, paid: exception.paid });
    }
  }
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
    actual: unionIntervals(actual),
    exceptionCoverage: unionIntervals(exceptionCoverage),
  };
}
