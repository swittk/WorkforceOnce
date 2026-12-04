import type {
  Interval,
  WorkCalculation,
  PersonWorkSummary,
  WorkEntry,
  WorkException,
  WorkFacts,
  WorkIssue,
  WorkQuery,
  WorkSummary,
} from './model.js';
import { WorkforceError } from './errors.js';
import { assertInterval, overlaps, subtractIntervals } from './intervals.js';
import {
  arrangementRange,
  collectGroups,
  recordAttributedTo,
  compareText,
  prepareAccountingContext,
  assignmentContext,
} from './accounting-context.js';
import type { FactGroup, AccountingContextPlan } from './accounting-context.js';
import { CalendarIndex, buildCalendar } from './accounting-calendar.js';
import type { CalendarSegment } from './accounting-calendar.js';
import { prepareGroup } from './accounting-segments.js';
import type { PreparedGroup } from './accounting-segments.js';
import { intersectSortedIntervals, overlap, sweepTime } from './accounting-sweep.js';
import type { TimeSpan } from './accounting-sweep.js';
import { personSummaryFromEngagement, summarizePerson } from './person-accounting.js';
import {
  addEntry,
  addSliceSummary,
  emptySummary,
  makeEntry,
  normalizeIssues,
  sourceIds,
} from './accounting-output.js';

export { requiredContext, calculationInputKey } from './accounting-context.js';

const MINUTE_MS = 60_000;
const problemMessages: Readonly<Record<string, string>> = {
  'missing-arrangement':
    'Work has no effective arrangement; dates are provisional and time is unclassified.',
  'unconfigured-policy': 'No time policy has been configured; worked time is unclassified.',
  'unconfigured-calendar': 'No calendar has been configured; day classification is unknown.',
  'overlapping-arrangements': 'Multiple arrangements apply to this physical interval.',
  'missing-policy': 'The effective arrangement references a missing time policy.',
  'missing-calendar':
    'The effective arrangement references a missing calendar; day classifications are unresolved.',
};

function calendarAt(segments: readonly CalendarSegment[], atMs: number): CalendarSegment {
  let low = 0,
    high = segments.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (segments[middle]!.endMs <= atMs) low = middle + 1;
    else high = middle;
  }
  return segments[Math.min(low, segments.length - 1)]!;
}

function firstCoverage(
  windows: readonly Interval[],
  actual: readonly Interval[],
): number | undefined {
  for (const window of windows) {
    let low = 0,
      high = actual.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (actual[middle]!.endMs <= window.startMs) low = middle + 1;
      else high = middle;
    }
    const piece = actual[low];
    if (piece && piece.startMs < window.endMs) return Math.max(piece.startMs, window.startMs);
  }
  return undefined;
}

function latenessIssues(
  group: FactGroup,
  prepared: PreparedGroup,
  segments: readonly CalendarSegment[],
  context: Interval,
): WorkIssue[] {
  const result: WorkIssue[] = [];
  for (const assignment of group.assignments) {
    const expected = prepared.expectedByAssignment.get(assignment.id);
    if (!expected?.length) continue;
    if (assignment.startMs < context.startMs) {
      // Earlier attendance is outside the complete fact set. Do not turn the
      // clipped boundary into a new arrival; an initial break can move the true
      // first required active instant into the fetched context.
      const originalStart = subtractIntervals([assignment], assignment.breaks)[0]!.startMs;
      if (originalStart < context.startMs) continue;
    }
    const exceptions = intersectSortedIntervals(prepared.exceptionCoverage, {
      startMs: expected[0]!.startMs,
      endMs: expected[expected.length - 1]!.endMs,
    });
    const needed = subtractIntervals(expected, exceptions);
    if (!needed.length) continue;
    const first = needed[0]!.startMs;
    const arrival = firstCoverage(needed, prepared.actual);
    if (arrival === undefined || arrival <= first) continue;
    const policy = calendarAt(segments, first).policy;
    if (!policy || arrival - first <= policy.latenessToleranceMinutes * MINUTE_MS) continue;
    result.push({
      code: 'late-arrival',
      severity: 'warning',
      message: 'Actual arrival is later than the expected start and its configured tolerance.',
      personId: group.personId,
      engagementId: group.engagementId,
      sourceIds: [assignment.id],
      interval: { startMs: first, endMs: arrival },
    });
  }
  return result;
}

function calculateGroup(
  group: FactGroup,
  query: WorkQuery,
  context: Interval,
  calendars: CalendarIndex,
  includeEntries = true,
  physicalSpans?: TimeSpan[],
): {
  readonly entries: WorkEntry[];
  readonly summary: WorkSummary;
  readonly issues: readonly WorkIssue[];
} {
  const prepared = prepareGroup(group, context);
  if (physicalSpans) {
    for (const span of prepared.spans) {
      if (
        (span.kind === 'expected' || span.kind === 'work' || span.kind === 'standby') &&
        overlaps(span, query)
      )
        physicalSpans.push(span);
    }
  }
  const calendar = buildCalendar(group, context, calendars);
  const entries: WorkEntry[] = [];
  const summary = emptySummary(group);
  const issues: WorkIssue[] = [...prepared.issues, ...calendar.issues];
  const days = new Map<string, number>();
  const weeks = new Map<string, number>();
  let expectedWeeklyMinutes: number | undefined;
  let consistentWeeklyExpectation = true;
  for (const value of group.arrangements) {
    if (!overlaps(arrangementRange(value), query)) continue;
    if (
      value.expectation.kind !== 'weekly' ||
      (expectedWeeklyMinutes !== undefined && expectedWeeklyMinutes !== value.expectation.minutes)
    ) {
      consistentWeeklyExpectation = false;
      break;
    }
    expectedWeeklyMinutes = value.expectation.minutes;
  }
  if (consistentWeeklyExpectation && expectedWeeklyMinutes !== undefined)
    summary.expectedWeeklyMinutes = expectedWeeklyMinutes;
  const plannedDuties = new Set<string>(),
    plannedActivities = new Set<string>();
  for (const assignment of group.assignments) {
    if (!overlaps(calendars.day(assignment.rosterDate, assignment.timeZone), query)) continue;
    summary.assignmentCount++;
    const key =
      assignment.dutyId === undefined
        ? JSON.stringify(['assignment', assignment.id])
        : JSON.stringify(['duty', assignment.dutyId]);
    plannedDuties.add(key);
    if (assignment.activityId !== undefined) {
      const dimension = JSON.stringify([key, assignment.activityId]);
      if (!plannedActivities.has(dimension)) {
        plannedActivities.add(dimension);
        summary.plannedDutiesByActivity[assignment.activityId] =
          (summary.plannedDutiesByActivity[assignment.activityId] ?? 0) + 1;
      }
    }
  }
  summary.plannedDutyCount = plannedDuties.size;
  const workedDuties = new Set<string>(),
    workedActivities = new Set<string>();
  const day = (date: string, zone: string) => calendars.day(date, zone);
  for (const record of group.records) {
    if (
      record.state !== 'current' ||
      record.kind !== 'active' ||
      record.endMs === null ||
      record.pendingBreak
    )
      continue;
    if (!recordAttributedTo(record, query, day)) continue;
    let worked = record.endMs - record.startMs;
    for (const pause of record.breaks) worked -= pause.endMs - pause.startMs;
    if (worked <= 0) continue;
    const key =
      record.dutyId !== undefined
        ? JSON.stringify(['duty', record.dutyId])
        : record.assignmentId !== undefined
          ? JSON.stringify(['assignment', record.assignmentId])
          : JSON.stringify(['record', record.id]);
    workedDuties.add(key);
    if (record.activityId !== undefined) {
      const dimension = JSON.stringify([key, record.activityId]);
      if (!workedActivities.has(dimension)) {
        workedActivities.add(dimension);
        summary.workedDutiesByActivity[record.activityId] =
          (summary.workedDutiesByActivity[record.activityId] ?? 0) + 1;
      }
    }
  }
  summary.workedDutyCount = workedDuties.size;

  const issue = (
    code: string,
    message: string,
    spans: readonly TimeSpan[],
    interval: Interval,
  ): void => {
    issues.push({
      code,
      severity: 'blocking',
      message,
      personId: group.personId,
      engagementId: group.engagementId,
      sourceIds: sourceIds(spans),
      interval: { startMs: interval.startMs, endMs: interval.endMs },
    });
  };
  const emit = (
    interval: Interval,
    metadata: CalendarSegment,
    spans: readonly TimeSpan[],
    kind: WorkEntry['kind'],
    timeClass: WorkEntry['timeClass'],
    paid: boolean,
    credited: boolean,
  ): void => {
    const clipped = overlap(interval, query);
    if (!clipped) return;
    if (includeEntries) {
      const entry = makeEntry(group, clipped, metadata, spans, kind, timeClass, paid, credited);
      entries.push(entry);
      addEntry(summary, entry);
    } else addSliceSummary(summary, clipped, metadata, spans, kind, timeClass, paid, credited);
  };
  let calendarCursor = 0;
  const cuts: number[] = [];
  for (const segment of calendar.segments) cuts.push(segment.startMs, segment.endMs);
  for (const slice of sweepTime(prepared.spans, cuts)) {
    while (calendar.segments[calendarCursor]!.endMs <= slice.startMs) calendarCursor++;
    const metadata = calendar.segments[calendarCursor]!;
    const clipped = overlap(slice, query);
    if (metadata.problems.length) {
      const ids = new Set<string>();
      for (const spans of [
        slice.work,
        slice.standby,
        slice.breaks,
        slice.expected,
        slice.exceptions,
      ])
        for (const span of spans) ids.add(span.source.id);
      if (metadata.arrangement) ids.add(metadata.arrangement.id);
      const problemSourceIds = [...ids].sort(compareText);
      for (const code of metadata.problems) {
        issues.push({
          code,
          severity:
            code === 'missing-arrangement' ||
            code === 'unconfigured-policy' ||
            code === 'unconfigured-calendar'
              ? 'warning'
              : 'blocking',
          message: problemMessages[code]!,
          personId: group.personId,
          engagementId: group.engagementId,
          sourceIds: problemSourceIds,
          interval: { startMs: slice.startMs, endMs: slice.endMs },
        });
      }
    }
    if (clipped) {
      const duration = clipped.endMs - clipped.startMs;
      if (slice.expected.length) summary.plannedMs += duration;
      if (slice.work.length && !slice.expected.length) summary.outsidePlanMs += duration;
      if (slice.expected.length && !slice.work.length && !slice.exceptions.length)
        summary.unexplainedMs += duration;
    }
    if (slice.expected.length && !slice.work.length && !slice.exceptions.length) {
      issue(
        'unexplained-attendance',
        'Expected active time has no reconciled work or approved exception.',
        slice.expected,
        slice,
      );
    }

    if (slice.work.length) {
      const dayKey = JSON.stringify([metadata.arrangement?.timeZone ?? 'UTC', metadata.localDate]);
      const before = days.get(dayKey) ?? 0;
      const threshold = metadata.policy?.dailyThresholdMinutes;
      const ordinaryMs = Math.min(
        slice.endMs - slice.startMs,
        threshold === undefined ? Infinity : Math.max(0, threshold * MINUTE_MS - before),
      );
      const ordinaryEnd = slice.startMs + ordinaryMs;
      if (ordinaryMs > 0) {
        const weekBefore = metadata.weekKey ? (weeks.get(metadata.weekKey) ?? 0) : 0;
        const weeklyThreshold = metadata.policy?.weeklyThresholdMinutes;
        const regularMs = Math.min(
          ordinaryMs,
          weeklyThreshold === undefined
            ? Infinity
            : Math.max(0, weeklyThreshold * MINUTE_MS - weekBefore),
        );
        if (regularMs > 0)
          emit(
            { startMs: slice.startMs, endMs: slice.startMs + regularMs },
            metadata,
            slice.work,
            'work',
            metadata.policy ? 'regular' : 'unclassified',
            true,
            true,
          );
        if (regularMs < ordinaryMs)
          emit(
            { startMs: slice.startMs + regularMs, endMs: ordinaryEnd },
            metadata,
            slice.work,
            'work',
            'weekly-overtime',
            true,
            true,
          );
        if (metadata.weekKey) weeks.set(metadata.weekKey, weekBefore + ordinaryMs);
      }
      if (ordinaryEnd < slice.endMs)
        emit(
          { startMs: ordinaryEnd, endMs: slice.endMs },
          metadata,
          slice.work,
          'work',
          'daily-overtime',
          true,
          true,
        );
      days.set(dayKey, before + slice.endMs - slice.startMs);
    }

    if (slice.standby.length) emit(slice, metadata, slice.standby, 'standby', null, false, false);
    // Simultaneous active evidence takes precedence over break evidence.
    if (slice.breaks.length && !slice.work.length) {
      let paid = false;
      let unpaid = false;
      for (const span of slice.breaks) {
        if (span.paid) paid = true;
        else unpaid = true;
        if (paid && unpaid) break;
      }
      const conflict = paid && unpaid;
      if (conflict)
        issue(
          'break-treatment-conflict',
          'Overlapping break evidence disagrees about paid treatment.',
          slice.breaks,
          slice,
        );
      emit(
        slice,
        metadata,
        slice.breaks,
        'break',
        null,
        paid,
        paid && !conflict && metadata.policy?.paidBreaks === 'include',
      );
    }
    if (slice.exceptions.length) {
      const exception = slice.exceptions[0]!.source as WorkException;
      let conflictingTreatment = false;
      for (let index = 1; index < slice.exceptions.length; index++) {
        const value = slice.exceptions[index]!.source as WorkException;
        if (
          value.type !== exception.type ||
          value.code !== exception.code ||
          value.paid !== exception.paid
        ) {
          conflictingTreatment = true;
          break;
        }
      }
      if (conflictingTreatment)
        issue(
          'overlapping-exceptions',
          'Overlapping exceptions have different codes or treatment and need reconciliation.',
          slice.exceptions,
          slice,
        );
      if (slice.work.length)
        issue(
          'work-exception-conflict',
          'Actual work overlaps an approved exception; work is retained and exception credit is withheld.',
          [...slice.work, ...slice.exceptions],
          slice,
        );
      if (!slice.work.length && !conflictingTreatment) {
        emit(
          slice,
          metadata,
          slice.exceptions,
          exception.type,
          null,
          exception.paid,
          exception.paid,
        );
      }
    }
  }
  for (const problem of latenessIssues(group, prepared, calendar.segments, context))
    issues.push(problem);
  return { entries, summary, issues };
}

/**
 * Calculate complete local days/weeks, then clip output to the requested report.
 * The caller supplies a coherent and complete fact set for the declared context.
 */
export function calculateWork(input: {
  readonly facts: WorkFacts;
  readonly query: WorkQuery;
  readonly context: Interval;
}): WorkCalculation {
  const { facts, query, context } = input;
  assertInterval(query);
  assertInterval(context);
  const plan = prepareAccountingContext({
    query,
    arrangements: facts.arrangements,
    policies: facts.policies,
  });
  const needed = assignmentContext(plan, facts.exceptions);
  if (context.startMs > needed.startMs || context.endMs < needed.endMs) {
    throw new WorkforceError(
      'INCOMPLETE_CONTEXT',
      'Calculation context must include complete relevant local days and counting weeks.',
    );
  }
  return calculatePreparedWork(facts, plan, needed);
}

/** Internal shared path for already-resolved store and pure queries. */
export function calculatePreparedWork(
  facts: WorkFacts,
  plan: AccountingContextPlan,
  needed: Interval,
  includeEntries = true,
): WorkCalculation {
  const query = plan.query;
  const selected = collectGroups(facts, query, plan);
  const calendars = new CalendarIndex(facts);
  const entries: WorkEntry[] = [];
  const summaries: WorkSummary[] = [];
  const personSummaries: PersonWorkSummary[] = [];
  const issues: WorkIssue[] = [];
  // collectGroups orders by person then engagement. Only multi-engagement
  // people need physical spans retained for a second, person-level sweep.
  const groups = selected.groups;
  for (let first = 0; first < groups.length; ) {
    const personId = groups[first]!.personId;
    let end = first + 1;
    while (end < groups.length && groups[end]!.personId === personId) end++;
    const physicalSpans: TimeSpan[] | undefined = end - first > 1 ? [] : undefined;
    const engagementIds: string[] | undefined = physicalSpans ? [] : undefined;
    for (let i = first; i < end; i++) {
      const group = groups[i]!;
      const result = calculateGroup(
        group,
        query,
        group.context,
        calendars,
        includeEntries,
        physicalSpans,
      );
      for (const entry of result.entries) entries.push(entry);
      summaries.push(result.summary);
      for (const problem of result.issues) issues.push(problem);
      if (engagementIds) engagementIds.push(group.engagementId);
      else personSummaries.push(personSummaryFromEngagement(result.summary));
    }
    if (physicalSpans)
      personSummaries.push(summarizePerson(personId, engagementIds!, physicalSpans, query, issues));
    first = end;
  }
  sortEntries(entries);
  return {
    query,
    context: needed,
    entries,
    summaries,
    personSummaries,
    issues: normalizeIssues(issues),
    inputs: selected.inputs,
  };
}

function sortEntries(entries: WorkEntry[]): void {
  entries.sort(
    (a, b) =>
      compareText(a.personId, b.personId) ||
      compareText(a.engagementId, b.engagementId) ||
      a.startMs - b.startMs ||
      compareText(a.kind, b.kind) ||
      a.endMs - b.endMs ||
      compareText(JSON.stringify(a.sourceIds), JSON.stringify(b.sourceIds)),
  );
}

/** Each engagement uses precisely the same accounting path and input references as a single-person query. */
export function* calculatePreparedEngagements(
  facts: WorkFacts,
  plan: AccountingContextPlan,
): IterableIterator<WorkCalculation> {
  const selected = collectGroups(facts, plan.query, plan, true);
  const calendars = new CalendarIndex(facts);
  for (const group of selected.groups) {
    const query = {
      startMs: plan.query.startMs,
      endMs: plan.query.endMs,
      personIds: [group.personId],
      engagementIds: [group.engagementId],
    };
    const result = calculateGroup(group, query, group.context, calendars);
    const entries = result.entries;
    sortEntries(entries);
    let startMs = group.context.startMs,
      endMs = group.context.endMs;
    for (const range of group.leaveRanges) {
      startMs = Math.min(startMs, range.startMs);
      endMs = Math.max(endMs, range.endMs);
    }
    yield {
      query,
      context: { startMs, endMs },
      entries,
      summaries: [result.summary],
      personSummaries: [personSummaryFromEngagement(result.summary)],
      issues: normalizeIssues(result.issues),
      inputs: group.inputs,
    };
  }
}
