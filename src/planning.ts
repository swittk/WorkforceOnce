import type {
  BreakInterval,
  CreateInput,
  DayKind,
  Interval,
  LocalDate,
  LocalSegment,
  LocalInterval,
  WorkAssignment,
  WorkCalendar,
  WorkPattern,
} from './model.js';
import { WorkforceError } from './errors.js';
import { assertInterval, overlaps } from './intervals.js';
import {
  addLocalDays,
  assertLocalDate,
  daysBetween,
  localDateAt,
  paddedLocalDate,
  resolveLocalDateTime,
  weekday,
} from './time.js';

function localPosition(minute: number, dayOffset: number): number {
  if (
    !Number.isInteger(minute) ||
    minute < 0 ||
    minute >= 1440 ||
    !Number.isSafeInteger(dayOffset)
  ) {
    throw new WorkforceError(
      'INVALID_RECORD',
      'Local segments require a minute from zero through 1439 and a whole day offset.',
    );
  }
  const position = dayOffset * 1440 + minute;
  if (!Number.isSafeInteger(position))
    throw new WorkforceError('INVALID_RECORD', 'The local segment offset is out of range.');
  return position;
}

/** Shared local-clock interval validation, including explicit overnight offsets. */
export function validateLocalInterval(segment: LocalInterval): { start: number; end: number } {
  const start = localPosition(segment.startMinute, segment.startDayOffset);
  const end = localPosition(segment.endMinute, segment.endDayOffset);
  if (end <= start)
    throw new WorkforceError('INVALID_RECORD', 'A local segment must end after its start.');
  return { start, end };
}

/** Day offsets are explicit; an earlier end clock never silently means tomorrow. */
export function validateLocalSegment(segment: LocalSegment): void {
  const { start, end } = validateLocalInterval(segment);
  const breaks: { start: number; end: number }[] = [];
  for (const item of segment.breaks ?? []) {
    breaks.push({
      start: localPosition(item.startMinute, item.startDayOffset),
      end: localPosition(item.endMinute, item.endDayOffset),
    });
  }
  breaks.sort((a, b) => a.start - b.start);
  let previousEnd = start;
  for (const item of breaks) {
    if (item.start < previousEnd || item.end <= item.start || item.end > end) {
      throw new WorkforceError(
        'INVALID_RECORD',
        'Breaks must be nonempty, nonoverlapping and inside their local segment.',
      );
    }
    previousEnd = item.end;
  }
}

/** Weekly cadence uses seven-day blocks from anchorDate, then a weekday filter. */
export function patternMatchesDate(
  pattern: Pick<WorkPattern, 'anchorDate' | 'untilDate' | 'recurrence'>,
  date: LocalDate,
): boolean {
  const elapsed = daysBetween(pattern.anchorDate, date);
  if (elapsed < 0 || (pattern.untilDate !== undefined && date >= pattern.untilDate)) return false;
  if (pattern.recurrence.frequency === 'daily') {
    return (
      elapsed % pattern.recurrence.interval === 0 &&
      (pattern.recurrence.weekdays === undefined ||
        pattern.recurrence.weekdays.includes(weekday(date)))
    );
  }
  const day = weekday(date);
  const weekdays = pattern.recurrence.weekdays;
  return (
    Math.floor(elapsed / 7) % pattern.recurrence.interval === 0 &&
    (weekdays === undefined ? day === weekday(pattern.anchorDate) : weekdays.includes(day))
  );
}

/** Shared recurrence definition; no persisted identity or work kind required. */
export type RecurringLocalSchedule<S extends LocalInterval> = Pick<
  WorkPattern,
  'timeZone' | 'anchorDate' | 'untilDate' | 'recurrence' | 'excludedDates' | 'disambiguation'
> & {
  readonly segments: readonly S[];
  readonly overrides: Readonly<Record<LocalDate, readonly S[] | null>>;
};

export function validateRecurringSchedule<S extends LocalInterval>(
  pattern: RecurringLocalSchedule<S>,
  validateSegment: (segment: S) => unknown,
): void {
  assertLocalDate(pattern.anchorDate);
  if (pattern.untilDate !== undefined) {
    assertLocalDate(pattern.untilDate);
    if (pattern.untilDate <= pattern.anchorDate)
      throw new WorkforceError(
        'INVALID_POLICY',
        'untilDate must be after anchorDate and is exclusive.',
      );
  }
  if (!Number.isSafeInteger(pattern.recurrence.interval) || pattern.recurrence.interval < 1) {
    throw new WorkforceError(
      'INVALID_POLICY',
      'Recurrence interval must be a positive whole number.',
    );
  }
  for (const day of pattern.recurrence.weekdays ?? []) {
    if (!Number.isInteger(day) || day < 0 || day > 6)
      throw new WorkforceError(
        'INVALID_POLICY',
        'Recurrence weekdays use Sunday zero through Saturday six.',
      );
  }
  if (!pattern.segments.length)
    throw new WorkforceError('INVALID_RECORD', 'A pattern needs at least one segment.');
  for (const segment of pattern.segments) validateSegment(segment);
  for (const date of pattern.excludedDates) assertLocalDate(date);
  for (const [date, segments] of Object.entries(pattern.overrides)) {
    assertLocalDate(date);
    if (!patternMatchesDate(pattern, date))
      throw new WorkforceError(
        'INVALID_POLICY',
        'An override must replace a date selected by the recurrence. Use an independent assignment for an extra date.',
      );
    for (const segment of segments ?? []) validateSegment(segment);
  }
}

export function validatePattern(pattern: WorkPattern): void {
  validateRecurringSchedule(pattern, validateLocalSegment);
}

export function resolveSegmentInterval(
  pattern: Pick<WorkPattern, 'timeZone' | 'disambiguation'>,
  rosterDate: LocalDate,
  segment: LocalInterval,
  window?: Interval,
): Interval | undefined {
  const start = {
    date: addLocalDays(rosterDate, segment.startDayOffset),
    minute: segment.startMinute,
    timeZone: pattern.timeZone,
  };
  const end = {
    date: addLocalDays(rosterDate, segment.endDayOffset),
    minute: segment.endMinute,
    timeZone: pattern.timeZone,
  };
  let interval: Interval;
  try {
    interval = {
      startMs: resolveLocalDateTime({ ...start, disambiguation: pattern.disambiguation }),
      endMs: resolveLocalDateTime({ ...end, disambiguation: pattern.disambiguation }),
    };
  } catch (error) {
    if (!window || !(error instanceof WorkforceError) || error.code !== 'AMBIGUOUS_TIME')
      throw error;
    // A broad roster-date lookup can touch an ambiguous occurrence outside the query.
    // Reject it only if one of its possible physical intervals can reach the query.
    const possible = {
      startMs: resolveLocalDateTime({ ...start, disambiguation: 'earlier' }),
      endMs: resolveLocalDateTime({ ...end, disambiguation: 'later' }),
    };
    if (!overlaps(possible, window)) return undefined;
    throw error;
  }
  // Gap choices can invert or collapse a neighboring occurrence. Its endpoint
  // span must reach this query before that occurrence can invalidate expansion.
  if (
    window &&
    (Math.max(interval.startMs, interval.endMs) <= window.startMs ||
      Math.min(interval.startMs, interval.endMs) >= window.endMs)
  )
    return undefined;
  assertInterval(interval);
  return interval;
}

/** Resolve authored segment and its breaks without changing physical duration. */
export function resolveWorkSegment(
  settings: Pick<WorkPattern, 'timeZone' | 'disambiguation'>,
  date: LocalDate,
  segment: LocalSegment,
  window?: Interval,
):
  | (Interval & { readonly kind: LocalSegment['kind']; readonly breaks: readonly BreakInterval[] })
  | undefined {
  const interval = resolveSegmentInterval(settings, date, segment, window);
  if (!interval) return undefined;
  const breaks: { startMs: number; endMs: number; paid: boolean }[] = [];
  for (const item of segment.breaks ?? []) {
    const result = {
      startMs: resolveLocalDateTime({
        date: addLocalDays(date, item.startDayOffset),
        minute: item.startMinute,
        timeZone: settings.timeZone,
        disambiguation: settings.disambiguation,
      }),
      endMs: resolveLocalDateTime({
        date: addLocalDays(date, item.endDayOffset),
        minute: item.endMinute,
        timeZone: settings.timeZone,
        disambiguation: settings.disambiguation,
      }),
      paid: item.paid,
    };
    assertInterval(result);
    if (result.startMs < interval.startMs || result.endMs > interval.endMs)
      throw new WorkforceError(
        'INVALID_RECORD',
        'A resolved break must remain inside its assignment.',
      );
    breaks.push(result);
  }
  breaks.sort((a, b) => a.startMs - b.startMs);
  for (let b = 1; b < breaks.length; b++) {
    if (breaks[b]!.startMs < breaks[b - 1]!.endMs)
      throw new WorkforceError('INVALID_RECORD', 'Resolved breaks must not overlap.');
  }
  return { ...interval, kind: segment.kind, breaks };
}

/** Visit candidate recurring local segments using the existing exact bounded
 * date expansion. The caller resolves and clips its own interval kind. */
export function visitRecurringSegments<S extends LocalInterval>(
  pattern: RecurringLocalSchedule<S>,
  window: Interval,
  visit: (date: LocalDate, index: number, segment: S) => void,
): void {
  let minStartOffset = Infinity;
  let maxEndOffset = -Infinity;
  const segmentGroups = [pattern.segments, ...Object.values(pattern.overrides)];
  for (const segments of segmentGroups) {
    for (const segment of segments ?? []) {
      minStartOffset = Math.min(minStartOffset, segment.startDayOffset);
      maxEndOffset = Math.max(maxEndOffset, segment.endDayOffset);
    }
  }
  if (minStartOffset === Infinity) return;
  // The extra day covers explicit earlier/later resolution of a skipped local date.
  let first = paddedLocalDate(localDateAt(window.startMs, pattern.timeZone), -maxEndOffset - 1);
  let last = paddedLocalDate(localDateAt(window.endMs - 1, pattern.timeZone), -minStartOffset + 1);
  if (first < pattern.anchorDate) first = pattern.anchorDate;
  if (pattern.untilDate !== undefined && last >= pattern.untilDate)
    last = addLocalDays(pattern.untilDate, -1);
  const excluded = new Set(pattern.excludedDates);
  const finalDay = Date.parse(last + 'T00:00:00Z');
  for (let day = Date.parse(first + 'T00:00:00Z'); day <= finalDay; day += 86_400_000) {
    const date = new Date(day).toISOString().slice(0, 10);
    if (!patternMatchesDate(pattern, date) || excluded.has(date)) continue;
    const replacement = pattern.overrides[date];
    const segments = replacement === undefined ? pattern.segments : replacement;
    if (segments === null) continue;
    for (let index = 0; index < segments.length; index++) {
      const segment = segments[index]!;
      visit(date, index, segment);
    }
  }
}

/**
 * Materialize full overlapping assignments, without writing or changing old occurrences.
 * Identity is stable by pattern, roster date and segment position, independent of revision.
 */
export function expandWorkPattern(
  pattern: WorkPattern,
  window: Interval,
  state: 'draft' | 'published' = 'draft',
): CreateInput<WorkAssignment>[] {
  assertInterval(window);
  validatePattern(pattern);
  const assignments: CreateInput<WorkAssignment>[] = [];
  visitRecurringSegments(pattern, window, (date, index, segment) => {
    const resolved = resolveWorkSegment(pattern, date, segment, window);
    if (!resolved) return;
    const occurrenceKey = `pattern:${encodeURIComponent(pattern.id)}:${date}:${index}`;
    assignments.push({
      id: occurrenceKey,
      occurrenceKey,
      patternId: pattern.id,
      personId: pattern.personId,
      engagementId: pattern.engagementId,
      ...(pattern.activityId === undefined ? {} : { activityId: pattern.activityId }),
      ...(pattern.locationId === undefined ? {} : { locationId: pattern.locationId }),
      rosterDate: date,
      timeZone: pattern.timeZone,
      ...resolved,
      dutyId: JSON.stringify(['pattern', pattern.id, date]),
      classificationCodes: pattern.classificationCodes,
      state,
    });
  });
  return assignments.sort(
    (a, b) =>
      a.startMs - b.startMs || a.endMs - b.endMs || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
}

/** Week classifications are explicit; no Saturday/Sunday policy is inferred. */
export function resolveCalendarDay(calendar: WorkCalendar, date: LocalDate): DayKind {
  assertLocalDate(date);
  const kind = calendar.overrides[date]?.kind ?? calendar.week[weekday(date)];
  if (kind === undefined)
    throw new WorkforceError('INVALID_POLICY', 'A work calendar must classify all seven weekdays.');
  return kind;
}
