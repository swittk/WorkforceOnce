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
type Event = { time: number; span?: TimeSpan; add: boolean };

/** A boundary sweep; running cost depends on input changes, never elapsed minutes. */
export function* sweepTime(
  spans: readonly TimeSpan[],
  cuts: readonly number[],
): IterableIterator<TimeSlice> {
  const events: Event[] = [];
  for (const span of spans) {
    events.push({ time: span.startMs, span, add: true }, { time: span.endMs, span, add: false });
  }
  for (const time of cuts) events.push({ time, add: false });
  events.sort((a, b) => a.time - b.time || Number(a.add) - Number(b.add));
  const work = new Set<TimeSpan>(),
    standby = new Set<TimeSpan>(),
    breaks = new Set<TimeSpan>();
  const expected = new Set<TimeSpan>(),
    exceptions = new Set<TimeSpan>();
  const sets = { work, standby, break: breaks, expected, exception: exceptions };
  const empty: readonly TimeSpan[] = [];
  let i = 0;
  while (i < events.length) {
    const startMs = events[i]!.time;
    while (i < events.length && events[i]!.time === startMs) {
      const event = events[i++]!;
      if (event.span) {
        const set = sets[event.span.kind];
        if (event.add) set.add(event.span);
        else set.delete(event.span);
      }
    }
    if (i === events.length) break;
    const endMs = events[i]!.time;
    if (
      startMs === endMs ||
      !(work.size || standby.size || breaks.size || expected.size || exceptions.size)
    )
      continue;
    yield {
      startMs,
      endMs,
      work: work.size ? [...work] : empty,
      standby: standby.size ? [...standby] : empty,
      breaks: breaks.size ? [...breaks] : empty,
      expected: expected.size ? [...expected] : empty,
      exceptions: exceptions.size ? [...exceptions] : empty,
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
