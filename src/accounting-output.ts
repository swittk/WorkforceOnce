import type { DayKind, Interval, WorkEntry, WorkIssue, WorkSummary } from './model.js';
import { compareText } from './accounting-context.js';
import type { FactGroup } from './accounting-context.js';
import type { CalendarSegment } from './accounting-calendar.js';
import type { TimeSpan } from './accounting-sweep.js';

export type MutableSummary = { -readonly [K in keyof WorkSummary]: WorkSummary[K] } & {
  byDayKind: Record<DayKind, number>;
  byCode: Record<string, number>;
  byActivity: Record<string, number>;
  byLocation: Record<string, number>;
};
export function emptySummary(group: FactGroup): MutableSummary {
  return {
    personId: group.personId,
    engagementId: group.engagementId,
    plannedMs: 0,
    workedMs: 0,
    creditedMs: 0,
    regularMs: 0,
    dailyOvertimeMs: 0,
    weeklyOvertimeMs: 0,
    breakMs: 0,
    paidBreakMs: 0,
    standbyMs: 0,
    paidLeaveMs: 0,
    unpaidLeaveMs: 0,
    absenceMs: 0,
    outsidePlanMs: 0,
    unexplainedMs: 0,
    assignmentCount: 0,
    byDayKind: { workday: 0, 'rest-day': 0, holiday: 0 },
    byCode: Object.create(null) as Record<string, number>,
    byActivity: Object.create(null) as Record<string, number>,
    byLocation: Object.create(null) as Record<string, number>,
  };
}
export function sourceIds(spans: readonly TimeSpan[]): string[] {
  const ids = new Set<string>();
  for (const span of spans) ids.add(span.source.id);
  return [...ids].sort(compareText);
}
export function makeEntry(
  group: FactGroup,
  interval: Interval,
  metadata: CalendarSegment,
  spans: readonly TimeSpan[],
  kind: WorkEntry['kind'],
  timeClass: WorkEntry['timeClass'],
  paid: boolean,
  credited: boolean,
): WorkEntry {
  const codes = new Set(metadata.codes),
    activities = new Set<string>(),
    locations = new Set<string>(),
    ids = new Set<string>();
  for (const { source } of spans) {
    ids.add(source.id);
    if ('classificationCodes' in source)
      for (const code of source.classificationCodes) codes.add(code);
    if ('code' in source) codes.add(source.code);
    if ('activityId' in source && source.activityId) activities.add(source.activityId);
    if ('locationId' in source && source.locationId) locations.add(source.locationId);
  }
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
    codes: [...codes].sort(compareText),
    activityIds: [...activities].sort(compareText),
    locationIds: [...locations].sort(compareText),
    sourceIds: [...ids].sort(compareText),
    ...(metadata.policy
      ? { policyId: metadata.policy.id, policyRevision: metadata.policy.revision }
      : {}),
  };
}
/** Dimensional subtotals are worked-time attribution and can overlap. */
export function addEntry(summary: MutableSummary, entry: WorkEntry): void {
  const duration = entry.quantityMs;
  summary.creditedMs += entry.creditedMs;
  if (entry.kind === 'work') {
    summary.workedMs += duration;
    if (entry.timeClass === 'daily-overtime') summary.dailyOvertimeMs += duration;
    else if (entry.timeClass === 'weekly-overtime') summary.weeklyOvertimeMs += duration;
    else summary.regularMs += duration;
    summary.byDayKind[entry.dayKind] += duration;
    for (const code of entry.codes) summary.byCode[code] = (summary.byCode[code] ?? 0) + duration;
    for (const id of entry.activityIds)
      summary.byActivity[id] = (summary.byActivity[id] ?? 0) + duration;
    for (const id of entry.locationIds)
      summary.byLocation[id] = (summary.byLocation[id] ?? 0) + duration;
  } else if (entry.kind === 'break') {
    summary.breakMs += duration;
    if (entry.paid) summary.paidBreakMs += duration;
  } else if (entry.kind === 'standby') summary.standbyMs += duration;
  else if (entry.kind === 'leave') {
    if (entry.paid) summary.paidLeaveMs += duration;
    else summary.unpaidLeaveMs += duration;
  } else summary.absenceMs += duration;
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
