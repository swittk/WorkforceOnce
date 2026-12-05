import type {
  Interval,
  WorkCalculation,
  PersonWorkSummary,
  WorkEntry,
  WorkException,
  WorkFacts,
  WorkIssue,
  WorkIssueCode,
  CalendarIssueCode,
  WorkQuery,
  WorkSummary,
} from './model.js';
import { WorkforceError } from './errors.js';
import { assertInterval, overlaps, subtractIntervals } from './intervals.js';
import {
  arrangementRange,
  collectGroups,
  compareText,
  prepareAccountingContext,
  assignmentContext,
} from './accounting-context.js';
import type { FactGroup, AccountingContextPlan } from './accounting-context.js';
import { CalendarIndex } from './accounting-calendar.js';
import type { CalendarSegment } from './accounting-calendar.js';
import { prepareGroup } from './accounting-segments.js';
import type { PreparedGroup } from './accounting-segments.js';
import { intersectSortedIntervals, overlap, TimeSweep } from './accounting-sweep.js';
import type { TimeSpan, ActiveSpans } from './accounting-sweep.js';
import { personSummaryFromEngagement, summarizePerson } from './person-accounting.js';
import { OvertimeCounter, SliceTreatment } from './accounting-valuation.js';
import { DerivedCounter } from './derived-time.js';
import { categories, WORK } from './overtime-policy.js';
import {
  addPhysicalQuantity,
  addWorkAttribution,
  addDimensions,
  type EntryAttribution,
  entryAttribution,
  emptySummary,
  makeEntry,
  normalizeIssues,
  sourceIds,
} from './accounting-output.js';

export { requiredContext, calculationInputKey } from './accounting-context.js';

const MINUTE_MS = 60_000;
const problemMessages: Readonly<Record<CalendarIssueCode, string>> = {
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
  if (!prepared.actual.length) return result;
  for (const [assignmentId, planned] of prepared.expectedByAssignment) {
    if (planned.originalStartMs < context.startMs) continue;
    const expected = planned.pieces;
    const exceptions = prepared.exceptionCoverage.length
      ? intersectSortedIntervals(prepared.exceptionCoverage, {
          startMs: expected[0]!.startMs,
          endMs: expected[expected.length - 1]!.endMs,
        })
      : [];
    const needed = exceptions.length ? subtractIntervals(expected, exceptions) : expected;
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
      sourceIds: [assignmentId],
      interval: { startMs: first, endMs: arrival },
    });
  }
  return result;
}

/** Reconcile one person/engagement with its own counting-period context and policy. */
function calculateGroup(
  group: FactGroup,
  query: WorkQuery,
  context: Interval,
  calendars: CalendarIndex,
  includeEntries = true,
  physicalSpans?: { active: TimeSpan[]; plannedStandby: Interval[] },
  includeIssues = true,
): {
  readonly entries: WorkEntry[];
  readonly summary: WorkSummary;
  readonly issues: readonly WorkIssue[];
} {
  const summary = emptySummary(group);
  const prepared = prepareGroup(group, context, calendars.dates, query, summary, includeIssues);
  if (physicalSpans) {
    for (const spans of [
      prepared.streams.expected,
      prepared.streams.work,
      prepared.streams.standby,
    ])
      for (const span of spans) if (overlaps(span, query)) physicalSpans.active.push(span);
    for (const span of prepared.plannedStandby) physicalSpans.plannedStandby.push(span);
  }
  const calendar = calendars.build(group, context);
  const entries: WorkEntry[] = [];
  const issues: WorkIssue[] = includeIssues ? [...prepared.issues, ...group.policyIssues] : [];
  const slice = new TimeSweep(prepared.streams, calendar.cuts);
  const valuation = new OvertimeCounter(calendar, slice);
  valuation.prepare(calendar, slice);
  const treatment = new SliceTreatment();
  const derived = calendar.derivedCount ? new DerivedCounter(calendar.derivedCount) : undefined;
  let weeklyTargetMinutes: number | undefined;
  let consistentWeeklyTarget = true;
  for (const value of group.arrangements) {
    if (!overlaps(arrangementRange(value, calendars.dates), query)) continue;
    if (
      value.weeklyTargetMinutes === undefined ||
      (weeklyTargetMinutes !== undefined && weeklyTargetMinutes !== value.weeklyTargetMinutes)
    ) {
      consistentWeeklyTarget = false;
      break;
    }
    weeklyTargetMinutes = value.weeklyTargetMinutes;
  }
  if (consistentWeeklyTarget && weeklyTargetMinutes !== undefined)
    summary.weeklyTargetMinutes = weeklyTargetMinutes;
  const issue = (
    code: WorkIssueCode,
    message: string,
    spans: Iterable<TimeSpan>,
    interval: Interval,
  ): void => {
    if (!includeIssues) return;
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
  // Tier splitting is needed only when detailed entries or named tiers are
  // requested. It never reruns the threshold accounting.
  const emitDerived = (
    from: number,
    to: number,
    metadata: CalendarSegment,
    spans: ActiveSpans,
    category: number | undefined,
    attribution: EntryAttribution | undefined,
    kind: WorkEntry['kind'],
    timeClass: WorkEntry['timeClass'],
    paid: boolean | null,
    credited: boolean,
    tier?: string,
  ): void => {
    const write = (start: number, end: number, codes?: readonly string[]) => {
      const left = Math.max(start, clippedStart),
        right = Math.min(end, clippedEnd);
      if (left >= right) return;
      if (codes?.length) {
        const totals = (summary.byDerivedCode ??= Object.create(null) as Record<string, number>);
        for (const code of codes) totals[code] = (totals[code] ?? 0) + right - left;
      }
      if (attribution) {
        const entry = makeEntry(
          group,
          { startMs: left, endMs: right },
          metadata,
          attribution,
          kind,
          timeClass,
          paid,
          credited,
          tier,
        );
        entries.push(codes?.length ? { ...entry, derivedCodes: codes } : entry);
      }
    };
    if (derived && metadata.derived && category !== undefined)
      derived.emit(from, to, metadata, spans, category, timeClass, tier, write);
    else write(from, to);
  };
  const emitOvertime = (
    from: number,
    to: number,
    timeClass: 'daily-overtime' | 'period-overtime' | 'designated-overtime',
    metadata: CalendarSegment,
    attribution: EntryAttribution | undefined,
    kind: WorkEntry['kind'],
    paid: boolean | null,
    credited: boolean,
    tiers: readonly { readonly code: string; readonly limitMs: number }[] | undefined,
    before: number,
    spans: ActiveSpans,
    category: number | undefined,
    tierCode?: string,
  ): void => {
    const tag = derived && metadata.derived && category !== undefined;
    if (from >= to || (!tag && (from >= clippedEnd || to <= clippedStart))) return;
    if (!tag && !attribution && !tiers && tierCode === undefined) return;
    let cursor = from,
      index = 0;
    while (cursor < to) {
      let stop = to,
        code = tierCode;
      if (tiers) {
        while (tiers[index]!.limitMs <= before) index++;
        const tier = tiers[index]!;
        stop = Math.min(to, cursor + tier.limitMs - before);
        code = tier.code;
      }
      const left = Math.max(cursor, clippedStart),
        right = Math.min(stop, clippedEnd);
      if (left < right && code !== undefined)
        summary.overtimeByTier[code] = (summary.overtimeByTier[code] ?? 0) + right - left;
      if (tag)
        emitDerived(
          cursor,
          stop,
          metadata,
          spans,
          category,
          attribution,
          kind,
          timeClass,
          paid,
          credited,
          code,
        );
      else if (left < right && attribution)
        entries.push(
          makeEntry(
            group,
            { startMs: left, endMs: right },
            metadata,
            attribution,
            kind,
            timeClass,
            paid,
            credited,
            code,
          ),
        );
      before += stop - cursor;
      cursor = stop;
    }
  };
  /** Classify a reconciled physical contribution before clipping. A slice may
   * retain several physical views, but only its winning category is valued. */
  const emit = (
    metadata: CalendarSegment,
    spans: ActiveSpans,
    kind: WorkEntry['kind'],
    paid: boolean | null,
    credited: boolean,
    category?: number,
  ): void => {
    const rules = metadata.overtime;
    const valued =
      category !== undefined && rules !== undefined && (rules.mask & (1 << category)) !== 0;
    if (valued) valuation.allocate(slice, metadata, category!, spans);
    const tag = derived && metadata.derived && category !== undefined;
    if (!duration && !tag) return;
    const regularEnd = valued ? valuation.regularEnd : slice.endMs;
    const ordinaryEnd = valued ? valuation.ordinaryEnd : slice.endMs;
    const designated = valued && valuation.designated;
    const regular =
      regularEnd === slice.endMs
        ? duration
        : Math.max(0, Math.min(regularEnd, clippedEnd) - clippedStart);
    const ordinary =
      ordinaryEnd === slice.endMs
        ? duration
        : Math.max(0, Math.min(ordinaryEnd, clippedEnd) - clippedStart);
    const attribution = includeEntries && duration ? entryAttribution(metadata, spans) : undefined;
    if (duration && kind === 'work') {
      summary.workedMs += duration;
      summary.creditedMs += duration;
      if (metadata.dayKind !== null) summary.byDayKind[metadata.dayKind] += duration;
      if (metadata.policy) summary.regularMs += regular;
      else summary.unclassifiedMs += regular;
      if (attribution) addDimensions(summary, attribution, duration);
      else addWorkAttribution(summary, metadata, spans, duration);
    } else if (duration && kind !== 'work')
      addPhysicalQuantity(summary, kind, duration, credited ? duration : 0, paid);
    if (tag)
      emitDerived(
        slice.startMs,
        regularEnd,
        metadata,
        spans,
        category,
        attribution,
        kind,
        kind === 'work' ? (metadata.policy ? 'regular' : 'unclassified') : null,
        paid,
        credited,
      );
    else if (attribution && regular > 0)
      entries.push(
        makeEntry(
          group,
          { startMs: clippedStart, endMs: Math.min(regularEnd, clippedEnd) },
          metadata,
          attribution,
          kind,
          kind === 'work' ? (metadata.policy ? 'regular' : 'unclassified') : null,
          paid,
          credited,
        ),
      );
    const overtime = duration - regular;
    if (overtime === 0 && !tag) return;
    if (tag && regularEnd === slice.endMs) return;
    // The same partition supplies the summary and detailed outputs.
    if (overtime > 0 && category !== WORK) {
      const name = categories[category!]!;
      summary.overtimeByCategory[name] = (summary.overtimeByCategory[name] ?? 0) + overtime;
    }
    if (designated) {
      summary.designatedOvertimeMs += overtime;
      if (tag || attribution || rules?.designatedTier !== undefined)
        emitOvertime(
          slice.startMs,
          slice.endMs,
          'designated-overtime',
          metadata,
          attribution,
          kind,
          paid,
          credited,
          undefined,
          0,
          spans,
          category,
          rules?.designatedTier,
        );
    } else {
      summary.periodOvertimeMs += ordinary - regular;
      summary.dailyOvertimeMs += duration - ordinary;
      if (tag || attribution || rules?.period?.tiers)
        emitOvertime(
          regularEnd,
          ordinaryEnd,
          'period-overtime',
          metadata,
          attribution,
          kind,
          paid,
          credited,
          rules?.period?.tiers,
          valuation.periodTierBefore,
          spans,
          category,
        );
      if (tag || attribution || rules?.daily?.tiers)
        emitOvertime(
          ordinaryEnd,
          slice.endMs,
          'daily-overtime',
          metadata,
          attribution,
          kind,
          paid,
          credited,
          rules?.daily?.tiers,
          valuation.dailyTierBefore,
          spans,
          category,
        );
    }
  };
  let calendarCursor = 0;
  // The cursor yields only active physical slices; each slice lies inside
  // one effective calendar segment. Keep counters for the entire context,
  // but add only the clipped report quantities.
  let clippedStart = 0,
    clippedEnd = 0,
    duration = 0;
  while (slice.advance()) {
    while (calendar.segments[calendarCursor]!.endMs <= slice.startMs) calendarCursor++;
    const metadata = calendar.segments[calendarCursor]!;
    clippedStart = Math.max(slice.startMs, query.startMs);
    clippedEnd = Math.min(slice.endMs, query.endMs);
    duration = Math.max(0, clippedEnd - clippedStart);
    if (includeIssues && metadata.problems.length) {
      const ids = new Set<string>();
      for (const spans of [
        slice.work,
        slice.standby,
        slice.breaks,
        slice.expected,
        slice.exceptions,
      ])
        for (const span of spans) ids.add(span.source.id);
      if (metadata.arrangementIndex !== undefined)
        ids.add(group.arrangements[metadata.arrangementIndex]!.id);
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
    if (duration > 0) {
      if (slice.expected.size) summary.plannedWorkMs += duration;
      if (slice.work.size && !slice.expected.size) summary.outsidePlanMs += duration;
      if (slice.expected.size && !slice.work.size && !slice.exceptions.size)
        summary.unexplainedMs += duration;
    }
    if (includeIssues && slice.expected.size && !slice.work.size && !slice.exceptions.size) {
      issue(
        'unexplained-attendance',
        'Expected active time has no reconciled work or approved exception.',
        slice.expected,
        slice,
      );
    }

    if (slice.work.size) {
      emit(metadata, slice.work, 'work', null, true, WORK);
      if (!slice.exceptions.size && !slice.standby.size) continue;
    } else if (!slice.exceptions.size && !slice.breaks.size && !slice.standby.size) continue;
    treatment.resolve(slice);
    if (slice.exceptions.size) {
      if (includeIssues && treatment.conflictingException)
        issue(
          'overlapping-exceptions',
          'Overlapping exceptions have different codes or treatment and need reconciliation.',
          slice.exceptions,
          slice,
        );
      if (includeIssues && slice.work.size)
        issue(
          'work-exception-conflict',
          'Actual work overlaps an approved exception; work is retained and exception credit is withheld.',
          [...slice.work, ...slice.exceptions],
          slice,
        );
      const exception = treatment.exception;
      if (exception)
        emit(
          metadata,
          slice.exceptions,
          exception.type,
          exception.paid,
          exception.paid,
          treatment.category,
        );
    }
    if (slice.breaks.size && !slice.work.size) {
      const paid = treatment.breakPaid;
      if (includeIssues && paid === null)
        issue(
          'break-treatment-conflict',
          'Overlapping break evidence disagrees about paid treatment.',
          slice.breaks,
          slice,
        );
      emit(
        metadata,
        slice.breaks,
        'break',
        paid,
        paid === true && !treatment.exception?.paid && (metadata.policy?.creditPaidBreaks ?? true),
        treatment.spans === slice.breaks ? treatment.category : undefined,
      );
    }
    if (slice.standby.size)
      emit(
        metadata,
        slice.standby,
        'standby',
        null,
        false,
        treatment.spans === slice.standby ? treatment.category : undefined,
      );
  }
  if (includeIssues)
    for (const problem of latenessIssues(group, prepared, calendar.segments, context))
      issues.push(problem);
  summary.workedOvertimeMs = summary.workedMs - summary.regularMs - summary.unclassifiedMs;
  if (summary.workedOvertimeMs) summary.overtimeByCategory.work = summary.workedOvertimeMs;
  summary.overtimeMs =
    summary.dailyOvertimeMs + summary.periodOvertimeMs + summary.designatedOvertimeMs;
  return { entries, summary, issues };
}

/**
 * Calculate complete local days/counting periods, then clip output to the requested report.
 * The caller supplies a coherent and complete fact set for the declared context.
 * Use requiredContext to determine that envelope before fetching facts. In
 * application code prefer workforce.time.calculate, which performs the reads.
 * This function performs no storage reads or writes.
 *
 * @returns Detailed entries, summaries, person summaries, issues and relevant revisions.
 * @throws WorkforceError with INCOMPLETE_CONTEXT if the declared envelope is too narrow.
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
  quantitiesOnly = false,
): WorkCalculation {
  const query = plan.query;
  const selected = collectGroups(facts, query, plan, false, !quantitiesOnly);
  const calendars = new CalendarIndex(facts, plan.dates);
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
    const physicalSpans =
      end - first > 1 ? { active: [] as TimeSpan[], plannedStandby: [] as Interval[] } : undefined;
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
        !quantitiesOnly,
      );
      for (const entry of result.entries) entries.push(entry);
      summaries.push(result.summary);
      for (const problem of result.issues) issues.push(problem);
      if (engagementIds) engagementIds.push(group.engagementId);
      else personSummaries.push(personSummaryFromEngagement(result.summary));
    }
    if (physicalSpans)
      personSummaries.push(
        summarizePerson(
          personId,
          engagementIds!,
          physicalSpans.active,
          physicalSpans.plannedStandby,
          query,
          quantitiesOnly ? undefined : issues,
        ),
      );
    first = end;
  }
  if (entries.length > 1) sortEntries(entries);
  return {
    query,
    context: needed,
    entries,
    summaries,
    personSummaries,
    issues: issues.length ? normalizeIssues(issues) : [],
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
  const calendars = new CalendarIndex(facts, plan.dates);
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
