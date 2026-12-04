import type { Interval, WorkAssignment, WorkException, WorkRecord } from './model.js';

/** One input contribution, with provenance retained through interval partitioning. */
export interface TimeSpan extends Interval {
  readonly kind: 'work' | 'standby' | 'break' | 'expected' | 'exception';
  readonly source: WorkRecord | WorkAssignment | WorkException;
  readonly paid?: boolean;
}
export interface TimeSlice extends Interval {
  readonly work: readonly TimeSpan[];
  readonly standby: readonly TimeSpan[];
  readonly breaks: readonly TimeSpan[];
  readonly expected: readonly TimeSpan[];
  readonly exceptions: readonly TimeSpan[];
}
/** Internal synchronous view. Active sets are valid until the next advance.
 * Callers must not retain or mutate them. The snapshot iterator below is safe
 * for callers retaining earlier slices.
 */
export interface ActiveTimeSlice extends Interval {
  readonly work: ReadonlySet<TimeSpan>;
  readonly standby: ReadonlySet<TimeSpan>;
  readonly breaks: ReadonlySet<TimeSpan>;
  readonly expected: ReadonlySet<TimeSpan>;
  readonly exceptions: ReadonlySet<TimeSpan>;
}

/** Merge the sorted starts, ends and calendar cuts without allocating boundary
 * objects. End events precede start events at the same instant (half-open).
 * Stable sorting preserves input order for simultaneous starts.
 */
export function* sweepActiveTime(
  spans: readonly TimeSpan[],
  sortedCuts: readonly number[],
): IterableIterator<ActiveTimeSlice> {
  const starts = [...spans],
    ends = [...spans];
  starts.sort((a, b) => a.startMs - b.startMs);
  ends.sort((a, b) => a.endMs - b.endMs);
  const work = new Set<TimeSpan>(),
    standby = new Set<TimeSpan>(),
    breaks = new Set<TimeSpan>(),
    expected = new Set<TimeSpan>(),
    exceptions = new Set<TimeSpan>();
  const sets = { work, standby, break: breaks, expected, exception: exceptions };
  const slice = { startMs: 0, endMs: 0, work, standby, breaks, expected, exceptions };
  let i = 0,
    j = 0,
    k = 0;
  let startMs = Math.min(
    starts[0]?.startMs ?? Infinity,
    ends[0]?.endMs ?? Infinity,
    sortedCuts[0] ?? Infinity,
  );
  while (startMs !== Infinity) {
    while (j < ends.length && ends[j]!.endMs === startMs) {
      const span = ends[j++]!;
      sets[span.kind].delete(span);
    }
    while (i < starts.length && starts[i]!.startMs === startMs) {
      const span = starts[i++]!;
      sets[span.kind].add(span);
    }
    while (k < sortedCuts.length && sortedCuts[k] === startMs) k++;
    const endMs = Math.min(
      starts[i]?.startMs ?? Infinity,
      ends[j]?.endMs ?? Infinity,
      sortedCuts[k] ?? Infinity,
    );
    if (endMs === Infinity) break;
    if (work.size || standby.size || breaks.size || expected.size || exceptions.size) {
      slice.startMs = startMs;
      slice.endMs = endMs;
      yield slice;
    }
    startMs = endMs;
  }
}

/** Stable snapshots for callers that retain previously yielded provenance. */
export function* sweepTime(
  spans: readonly TimeSpan[],
  cuts: readonly number[],
): IterableIterator<TimeSlice> {
  const sortedCuts = [...cuts].sort((a, b) => a - b);
  const empty: readonly TimeSpan[] = [];
  for (const slice of sweepActiveTime(spans, sortedCuts)) {
    yield {
      startMs: slice.startMs,
      endMs: slice.endMs,
      work: slice.work.size ? [...slice.work] : empty,
      standby: slice.standby.size ? [...slice.standby] : empty,
      breaks: slice.breaks.size ? [...slice.breaks] : empty,
      expected: slice.expected.size ? [...slice.expected] : empty,
      exceptions: slice.exceptions.size ? [...slice.exceptions] : empty,
    };
  }
}

export function overlap(a: Interval, b: Interval): Interval | undefined {
  const startMs = Math.max(a.startMs, b.startMs),
    endMs = Math.min(a.endMs, b.endMs);
  return startMs < endMs ? { startMs, endMs } : undefined;
}

/** Intersect a window with a sorted disjoint set without rescanning its history. */
export function intersectSortedIntervals(
  intervals: readonly Interval[],
  window: Interval,
): Interval[] {
  let low = 0,
    high = intervals.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (intervals[middle]!.endMs <= window.startMs) low = middle + 1;
    else high = middle;
  }
  const result: Interval[] = [];
  for (
    let index = low;
    index < intervals.length && intervals[index]!.startMs < window.endMs;
    index++
  ) {
    const piece = overlap(intervals[index]!, window);
    if (piece) result.push(piece);
  }
  return result;
}
