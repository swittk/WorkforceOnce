import type { Interval, LocalDate, LocalInterval, WorkPattern } from './model.js';
import { canonicalKey } from './canonical.js';
import { assertInterval, unionIntervals } from './intervals.js';
import {
  validateLocalInterval,
  validateRecurringSchedule,
  visitRecurringSegments,
  resolveSegmentInterval,
  type RecurringLocalSchedule,
} from './planning.js';

/** Caller-supplied recurring availability; not a saved work pattern or assignment.
 * Local segments use explicit day offsets, including overnight windows. */
export interface RecurringAvailability {
  readonly timeZone: string;
  readonly anchorDate: LocalDate;
  readonly untilDate?: LocalDate;
  readonly recurrence: Omit<WorkPattern['recurrence'], 'interval'> & { readonly interval?: number };
  readonly segments: readonly LocalInterval[];
  readonly excludedDates?: readonly LocalDate[];
  readonly overrides?: Readonly<Record<LocalDate, readonly LocalInterval[] | null>>;
  readonly disambiguation?: WorkPattern['disambiguation'];
}
export type AvailabilityWindow = Interval | RecurringAvailability;

/** Expand recurring local availability into clipped, disjoint physical intervals.
 * Uses the same recurrence, overnight and DST rules as work patterns. */
export function expandAvailability(pattern: RecurringAvailability, window: Interval): Interval[] {
  assertInterval(window);
  const schedule: RecurringLocalSchedule<LocalInterval> = {
    ...pattern,
    recurrence: { ...pattern.recurrence, interval: pattern.recurrence.interval ?? 1 },
    excludedDates: pattern.excludedDates ?? [],
    overrides: pattern.overrides ?? {},
    disambiguation: pattern.disambiguation ?? 'reject',
  };
  validateRecurringSchedule(schedule, validateLocalInterval);
  const result: Interval[] = [];
  visitRecurringSegments(schedule, window, (date, _index, segment) => {
    const resolved = resolveSegmentInterval(schedule, date, segment, window);
    if (!resolved) return;
    const startMs = Math.max(window.startMs, resolved.startMs),
      endMs = Math.min(window.endMs, resolved.endMs);
    if (startMs < endMs) result.push({ startMs, endMs });
  });
  return unionIntervals(result);
}

/** Merge explicit and recurring windows into one clipped physical union. */
export function availabilityIntervals(
  windows: readonly AvailabilityWindow[],
  period: Interval,
  recurringCache: Map<string, readonly Interval[]>,
): Interval[] {
  const intervals: Interval[] = [];
  for (const window of windows) {
    if ('recurrence' in window) {
      // Exact per-check expansion cache for common repeated schedules.
      // The report window is fixed for the lifetime of this map.
      const key = canonicalKey(window);
      let expanded = recurringCache.get(key);
      if (!expanded) {
        expanded = expandAvailability(window, period);
        recurringCache.set(key, expanded);
      }
      for (const interval of expanded) intervals.push(interval);
    } else {
      assertInterval(window);
      const startMs = Math.max(window.startMs, period.startMs),
        endMs = Math.min(window.endMs, period.endMs);
      if (startMs < endMs) intervals.push({ startMs, endMs });
    }
  }
  return unionIntervals(intervals);
}
