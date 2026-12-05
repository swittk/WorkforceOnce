import type { Interval, LocalDate, OvertimePeriod } from './model.js';
import { WorkforceError } from './errors.js';
import { assertInterval } from './intervals.js';

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const formatters = new Map<string, Intl.DateTimeFormat>();

export type TimeDisambiguation = 'reject' | 'earlier' | 'later';
export interface LocalDateTime {
  readonly date: LocalDate;
  readonly minute: number;
  readonly second: number;
  readonly millisecond: number;
}

function formatter(timeZone: string): Intl.DateTimeFormat {
  const cached = formatters.get(timeZone);
  if (cached) return cached;
  let created: Intl.DateTimeFormat;
  try {
    created = new Intl.DateTimeFormat('en-GB-u-ca-gregory-hc-h23', {
      timeZone,
      year: 'numeric',
      era: 'short',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    });
  } catch {
    throw new WorkforceError('INVALID_DATE', `Unsupported time zone: ${timeZone}.`);
  }
  if (formatters.size === 64) formatters.delete(formatters.keys().next().value!);
  formatters.set(timeZone, created);
  return created;
}

export function assertLocalDate(date: LocalDate): void {
  const instant = Date.parse(`${date}T00:00:00.000Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
    date.startsWith('0000') ||
    !Number.isFinite(instant) ||
    new Date(instant).toISOString().slice(0, 10) !== date
  ) {
    throw new WorkforceError(
      'INVALID_DATE',
      'Dates must be real Gregorian dates in YYYY-MM-DD format.',
    );
  }
}

function dateEpoch(date: LocalDate): number {
  assertLocalDate(date);
  return Date.parse(`${date}T00:00:00.000Z`);
}

export function addLocalDays(date: LocalDate, days: number): LocalDate {
  if (!Number.isSafeInteger(days))
    throw new WorkforceError('INVALID_DATE', 'Calendar-day offsets must be whole numbers.');
  const result = new Date(dateEpoch(date) + days * DAY_MS);
  const value = Number.isFinite(result.getTime()) ? result.toISOString().slice(0, 10) : '';
  assertLocalDate(value);
  return value;
}

/** Clamp lookup padding to authored Gregorian date bounds, not actual occurrence dates. */
export function paddedLocalDate(date: LocalDate, days: number): LocalDate {
  const minimum = Date.parse('0001-01-01T00:00:00Z');
  const maximum = Date.parse('9999-12-31T00:00:00Z');
  const instant = Math.max(minimum, Math.min(maximum, dateEpoch(date) + days * DAY_MS));
  return new Date(instant).toISOString().slice(0, 10);
}

export function daysBetween(startDate: LocalDate, endDate: LocalDate): number {
  return (dateEpoch(endDate) - dateEpoch(startDate)) / DAY_MS;
}

export function weekday(date: LocalDate): number {
  return new Date(dateEpoch(date)).getUTCDay();
}

export function startOfWeekDate(date: LocalDate, weekStartsOn: number): LocalDate {
  if (!Number.isInteger(weekStartsOn) || weekStartsOn < 0 || weekStartsOn > 6)
    throw new WorkforceError(
      'INVALID_POLICY',
      'weekStartsOn must be an integer from zero through six.',
    );
  return addLocalDays(date, -((weekday(date) - weekStartsOn + 7) % 7));
}

export function localDateTimeAt(epochMs: number, timeZone: string): LocalDateTime {
  let year = 0,
    beforeCommonEra = false,
    month = '',
    day = '';
  let hour = 0,
    minute = 0,
    second = 0;
  for (const part of formatter(timeZone).formatToParts(epochMs)) {
    switch (part.type) {
      case 'year':
        year = Number(part.value);
        break;
      case 'era':
        beforeCommonEra = part.value === 'BC';
        break;
      case 'month':
        month = part.value;
        break;
      case 'day':
        day = part.value;
        break;
      case 'hour':
        hour = Number(part.value);
        break;
      case 'minute':
        minute = Number(part.value);
        break;
      case 'second':
        second = Number(part.value);
        break;
    }
  }
  // Intl probes may cross the authored four-digit date boundary. Convert
  // their Gregorian year-of-era to a standard astronomical ISO year.
  const isoYear = beforeCommonEra ? 1 - year : year;
  const yearText =
    isoYear >= 0 && isoYear <= 9999
      ? String(isoYear).padStart(4, '0')
      : (isoYear < 0 ? '-' : '+') + String(Math.abs(isoYear)).padStart(6, '0');
  return {
    date: `${yearText}-${month}-${day}`,
    minute: hour * 60 + minute,
    second,
    millisecond: ((epochMs % 1000) + 1000) % 1000,
  };
}

export function localDateAt(epochMs: number, timeZone: string): LocalDate {
  return localDateTimeAt(epochMs, timeZone).date;
}

function localEpoch(epochMs: number, timeZone: string): number {
  const parts = localDateTimeAt(epochMs, timeZone);
  return (
    Date.parse(`${parts.date}T00:00:00.000Z`) +
    parts.minute * MINUTE_MS +
    parts.second * 1000 +
    parts.millisecond
  );
}

/**
 * Convert an authored local date and minute (0–1439) to epoch milliseconds
 * using the supplied IANA zone. Never infer the host time zone.
 * Ambiguous/nonexistent local clocks reject by default; choose earlier/later
 * deliberately if the workflow permits either side of a clock change.
 */
export function resolveLocalDateTime(input: {
  readonly date: LocalDate;
  readonly minute: number;
  readonly timeZone: string;
  readonly disambiguation?: TimeDisambiguation;
}): number {
  const { date, minute, timeZone } = input;
  if (!Number.isInteger(minute) || minute < 0 || minute >= 1440)
    throw new WorkforceError(
      'INVALID_DATE',
      'Local minute must be an integer from zero through 1439.',
    );
  return resolveWallTime(
    dateEpoch(date) + minute * MINUTE_MS,
    timeZone,
    input.disambiguation ?? 'reject',
  );
}

/** Internal wall-clock resolution also handles adjacent dates used by boundary lookups. */
function resolveWallTime(
  wall: number,
  timeZone: string,
  choice: TimeDisambiguation,
  readLocalEpoch = localEpoch,
): number {
  if (timeZone === 'UTC') return wall;
  const offsets = new Set<number>();
  // Examine both sides of the local date; this also handles whole-day offset changes.
  for (const delta of [-2 * DAY_MS, -DAY_MS, 0, DAY_MS, 2 * DAY_MS]) {
    const probe = wall + delta;
    offsets.add(readLocalEpoch(probe, timeZone) - probe);
  }
  // A candidate can expose another offset near a transition. Close over those offsets.
  for (const offset of offsets) {
    const candidate = wall - offset;
    offsets.add(readLocalEpoch(candidate, timeZone) - candidate);
  }
  const exact: number[] = [];
  let earlier: { instant: number; distance: number } | undefined;
  let later: { instant: number; distance: number } | undefined;
  for (const offset of offsets) {
    const instant = wall - offset;
    const distance = readLocalEpoch(instant, timeZone) - wall;
    if (distance === 0) exact.push(instant);
    else if (distance < 0 && (!earlier || distance > earlier.distance))
      earlier = { instant, distance };
    else if (distance > 0 && (!later || distance < later.distance)) later = { instant, distance };
  }
  exact.sort((a, b) => a - b);
  if (exact.length === 1) return exact[0]!;
  if (choice === 'reject')
    throw new WorkforceError(
      'AMBIGUOUS_TIME',
      `Local time ${new Date(wall).toISOString()} is ${exact.length ? 'repeated' : 'nonexistent'} in ${timeZone}.`,
    );
  if (exact.length) return choice === 'earlier' ? exact[0]! : exact[exact.length - 1]!;
  const selected = choice === 'earlier' ? earlier : later;
  if (!selected)
    throw new WorkforceError('AMBIGUOUS_TIME', 'The local time could not be resolved.');
  return selected.instant;
}

/** Earliest physical instant at or beyond a local date's midnight. */
export function startOfLocalDate(date: LocalDate, timeZone: string): number {
  return startOfWallDate(dateEpoch(date), timeZone);
}

function startOfWallDate(wall: number, timeZone: string, readLocalEpoch = localEpoch): number {
  if (timeZone === 'UTC') return wall;
  const earlier = resolveWallTime(wall, timeZone, 'earlier', readLocalEpoch);
  if (readLocalEpoch(earlier, timeZone) === wall) return earlier;
  const later = resolveWallTime(wall, timeZone, 'later', readLocalEpoch);
  // Midnight may be inside a gap, including when a gap straddles midnight
  // or skips an entire date. Find the actual first instant at or after it.
  let low = earlier;
  let high = later;
  while (high - low > 1) {
    const middle = low + Math.floor((high - low) / 2);
    if (readLocalEpoch(middle, timeZone) < wall) low = middle;
    else high = middle;
  }
  return high;
}

/**
 * Return the physical bounds of a local date. Days can be shorter/longer than 24 hours; a skipped
 * date has an empty interval.
 */
export function localDayInterval(date: LocalDate, timeZone: string): Interval {
  const wall = dateEpoch(date);
  return {
    startMs: startOfWallDate(wall, timeZone),
    endMs: startOfWallDate(wall + DAY_MS, timeZone),
  };
}

/** Exact per-zone, per-calculation midnight resolver. Adjacent days share
 * the same boundary and offset probes. No fixed-offset or DST assumption.
 */
export function createDayBoundaryResolver(timeZone: string) {
  const starts = new Map<number, number>();
  const epochs = new Map<number, number>();
  const readLocalEpoch = (instant: number): number => {
    let value = epochs.get(instant);
    if (value === undefined) {
      value = localEpoch(instant, timeZone);
      epochs.set(instant, value);
    }
    return value;
  };
  const start = (wall: number): number => {
    let value = starts.get(wall);
    if (value === undefined) {
      value = startOfWallDate(wall, timeZone, readLocalEpoch);
      starts.set(wall, value);
    }
    return value;
  };
  return {
    start(date: LocalDate): number {
      return start(dateEpoch(date));
    },
    day(date: LocalDate): Interval {
      const wall = dateEpoch(date);
      return { startMs: start(wall), endMs: start(wall + DAY_MS) };
    },
  };
}

/** Validate a configured longer-period boundary before using it. */
export function validateOvertimePeriod(period: OvertimePeriod | undefined): void {
  if (period === undefined || period.kind === 'week' || period.kind === 'month') return;
  if (
    period.kind !== 'fixed-weeks' ||
    !Number.isInteger(period.weeks) ||
    period.weeks < 1 ||
    period.weeks > 52
  )
    throw new WorkforceError(
      'INVALID_POLICY',
      'Fixed overtime period must contain 1–52 whole weeks.',
    );
  assertLocalDate(period.anchorDate);
}

/** Calendar bucket start and inclusive last local date. Anchor blocks extend
 * in both directions; never use elapsed milliseconds for calendar weeks. */
export function countingPeriodDates(
  date: LocalDate,
  weekStartsOn: number,
  period: OvertimePeriod | undefined,
): { start: LocalDate; last: LocalDate } {
  if (!period || period.kind === 'week') {
    const start = startOfWeekDate(date, weekStartsOn);
    return { start, last: addLocalDays(start, 6) };
  }
  if (period.kind === 'month') {
    assertLocalDate(date);
    const start = date.slice(0, 7) + '-01';
    const value = new Date(start + 'T00:00:00.000Z');
    value.setUTCMonth(value.getUTCMonth() + 1, 0);
    return { start, last: value.toISOString().slice(0, 10) };
  }
  const length = period.weeks * 7;
  const offset = daysBetween(period.anchorDate, date);
  const start = addLocalDays(period.anchorDate, Math.floor(offset / length) * length);
  return { start, last: addLocalDays(start, length - 1) };
}
/** Stable boundary identity, independent of policy record ID. */
export function countingPeriodKey(
  period: OvertimePeriod | undefined,
  weekStartsOn: number,
): string {
  if (!period || period.kind === 'week') return 'week:' + weekStartsOn;
  if (period.kind === 'month') return 'month';
  return 'fixed-weeks:' + period.weeks + ':' + period.anchorDate;
}

interface ContextExpansion {
  readonly period: Interval;
  readonly timeZone: string;
  readonly weekStartsOn?: number;
  /** Omit to expand only to full local days. */
  readonly countingPeriod?: OvertimePeriod;
}
/** Complete local-day or configured counting-period bounds, before report clipping. */
export function expandCalculationContext(input: ContextExpansion): Interval {
  validateOvertimePeriod(input.countingPeriod);
  return expandWithCalendar(input, localDateAt, localDayInterval, (date, weekStartsOn, period) =>
    countingPeriodDates(date, weekStartsOn, period),
  );
}

/** Internal shared expansion rule with exact cached or uncached boundaries. */
export function expandWithCalendar(
  input: ContextExpansion,
  dateAt: (instant: number, zone: string) => LocalDate,
  day: (date: LocalDate, zone: string) => Interval,
  bucket: (
    date: LocalDate,
    weekStartsOn: number,
    period: OvertimePeriod,
  ) => { start: LocalDate; last: LocalDate },
): Interval {
  assertInterval(input.period);
  let first = dateAt(input.period.startMs, input.timeZone);
  let last = dateAt(input.period.endMs - 1, input.timeZone);
  if (input.countingPeriod) {
    first = bucket(first, input.weekStartsOn ?? 1, input.countingPeriod).start;
    last = bucket(last, input.weekStartsOn ?? 1, input.countingPeriod).last;
  }
  return { startMs: day(first, input.timeZone).startMs, endMs: day(last, input.timeZone).endMs };
}

/** Physical offset-change boundaries, needed when a clock crosses a labeling window. */
export function timeZoneTransitionBoundaries(window: Interval, timeZone: string): number[] {
  if (window.startMs === window.endMs) return [];
  assertInterval(window);
  const offsetAt = (atMs: number): number => localEpoch(atMs, timeZone) - atMs;
  const boundaries: number[] = [];
  let cursor = window.startMs;
  let offset = offsetAt(cursor);
  // Scan physical hours, then refine each detected IANA offset change to a millisecond.
  while (cursor < window.endMs - 1) {
    const probe = Math.min(cursor + 3_600_000, window.endMs - 1);
    const nextOffset = offsetAt(probe);
    if (nextOffset === offset) {
      cursor = probe;
      continue;
    }
    let low = cursor;
    let high = probe;
    while (high - low > 1) {
      const middle = low + Math.floor((high - low) / 2);
      if (offsetAt(middle) === offset) low = middle;
      else high = middle;
    }
    boundaries.push(high);
    cursor = high;
    offset = offsetAt(cursor);
  }
  return boundaries;
}
