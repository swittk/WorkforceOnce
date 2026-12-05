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
/** Each contribution kind has its own chronological stream. */
export interface TimeStreams {
  readonly work: TimeSpan[];
  readonly standby: TimeSpan[];
  readonly break: TimeSpan[];
  readonly expected: TimeSpan[];
  readonly exception: TimeSpan[];
}
export function createTimeStreams(): TimeStreams {
  return { work: [], standby: [], break: [], expected: [], exception: [] };
}

const EMPTY_SPANS: readonly TimeSpan[] = [];

/** Singleton active evidence needs no collection allocation. */
export class ActiveSpans implements Iterable<TimeSpan> {
  first: TimeSpan | undefined;
  private multiple: Set<TimeSpan> | undefined;
  size = 0;

  add(span: TimeSpan): void {
    if (!this.first) {
      this.first = span;
      this.size = 1;
      return;
    }
    if (this.multiple) {
      this.multiple.add(span);
      this.size = this.multiple.size;
    } else if (this.first !== span) {
      this.multiple = new Set([this.first, span]);
      this.size = 2;
    }
  }
  delete(span: TimeSpan): void {
    const many = this.multiple;
    if (many) {
      many.delete(span);
      this.size = many.size;
      if (this.first === span) this.first = many.values().next().value;
      if (this.size <= 1) this.multiple = undefined;
    } else if (this.first === span) {
      this.first = undefined;
      this.size = 0;
    }
  }
  protected clear(): void {
    this.first = undefined;
    this.multiple = undefined;
    this.size = 0;
  }
  /** Stable output copies the native Set directly, without a generator per source. */
  snapshot(): readonly TimeSpan[] {
    return this.multiple ? [...this.multiple] : this.first ? [this.first] : EMPTY_SPANS;
  }
  [Symbol.iterator](): IterableIterator<TimeSpan> {
    return this.multiple ? this.multiple.values() : this.snapshot()[Symbol.iterator]();
  }
}

/** Ordered, disjoint contributions only require one cursor. Overlapping
 * contributions retain the same active-set semantics and a separate end cursor.
 */
class SpanLane extends ActiveSpans {
  readonly starts: readonly TimeSpan[];
  private readonly ends: readonly TimeSpan[];
  private readonly disjoint: boolean;
  private startIndex = 0;
  private endIndex = 0;
  nextMs: number;

  constructor(spans: readonly TimeSpan[]) {
    super();
    let ordered = true,
      endOrdered = true,
      disjoint = true;
    for (let i = 1; i < spans.length; i++) {
      const previous = spans[i - 1]!,
        current = spans[i]!;
      if (previous.startMs > current.startMs) ordered = false;
      if (previous.endMs > current.endMs) endOrdered = false;
      if (previous.endMs > current.startMs) disjoint = false;
    }
    this.starts = ordered ? spans : [...spans].sort((a, b) => a.startMs - b.startMs);
    if (!ordered) {
      endOrdered = true;
      disjoint = true;
      for (let i = 1; i < this.starts.length; i++) {
        const previous = this.starts[i - 1]!,
          current = this.starts[i]!;
        if (previous.endMs > current.endMs) endOrdered = false;
        if (previous.endMs > current.startMs) disjoint = false;
      }
    }
    this.disjoint = disjoint;
    this.ends = endOrdered ? this.starts : [...this.starts].sort((a, b) => a.endMs - b.endMs);
    this.nextMs = this.starts[0]?.startMs ?? Infinity;
  }
  reset(): void {
    this.clear();
    this.startIndex = 0;
    this.endIndex = 0;
    this.nextMs = this.starts[0]?.startMs ?? Infinity;
  }
  advance(atMs: number): void {
    const starts = this.starts;
    let i = this.startIndex;
    if (this.disjoint) {
      if (this.first) {
        this.first = undefined;
        this.size = 0;
        i++;
      }
      const next = starts[i];
      if (next?.startMs === atMs) {
        this.first = next;
        this.size = 1;
        this.nextMs = next.endMs;
      } else this.nextMs = next?.startMs ?? Infinity;
      this.startIndex = i;
      return;
    }
    const ends = this.ends;
    let j = this.endIndex;
    while (j < ends.length && ends[j]!.endMs === atMs) this.delete(ends[j++]!);
    while (i < starts.length && starts[i]!.startMs === atMs) this.add(starts[i++]!);
    this.startIndex = i;
    this.endIndex = j;
    this.nextMs = Math.min(starts[i]?.startMs ?? Infinity, ends[j]?.endMs ?? Infinity);
  }
}

/** Internal synchronous view. Do not retain or mutate it. */
export interface ActiveTimeSlice extends Interval {
  readonly work: ActiveSpans;
  readonly standby: ActiveSpans;
  readonly breaks: ActiveSpans;
  readonly expected: ActiveSpans;
  readonly exceptions: ActiveSpans;
}

/** One reusable synchronous cursor merges the ordered streams and calendar
 * boundaries. No generator result or slice allocation in the accounting loop.
 */
export class TimeSweep implements ActiveTimeSlice {
  readonly work: SpanLane;
  readonly standby: SpanLane;
  readonly breaks: SpanLane;
  readonly expected: SpanLane;
  readonly exceptions: SpanLane;
  startMs = 0;
  endMs = 0;
  private cutIndex = 0;
  private cut: number;
  private nextMs: number;

  constructor(
    streams: TimeStreams,
    private readonly cuts: readonly number[],
  ) {
    this.work = new SpanLane(streams.work);
    this.standby = new SpanLane(streams.standby);
    this.breaks = new SpanLane(streams.break);
    this.expected = new SpanLane(streams.expected);
    this.exceptions = new SpanLane(streams.exception);
    this.cut = cuts[0] ?? Infinity;
    this.nextMs = Math.min(
      this.work.nextMs,
      this.standby.nextMs,
      this.breaks.nextMs,
      this.expected.nextMs,
      this.exceptions.nextMs,
      this.cut,
    );
  }
  /** Reuse the prepared chronological lanes for dependent valuation passes. */
  reset(): void {
    this.work.reset();
    this.standby.reset();
    this.breaks.reset();
    this.expected.reset();
    this.exceptions.reset();
    this.cutIndex = 0;
    this.cut = this.cuts[0] ?? Infinity;
    this.nextMs = Math.min(
      this.work.nextMs,
      this.standby.nextMs,
      this.breaks.nextMs,
      this.expected.nextMs,
      this.exceptions.nextMs,
      this.cut,
    );
  }
  advance(): boolean {
    const { work, standby, breaks, expected, exceptions, cuts } = this;
    let startMs = this.nextMs,
      cut = this.cut,
      k = this.cutIndex;
    while (startMs !== Infinity) {
      if (work.nextMs === startMs) work.advance(startMs);
      if (standby.nextMs === startMs) standby.advance(startMs);
      if (breaks.nextMs === startMs) breaks.advance(startMs);
      if (expected.nextMs === startMs) expected.advance(startMs);
      if (exceptions.nextMs === startMs) exceptions.advance(startMs);
      if (cut === startMs)
        do {
          cut = cuts[++k] ?? Infinity;
        } while (cut === startMs);
      const nextSpan = Math.min(
        work.nextMs,
        standby.nextMs,
        breaks.nextMs,
        expected.nextMs,
        exceptions.nextMs,
      );
      if (work.size || standby.size || breaks.size || expected.size || exceptions.size) {
        const endMs = Math.min(nextSpan, cut);
        if (endMs === Infinity) break;
        this.startMs = startMs;
        this.endMs = endMs;
        this.nextMs = endMs;
        this.cut = cut;
        this.cutIndex = k;
        return true;
      }
      // A cut in an empty gap cannot produce a slice. Advance the cut
      // cursor directly to the next contribution's start.
      if (nextSpan === Infinity) break;
      while (cut < nextSpan) cut = cuts[++k] ?? Infinity;
      startMs = nextSpan;
    }
    this.nextMs = Infinity;
    return false;
  }
}

/** Partition arbitrary contributions once, using the same ordered sweep. */
export function* sweepActiveTime(
  spans: readonly TimeSpan[],
  sortedCuts: readonly number[],
): IterableIterator<ActiveTimeSlice> {
  const streams = createTimeStreams();
  for (const span of spans) streams[span.kind].push(span);
  const sweep = new TimeSweep(streams, sortedCuts);
  while (sweep.advance()) yield sweep;
}

/** Stable snapshots for callers retaining earlier provenance. */
export function* sweepTime(
  spans: readonly TimeSpan[],
  cuts: readonly number[],
): IterableIterator<TimeSlice> {
  const sortedCuts = [...cuts].sort((a, b) => a - b);
  for (const slice of sweepActiveTime(spans, sortedCuts)) {
    yield {
      startMs: slice.startMs,
      endMs: slice.endMs,
      work: slice.work.snapshot(),
      standby: slice.standby.snapshot(),
      breaks: slice.breaks.snapshot(),
      expected: slice.expected.snapshot(),
      exceptions: slice.exceptions.snapshot(),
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
