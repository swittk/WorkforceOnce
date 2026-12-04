import type { Interval, LocalDate } from './model.js';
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
    created = new Intl.DateTimeFormat('en-GB-u-ca-iso8601-hc-h23', {
      timeZone,
      year: 'numeric',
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
  let year = '',
    month = '',
    day = '';
  let hour = 0,
    minute = 0,
    second = 0;
  for (const part of formatter(timeZone).formatToParts(epochMs)) {
    switch (part.type) {
      case 'year':
        year = part.value.padStart(4, '0');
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
  return {
    date: `${year}-${month}-${day}`,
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

/** Resolve an authored local minute. Gaps/folds require an explicit earlier/later choice. */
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
  const wall = dateEpoch(date) + minute * MINUTE_MS;
  const offsets = new Set<number>();
  // Examine both sides of the local date; this also handles whole-day offset changes.
  for (const delta of [-2 * DAY_MS, -DAY_MS, 0, DAY_MS, 2 * DAY_MS]) {
    const probe = wall + delta;
    offsets.add(localEpoch(probe, timeZone) - probe);
  }
  // A candidate can expose another offset near a transition. Close over those offsets.
  for (const offset of offsets) {
    const candidate = wall - offset;
    offsets.add(localEpoch(candidate, timeZone) - candidate);
  }
  const exact: number[] = [];
  let earlier: { instant: number; distance: number } | undefined;
  let later: { instant: number; distance: number } | undefined;
  for (const offset of offsets) {
    const instant = wall - offset;
    const distance = localEpoch(instant, timeZone) - wall;
    if (distance === 0) exact.push(instant);
    else if (distance < 0 && (!earlier || distance > earlier.distance))
      earlier = { instant, distance };
    else if (distance > 0 && (!later || distance < later.distance)) later = { instant, distance };
  }
  exact.sort((a, b) => a - b);
  if (exact.length === 1) return exact[0]!;
  const choice = input.disambiguation ?? 'reject';
  if (choice === 'reject')
    throw new WorkforceError(
      'AMBIGUOUS_TIME',
      `Local time ${date} at minute ${minute} is ${exact.length ? 'repeated' : 'nonexistent'} in ${timeZone}.`,
    );
  if (exact.length) return choice === 'earlier' ? exact[0]! : exact[exact.length - 1]!;
  const selected = choice === 'earlier' ? earlier : later;
  if (!selected)
    throw new WorkforceError('AMBIGUOUS_TIME', 'The local time could not be resolved.');
  return selected.instant;
}

function startOfLocalDate(date: LocalDate, timeZone: string): number {
  const earlier = resolveLocalDateTime({ date, minute: 0, timeZone, disambiguation: 'earlier' });
  if (localDateAt(earlier, timeZone) === date) return earlier;
  return resolveLocalDateTime({ date, minute: 0, timeZone, disambiguation: 'later' });
}

/** Physical day boundaries. A skipped calendar date has an empty interval. */
export function localDayInterval(date: LocalDate, timeZone: string): Interval {
  return {
    startMs: startOfLocalDate(date, timeZone),
    endMs: startOfLocalDate(addLocalDays(date, 1), timeZone),
  };
}

/** Expand before calculating; clip the classified results only afterwards. */
export function expandCalculationContext(input: {
  readonly period: Interval;
  readonly timeZone: string;
  readonly weekStartsOn: number;
  readonly weekly: boolean;
}): Interval {
  assertInterval(input.period);
  let first = localDateAt(input.period.startMs, input.timeZone);
  let last = localDateAt(input.period.endMs - 1, input.timeZone);
  if (input.weekly) {
    first = startOfWeekDate(first, input.weekStartsOn);
    last = addLocalDays(startOfWeekDate(last, input.weekStartsOn), 6);
  }
  return {
    startMs: localDayInterval(first, input.timeZone).startMs,
    endMs: localDayInterval(last, input.timeZone).endMs,
  };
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
