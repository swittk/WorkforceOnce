import type { Interval } from './model.js';
import { WorkforceError } from './errors.js';

/** Validate a nonempty physical interval at an input boundary. */
export function assertInterval(interval: Interval): void {
  if (
    !Number.isSafeInteger(interval.startMs) ||
    !Number.isSafeInteger(interval.endMs) ||
    interval.startMs >= interval.endMs
  ) {
    throw new WorkforceError(
      'INVALID_INTERVAL',
      'Intervals require safe integer milliseconds and startMs < endMs.',
    );
  }
}

export function overlaps(left: Interval, right: Interval): boolean {
  return (
    left.startMs < left.endMs &&
    right.startMs < right.endMs &&
    left.startMs < right.endMs &&
    right.startMs < left.endMs
  );
}

/** Merge overlap and adjacency without changing the caller's ordering. */
export function unionIntervals(intervals: readonly Interval[]): Interval[] {
  const ordered: Interval[] = [];
  for (const interval of intervals) if (interval.startMs < interval.endMs) ordered.push(interval);
  ordered.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  if (ordered.length === 0) return [];
  const result: Interval[] = [];
  let startMs = ordered[0]!.startMs;
  let endMs = ordered[0]!.endMs;
  for (let index = 1; index < ordered.length; index++) {
    const interval = ordered[index]!;
    if (interval.startMs <= endMs) endMs = Math.max(endMs, interval.endMs);
    else {
      result.push({ startMs, endMs });
      startMs = interval.startMs;
      endMs = interval.endMs;
    }
  }
  result.push({ startMs, endMs });
  return result;
}

/** Intersection of interval sets; results are sorted, disjoint and nonempty. */
export function intersectIntervals(
  left: readonly Interval[],
  right: readonly Interval[],
): Interval[] {
  const a = unionIntervals(left);
  const b = unionIntervals(right);
  const result: Interval[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const first = a[i]!;
    const second = b[j]!;
    const startMs = Math.max(first.startMs, second.startMs);
    const endMs = Math.min(first.endMs, second.endMs);
    if (startMs < endMs) result.push({ startMs, endMs });
    if (first.endMs <= second.endMs) i++;
    if (second.endMs <= first.endMs) j++;
  }
  return result;
}

/** Set difference. Removing overlapping exclusions never subtracts twice. */
export function subtractIntervals(
  left: readonly Interval[],
  right: readonly Interval[],
): Interval[] {
  if (left.length === 1 && right.length <= 1) {
    const { startMs, endMs } = left[0]!;
    if (!(startMs < endMs)) return [];
    const exclusion = right[0];
    if (
      !exclusion ||
      !(exclusion.startMs < exclusion.endMs) ||
      exclusion.endMs <= startMs ||
      exclusion.startMs >= endMs
    )
      return [{ startMs, endMs }];
    const result: Interval[] = [];
    if (startMs < exclusion.startMs) result.push({ startMs, endMs: exclusion.startMs });
    if (exclusion.endMs < endMs) result.push({ startMs: exclusion.endMs, endMs });
    return result;
  }
  const a = unionIntervals(left);
  const b = unionIntervals(right);
  const result: Interval[] = [];
  let j = 0;
  for (const interval of a) {
    let cursor = interval.startMs;
    while (j < b.length && b[j]!.endMs <= cursor) j++;
    let k = j;
    while (k < b.length && b[k]!.startMs < interval.endMs) {
      const exclusion = b[k]!;
      if (exclusion.startMs > cursor)
        result.push({ startMs: cursor, endMs: Math.min(exclusion.startMs, interval.endMs) });
      cursor = Math.max(cursor, exclusion.endMs);
      if (cursor >= interval.endMs) break;
      k++;
    }
    if (cursor < interval.endMs) result.push({ startMs: cursor, endMs: interval.endMs });
    j = k;
  }
  return result;
}

export function clipIntervals(intervals: readonly Interval[], window: Interval): Interval[] {
  const clipped: Interval[] = [];
  for (const interval of intervals) {
    const startMs = Math.max(interval.startMs, window.startMs);
    const endMs = Math.min(interval.endMs, window.endMs);
    if (startMs < endMs) clipped.push({ startMs, endMs });
  }
  return unionIntervals(clipped);
}

/** Sum an already-disjoint interval set. Use unionIntervals first for physical time. */
export function sumDurationMs(intervals: readonly Interval[]): number {
  let total = 0;
  for (const interval of intervals) total += interval.endMs - interval.startMs;
  return total;
}

/** Partition at interior boundaries. An endpoint is never duplicated. */
export function splitInterval(interval: Interval, boundaries: readonly number[]): Interval[] {
  const points = [interval.startMs];
  for (const point of boundaries)
    if (point > interval.startMs && point < interval.endMs) points.push(point);
  points.sort((a, b) => a - b);
  points.push(interval.endMs);
  const result: Interval[] = [];
  let startMs = points[0]!;
  for (let index = 1; index < points.length; index++) {
    const endMs = points[index]!;
    if (endMs > startMs) result.push({ startMs, endMs });
    startMs = endMs;
  }
  return result;
}
