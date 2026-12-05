import type { DayKind, Interval, WorkEntry, WorkIssue, WorkSummary } from './model.js';
import { compareText } from './accounting-context.js';
import type { FactGroup } from './accounting-context.js';
import type { CalendarSegment } from './accounting-calendar.js';
import type { TimeSpan, ActiveSpans } from './accounting-sweep.js';

export type MutableSummary = { -readonly [K in keyof WorkSummary]: WorkSummary[K] } & {
  byDayKind: Record<DayKind, number>;
  byCode: Record<string, number>;
  byActivity: Record<string, number>;
  byLocation: Record<string, number>;
  plannedDutiesByActivity: Record<string, number>;
  workedDutiesByActivity: Record<string, number>;
  attendedDutiesByActivity: Record<string, number>;
};
export function emptySummary(group: FactGroup): MutableSummary {
  return {
    personId: group.personId,
    engagementId: group.engagementId,
    plannedWorkMs: 0,
    plannedStandbyMs: 0,
    workedMs: 0,
    creditedMs: 0,
    regularMs: 0,
    unclassifiedMs: 0,
    dailyOvertimeMs: 0,
    weeklyOvertimeMs: 0,
    breakMs: 0,
    paidBreakMs: 0,
    creditedBreakMs: 0,
    disputedBreakMs: 0,
    standbyMs: 0,
    paidLeaveMs: 0,
    unpaidLeaveMs: 0,
    absenceMs: 0,
    paidAbsenceMs: 0,
    outsidePlanMs: 0,
    unexplainedMs: 0,
    assignmentCount: 0,
    plannedDutyCount: 0,
    workedDutyCount: 0,
    attendedDutyCount: 0,
    plannedDutiesByActivity: Object.create(null),
    workedDutiesByActivity: Object.create(null),
    attendedDutiesByActivity: Object.create(null),
    byDayKind: { workday: 0, 'rest-day': 0, holiday: 0 },
    byCode: Object.create(null) as Record<string, number>,
    byActivity: Object.create(null) as Record<string, number>,
    byLocation: Object.create(null) as Record<string, number>,
  };
}
export function sourceIds(spans: Iterable<TimeSpan>): string[] {
  const ids = new Set<string>();
  for (const span of spans) ids.add(span.source.id);
  return [...ids].sort(compareText);
}
function attribution(metadata: CalendarSegment, spans: ActiveSpans, withSourceIds: boolean) {
  const codes = new Set(metadata.codes),
    activities = new Set<string>(),
    locations = new Set<string>();
  const ids = withSourceIds ? new Set<string>() : undefined;
  for (const { source } of spans) {
    ids?.add(source.id);
    if ('classificationCodes' in source)
      for (const code of source.classificationCodes) codes.add(code);
    if ('code' in source) codes.add(source.code);
    if ('activityId' in source && source.activityId) activities.add(source.activityId);
    if ('locationId' in source && source.locationId) locations.add(source.locationId);
  }
  return { codes, activities, locations, ids };
}
export interface EntryAttribution {
  readonly codes: readonly string[];
  readonly activityIds: readonly string[];
  readonly locationIds: readonly string[];
  readonly sourceIds: readonly string[];
}
const EMPTY_IDS: readonly string[] = [];
/** The common one-source case needs no Sets for source/activity/location. */
function workCodes(metadata: CalendarSegment, sourceCodes: readonly string[]): readonly string[] {
  if (!sourceCodes.length) return metadata.codes;
  if (sourceCodes.length === 1 && !metadata.codes.length) return sourceCodes;
  const codes = new Set(metadata.codes);
  for (const code of sourceCodes) codes.add(code);
  return [...codes].sort(compareText);
}
export function entryAttribution(metadata: CalendarSegment, spans: ActiveSpans): EntryAttribution {
  if (spans.size === 1) {
    const source = spans.first!.source;
    return {
      codes: workCodes(
        metadata,
        'classificationCodes' in source
          ? source.classificationCodes
          : 'code' in source
            ? [source.code]
            : EMPTY_IDS,
      ),
      activityIds: 'activityId' in source && source.activityId ? [source.activityId] : EMPTY_IDS,
      locationIds: 'locationId' in source && source.locationId ? [source.locationId] : EMPTY_IDS,
      sourceIds: [source.id],
    };
  }
  const { codes, activities, locations, ids } = attribution(metadata, spans, true);
  return {
    codes: [...codes].sort(compareText),
    activityIds: [...activities].sort(compareText),
    locationIds: [...locations].sort(compareText),
    sourceIds: [...ids!].sort(compareText),
  };
}
export function makeEntry(
  group: FactGroup,
  interval: Interval,
  metadata: CalendarSegment,
  dimensions: EntryAttribution,
  kind: WorkEntry['kind'],
  timeClass: WorkEntry['timeClass'],
  paid: boolean | null,
  credited: boolean,
): WorkEntry {
  const quantityMs = interval.endMs - interval.startMs;
  return {
    ...interval,
    personId: group.personId,
    engagementId: group.engagementId,
    kind,
    timeClass,
    quantityMs,
    creditedMs: credited ? quantityMs : 0,
    paid,
    localDate: metadata.localDate,
    dayKind: metadata.dayKind,
    ...dimensions,
    ...(metadata.policy
      ? { policyId: metadata.policy.id, policyRevision: metadata.policy.revision }
      : {}),
  };
}
/** All output modes use the same quantity accounting. */
export function addQuantity(
  summary: MutableSummary,
  kind: WorkEntry['kind'],
  timeClass: WorkEntry['timeClass'],
  duration: number,
  creditedMs: number,
  paid: boolean | null,
  dayKind: DayKind | null,
): void {
  summary.creditedMs += creditedMs;
  if (kind === 'work') {
    summary.workedMs += duration;
    if (timeClass === 'daily-overtime') summary.dailyOvertimeMs += duration;
    else if (timeClass === 'weekly-overtime') summary.weeklyOvertimeMs += duration;
    else if (timeClass === 'unclassified') summary.unclassifiedMs += duration;
    else summary.regularMs += duration;
    if (dayKind !== null) summary.byDayKind[dayKind] += duration;
  } else if (kind === 'break') {
    summary.breakMs += duration;
    if (paid === true) summary.paidBreakMs += duration;
    else if (paid === null) summary.disputedBreakMs += duration;
    summary.creditedBreakMs += creditedMs;
  } else if (kind === 'standby') summary.standbyMs += duration;
  else if (kind === 'leave') {
    if (paid) summary.paidLeaveMs += duration;
    else summary.unpaidLeaveMs += duration;
  } else {
    summary.absenceMs += duration;
    if (paid) summary.paidAbsenceMs += duration;
  }
}
function addDimension(totals: Record<string, number>, id: string, duration: number): void {
  totals[id] = (totals[id] ?? 0) + duration;
}
export function addDimensions(
  summary: MutableSummary,
  dimensions: EntryAttribution,
  duration: number,
): void {
  for (const code of dimensions.codes) addDimension(summary.byCode, code, duration);
  for (const id of dimensions.activityIds) addDimension(summary.byActivity, id, duration);
  for (const id of dimensions.locationIds) addDimension(summary.byLocation, id, duration);
}
/** Only quantities, without constructing output attribution arrays. */
export function addWorkAttribution(
  summary: MutableSummary,
  metadata: CalendarSegment,
  spans: ActiveSpans,
  duration: number,
): void {
  if (spans.size === 1) {
    const source = spans.first!.source;
    if ('classificationCodes' in source) {
      if (source.activityId) addDimension(summary.byActivity, source.activityId, duration);
      if (source.locationId) addDimension(summary.byLocation, source.locationId, duration);
      for (const code of workCodes(metadata, source.classificationCodes))
        addDimension(summary.byCode, code, duration);
      return;
    }
  }
  const { codes, activities, locations } = attribution(metadata, spans, false);
  for (const code of codes) addDimension(summary.byCode, code, duration);
  for (const id of activities) addDimension(summary.byActivity, id, duration);
  for (const id of locations) addDimension(summary.byLocation, id, duration);
}
/** Coalesce adjacent instances of one discrepancy without dropping provenance. */
export function normalizeIssues(issues: readonly WorkIssue[]): WorkIssue[] {
  const buckets = new Map<string, WorkIssue[]>();
  for (const issue of issues) {
    const sourceIds = [...new Set(issue.sourceIds)].sort(compareText);
    const normalized = { ...issue, sourceIds };
    const key = JSON.stringify([
      issue.personId,
      issue.engagementId,
      issue.code,
      issue.severity,
      issue.message,
      sourceIds,
    ]);
    const bucket = buckets.get(key);
    if (bucket) bucket.push(normalized);
    else buckets.set(key, [normalized]);
  }
  const result: WorkIssue[] = [];
  for (const bucket of buckets.values()) {
    bucket.sort((a, b) => (a.interval?.startMs ?? -Infinity) - (b.interval?.startMs ?? -Infinity));
    let current: WorkIssue | undefined;
    for (const issue of bucket) {
      if (!current) {
        current = issue;
        continue;
      }
      if (!current.interval && !issue.interval) continue;
      if (current.interval && issue.interval && issue.interval.startMs <= current.interval.endMs) {
        current = {
          ...current,
          interval: {
            startMs: current.interval.startMs,
            endMs: Math.max(current.interval.endMs, issue.interval.endMs),
          },
        };
      } else {
        result.push(current);
        current = issue;
      }
    }
    if (current) result.push(current);
  }
  return result.sort(
    (a, b) =>
      compareText(a.personId ?? '', b.personId ?? '') ||
      compareText(a.engagementId ?? '', b.engagementId ?? '') ||
      (a.interval?.startMs ?? -Infinity) - (b.interval?.startMs ?? -Infinity) ||
      compareText(a.code, b.code) ||
      compareText(JSON.stringify(a.sourceIds), JSON.stringify(b.sourceIds)),
  );
}
