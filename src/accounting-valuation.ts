import type { Interval, WorkException } from './model.js';
import type { PreparedCalendar, CalendarSegment } from './accounting-calendar.js';
import type { TimeSweep, ActiveSpans, TimeSpan, ActiveTimeSlice } from './accounting-sweep.js';
import {
  matchesSelection,
  sourceMatches,
  WORK,
  STANDBY,
  PAID_BREAK,
  UNPAID_BREAK,
  PAID_LEAVE,
  UNPAID_LEAVE,
  PAID_ABSENCE,
  UNPAID_ABSENCE,
  type CompiledRule,
} from './overtime-policy.js';

/** Only schedule-derived thresholds require this extra coverage pass.
 * Planned active intervals are unioned before intersecting calendar buckets,
 * so split or simultaneous assignments never multiply a threshold. */
function plannedLimits(calendar: PreparedCalendar, expected: readonly TimeSpan[]) {
  const days = calendar.plannedDaily ? new Float64Array(calendar.dayCount) : undefined;
  const periods = calendar.plannedPeriod ? new Float64Array(calendar.periodCount) : undefined;
  // expected is already ordered by the physical sweep. Merge coverage
  // directly, without sorting or allocating a second interval collection.
  let cursor = 0;
  const consume = (startMs: number, endMs: number): void => {
    while (cursor < calendar.segments.length && calendar.segments[cursor]!.endMs <= startMs)
      cursor++;
    for (let i = cursor; i < calendar.segments.length; i++) {
      const segment = calendar.segments[i]!;
      if (segment.startMs >= endMs) break;
      const duration = Math.min(segment.endMs, endMs) - Math.max(segment.startMs, startMs);
      if (duration <= 0) continue;
      if (days && segment.overtime?.daily?.planned) days[segment.dayIndex]! += duration;
      if (periods && segment.overtime?.period?.planned) periods[segment.periodIndex]! += duration;
    }
  };
  if (expected.length) {
    let startMs = expected[0]!.startMs,
      endMs = expected[0]!.endMs;
    for (let i = 1; i < expected.length; i++) {
      const span = expected[i]!;
      if (span.startMs <= endMs) endMs = Math.max(endMs, span.endMs);
      else {
        consume(startMs, endMs);
        startMs = span.startMs;
        endMs = span.endMs;
      }
    }
    consume(startMs, endMs);
  }
  return { days, periods };
}

/** Resolve overlapping category evidence once per slice. Physical views
 * remain independent; valuation gives active work precedence, then a
 * reconciled exception, an agreed break, and otherwise standby. */
export class SliceTreatment {
  exception?: WorkException;
  conflictingException = false;
  breakPaid: boolean | null = null;
  category = -1;
  spans?: ActiveSpans;
  resolve(slice: ActiveTimeSlice): void {
    this.exception = undefined;
    this.conflictingException = false;
    this.breakPaid = null;
    this.category = -1;
    this.spans = undefined;
    if (slice.exceptions.size) {
      const exception = slice.exceptions.first!.source as WorkException;
      if (slice.exceptions.size > 1)
        for (const span of slice.exceptions) {
          const value = span.source as WorkException;
          if (
            value.type !== exception.type ||
            value.code !== exception.code ||
            value.paid !== exception.paid
          ) {
            this.conflictingException = true;
            break;
          }
        }
      if (!slice.work.size && !this.conflictingException) this.exception = exception;
    }
    if (slice.work.size) {
      this.category = WORK;
      this.spans = slice.work;
      return;
    }
    if (slice.breaks.size) {
      let paid = Boolean(slice.breaks.first!.paid),
        unpaid = !paid;
      if (slice.breaks.size > 1)
        for (const span of slice.breaks) {
          if (span.paid) paid = true;
          else unpaid = true;
          if (paid && unpaid) break;
        }
      this.breakPaid = paid && unpaid ? null : paid;
    }
    const exception = this.exception;
    if (exception) {
      this.category =
        exception.type === 'leave'
          ? exception.paid
            ? PAID_LEAVE
            : UNPAID_LEAVE
          : exception.paid
            ? PAID_ABSENCE
            : UNPAID_ABSENCE;
      this.spans = slice.exceptions;
    } else if (slice.breaks.size) {
      if (this.breakPaid !== null) {
        this.category = this.breakPaid ? PAID_BREAK : UNPAID_BREAK;
        this.spans = slice.breaks;
      }
    } else if (slice.standby.size) {
      this.category = STANDBY;
      this.spans = slice.standby;
    }
  }
}
function counted(
  rule: CompiledRule,
  category: number,
  bit: number,
  spans: ActiveSpans,
  metadata: CalendarSegment,
): boolean {
  return (
    Boolean(rule.count.allMask & bit) ||
    matchesSelection(rule.count, category, bit, spans, metadata.codes)
  );
}
function eligible(
  rule: CompiledRule,
  category: number,
  bit: number,
  spans: ActiveSpans,
  metadata: CalendarSegment,
): boolean {
  return (
    Boolean(rule.eligible.allMask & bit) ||
    matchesSelection(rule.eligible, category, bit, spans, metadata.codes)
  );
}

/** Per-engagement numerical state. The reusable partition is valid until
 * the next allocation. Daily allocation is removed before period allocation;
 * designated overtime bypasses both automatic counters. */
export class OvertimeCounter {
  private readonly days: Float64Array;
  private readonly periods: Float64Array;
  private readonly plannedDays?: Float64Array;
  private readonly plannedPeriods?: Float64Array;
  private dailyTiers?: Float64Array;
  private periodTiers?: Float64Array;
  regularEnd = 0;
  ordinaryEnd = 0;
  designated = false;
  dailyTierBefore = 0;
  periodTierBefore = 0;

  constructor(calendar: PreparedCalendar, sweep: TimeSweep) {
    this.days = new Float64Array(calendar.dayCount);
    this.periods = new Float64Array(calendar.periodCount);
    if (calendar.plannedDaily || calendar.plannedPeriod) {
      const limits = plannedLimits(calendar, sweep.expected.starts);
      this.plannedDays = limits.days;
      this.plannedPeriods = limits.periods;
    }
  }

  /** Count-only-first policies need full-period evidence before allocating
   * eligible time. Daily seeds precede period seeds, which exclude actual
   * daily allocations. The same sweep and allocation code are reused.
   * Ordinary rules do not execute either preparation pass. */
  prepare(calendar: PreparedCalendar, slice: TimeSweep): void {
    if (!calendar.countOnlyDailyFirst && !calendar.countOnlyPeriodFirst) return;
    const treatment = new SliceTreatment();
    const visit = (daily: boolean): void => {
      slice.reset();
      let cursor = 0;
      while (slice.advance()) {
        while (calendar.segments[cursor]!.endMs <= slice.startMs) cursor++;
        const metadata = calendar.segments[cursor]!,
          rules = metadata.overtime;
        if (!rules) continue;
        treatment.resolve(slice);
        const category = treatment.category,
          spans = treatment.spans;
        if (category < 0 || !spans) continue;
        const bit = 1 << category;
        if (!(rules.mask & bit)) continue;
        if (daily) {
          const rule = rules.daily;
          if (
            rule?.countOnlyFirst &&
            !(category === WORK && rules.designated && sourceMatches(rules.designated, spans)) &&
            counted(rule, category, bit, spans, metadata) &&
            !eligible(rule, category, bit, spans, metadata)
          )
            this.days[metadata.dayIndex]! += slice.endMs - slice.startMs;
        } else this.allocate(slice, metadata, category, spans, true);
      }
    };
    if (calendar.countOnlyDailyFirst) visit(true);
    if (calendar.countOnlyPeriodFirst) {
      const daySeed = new Float64Array(this.days);
      visit(false);
      this.days.set(daySeed);
      this.dailyTiers = undefined;
    }
    slice.reset();
  }

  allocate(
    slice: Interval,
    metadata: CalendarSegment,
    category: number,
    spans: ActiveSpans,
    collectPeriodSeed = false,
  ): void {
    const { startMs, endMs } = slice;
    const duration = endMs - startMs;
    this.regularEnd = this.ordinaryEnd = endMs;
    this.designated = false;
    const rules = metadata.overtime!;
    const bit = 1 << category;
    if (category === WORK && rules.designated && sourceMatches(rules.designated, spans)) {
      this.designated = true;
      this.regularEnd = this.ordinaryEnd = startMs;
      return;
    }
    let ordinary = duration,
      regular = duration;
    const daily = rules.daily;
    if (
      daily &&
      (daily.count.allMask & bit ||
        matchesSelection(daily.count, category, bit, spans, metadata.codes))
    ) {
      const index = metadata.dayIndex;
      const before = this.days[index]!;
      const qualifies =
        Boolean(daily.eligible.allMask & bit) ||
        matchesSelection(daily.eligible, category, bit, spans, metadata.codes);
      if (qualifies || !daily.countOnlyFirst) this.days[index] = before + duration;
      if (qualifies) {
        const limit = daily.planned ? this.plannedDays![index]! : daily.limitMs;
        ordinary = Math.min(duration, Math.max(0, limit - before));
      }
      if (!collectPeriodSeed && daily.tiers && ordinary < duration) {
        const counters = (this.dailyTiers ??= new Float64Array(this.days.length));
        this.dailyTierBefore = counters[index]!;
        counters[index] = this.dailyTierBefore + duration - ordinary;
      }
    }
    regular = ordinary;
    const period = rules.period;
    if (
      ordinary > 0 &&
      period &&
      (period.count.allMask & bit ||
        matchesSelection(period.count, category, bit, spans, metadata.codes))
    ) {
      const index = metadata.periodIndex;
      const before = this.periods[index]!;
      const qualifies =
        Boolean(period.eligible.allMask & bit) ||
        matchesSelection(period.eligible, category, bit, spans, metadata.codes);
      if (collectPeriodSeed) {
        if (period.countOnlyFirst && !qualifies) this.periods[index] = before + ordinary;
        return;
      }
      if (qualifies || !period.countOnlyFirst) this.periods[index] = before + ordinary;
      if (qualifies) {
        const limit = period.planned ? this.plannedPeriods![index]! : period.limitMs;
        regular = Math.min(ordinary, Math.max(0, limit - before));
      }
      if (period.tiers && regular < ordinary) {
        const counters = (this.periodTiers ??= new Float64Array(this.periods.length));
        this.periodTierBefore = counters[index]!;
        counters[index] = this.periodTierBefore + ordinary - regular;
      }
    }
    this.regularEnd = startMs + regular;
    this.ordinaryEnd = startMs + ordinary;
  }
}
