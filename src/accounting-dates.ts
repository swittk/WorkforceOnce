import type { Interval, LocalDate, OvertimePeriod } from './model.js';
import { overlaps } from './intervals.js';
import {
  addLocalDays,
  expandWithCalendar,
  createDayBoundaryResolver,
  localDateAt,
  countingPeriodDates,
  countingPeriodKey,
  weekday,
} from './time.js';

/** One calculation owns these caches. No process-wide retention or stale policy data. */
interface ZoneDates {
  readonly resolver: ReturnType<typeof createDayBoundaryResolver>;
  readonly starts: Map<LocalDate, number>;
  readonly days: Map<LocalDate, Interval>;
  readonly rosterMatches: Map<LocalDate, boolean>;
  readonly instants: Map<number, LocalDate>;
  readonly contexts: Map<string, Interval>;
}
interface DateMetadata {
  next?: LocalDate;
  weekday?: number;
  periods?: Map<string, { start: LocalDate; last: LocalDate }>;
}
/** Memoize only exact calendar computations; the original timezone rules remain authoritative. */
export class AccountingDates {
  private readonly zones = new Map<string, ZoneDates>();
  private readonly dates = new Map<LocalDate, DateMetadata>();
  private lastZone?: string;
  private lastValues?: ZoneDates;
  constructor(private readonly query: Interval) {}

  private zone(zone: string): ZoneDates {
    if (this.lastZone === zone) return this.lastValues!;
    let values = this.zones.get(zone);
    if (!values) {
      values = {
        resolver: createDayBoundaryResolver(zone),
        starts: new Map(),
        days: new Map(),
        rosterMatches: new Map(),
        instants: new Map(),
        contexts: new Map(),
      };
      this.zones.set(zone, values);
    }
    this.lastZone = zone;
    this.lastValues = values;
    return values;
  }
  private metadata(date: LocalDate): DateMetadata {
    let value = this.dates.get(date);
    if (!value) {
      value = {};
      this.dates.set(date, value);
    }
    return value;
  }
  start(date: LocalDate, zone: string): number {
    const { starts, resolver } = this.zone(zone);
    let result = starts.get(date);
    if (result === undefined) {
      result = resolver.start(date);
      starts.set(date, result);
    }
    return result;
  }
  day(date: LocalDate, zone: string): Interval {
    const values = this.zone(zone);
    let result = values.days.get(date);
    if (!result) {
      result = values.resolver.day(date);
      values.days.set(date, result);
      values.starts.set(date, result.startMs);
    }
    return result;
  }
  /** The report period is fixed for this calculation, even when processing
   * individual engagement summaries. Reuse its exact roster-day predicate.
   */
  rosterDayMatches(date: LocalDate, zone: string): boolean {
    const values = this.zone(zone).rosterMatches;
    let result = values.get(date);
    if (result === undefined) {
      result = overlaps(this.day(date, zone), this.query);
      values.set(date, result);
    }
    return result;
  }
  dateAt(instant: number, zone: string): LocalDate {
    const values = this.zone(zone).instants;
    let result = values.get(instant);
    if (result === undefined) {
      result = localDateAt(instant, zone);
      values.set(instant, result);
    }
    return result;
  }
  next(date: LocalDate): LocalDate {
    const value = this.metadata(date);
    return (value.next ??= addLocalDays(date, 1));
  }
  weekday(date: LocalDate): number {
    const value = this.metadata(date);
    return (value.weekday ??= weekday(date));
  }
  periodDates(date: LocalDate, weekStartsOn: number, period: OvertimePeriod) {
    const value = this.metadata(date);
    const periods = (value.periods ??= new Map());
    const key = countingPeriodKey(period, weekStartsOn);
    let result = periods.get(key);
    if (!result) {
      result = countingPeriodDates(date, weekStartsOn, period);
      periods.set(key, result);
    }
    return result;
  }
  expand(
    period: Interval,
    zone: string,
    weekStartsOn: number,
    countingPeriod?: OvertimePeriod,
  ): Interval {
    const values = this.zone(zone).contexts;
    const key = JSON.stringify([
      period.startMs,
      period.endMs,
      countingPeriod ? countingPeriodKey(countingPeriod, weekStartsOn) : 'day',
    ]);
    let result = values.get(key);
    if (!result) {
      result = expandWithCalendar(
        { period, timeZone: zone, weekStartsOn, countingPeriod },
        (instant, zone) => this.dateAt(instant, zone),
        (date, zone) => this.day(date, zone),
        (date, weekStartsOn, period) => this.periodDates(date, weekStartsOn, period),
      );
      values.set(key, result);
    }
    return result;
  }
}
