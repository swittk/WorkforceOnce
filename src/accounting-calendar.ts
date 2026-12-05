import type {
  DayKind,
  CalendarIssueCode,
  Interval,
  LocalDate,
  WorkArrangement,
  WorkCalendar,
  WorkFacts,
  WorkTimePolicy,
  OvertimePeriod,
} from './model.js';
import { WorkforceError } from './errors.js';
import { localDateTimeAt, resolveLocalDateTime, timeZoneTransitionBoundaries } from './time.js';
import { arrangementRange, compareText } from './accounting-context.js';
import type { FactGroup } from './accounting-context.js';
import { overlap } from './accounting-sweep.js';
import type { AccountingDates } from './accounting-dates.js';
import { compileOvertime, periodRuleKey, type CompiledOvertime } from './overtime-policy.js';
import { compileDerived, type CompiledDerived, type DerivedBucket } from './derived-time.js';

export interface CalendarSegment extends Interval {
  readonly arrangementIndex?: number;
  readonly policy?: WorkTimePolicy;
  readonly localDate: LocalDate;
  readonly dayKind: DayKind | null;
  readonly codes: readonly string[];
  readonly problems: readonly CalendarIssueCode[];
  /** Ordinals are local to this calendar template, including distinct zones. */
  readonly dayIndex: number;
  readonly periodIndex: number;
  readonly overtime?: CompiledOvertime;
  readonly derived?: readonly DerivedBucket[];
}
export interface PreparedCalendar {
  readonly segments: readonly CalendarSegment[];
  readonly cuts: readonly number[];
  readonly dayCount: number;
  readonly periodCount: number;
  readonly derivedCount: number;
  readonly plannedDaily: boolean;
  readonly plannedPeriod: boolean;
  readonly countOnlyDailyFirst: boolean;
  readonly countOnlyPeriodFirst: boolean;
}
interface DayFragment extends Interval {
  readonly arrangement: WorkArrangement;
  readonly arrangementIndex: number;
  readonly policy?: WorkTimePolicy;
  readonly calendar?: WorkCalendar;
  readonly localDate: LocalDate;
  readonly dayKind: DayKind | null;
}
interface CalendarEvent {
  readonly time: number;
  readonly fragment?: DayFragment;
  readonly add: boolean;
}

/** Per-calculation cache shared by people using the same calendars and policies. */
export class CalendarIndex {
  readonly policies: Map<string, WorkTimePolicy>;
  readonly calendars: Map<string, WorkCalendar>;
  private readonly templates = new Map<string, PreparedCalendar>();
  private readonly cuts = new Map<string, readonly number[]>();
  private readonly compiled = new Map<string, CompiledOvertime>();
  private readonly periodKeys = new Map<string, string>();
  private readonly derivedRules = new Map<string, readonly CompiledDerived[]>();
  private readonly checkedCalendars = new Set<string>();

  constructor(
    facts: WorkFacts,
    readonly dates: AccountingDates,
  ) {
    this.policies = new Map();
    this.calendars = new Map();
    for (const policy of facts.policies) this.policies.set(policy.id, policy);
    for (const calendar of facts.calendars) this.calendars.set(calendar.id, calendar);
  }

  day(date: LocalDate, zone: string): Interval {
    return this.dates.day(date, zone);
  }

  /** A template has identical physical boundaries and policy metadata, but
   * arrangement indices resolve against the current engagement, not a cached owner. */
  build(group: FactGroup, context: Interval): PreparedCalendar {
    const fallbackZone = group.commonZone ?? 'UTC';
    if (group.arrangements.length > 1) return buildCalendar(group, context, this, fallbackZone);
    const arrangement = group.arrangements[0];
    const relevant = arrangement && overlap(arrangementRange(arrangement, this.dates), context);
    const key = JSON.stringify([
      context.startMs,
      context.endMs,
      fallbackZone,
      arrangement?.timeZone,
      arrangement?.policyId,
      arrangement?.calendarId,
      relevant?.startMs,
      relevant?.endMs,
    ]);
    const cached = this.templates.get(key);
    if (cached) return cached;
    const calendar = buildCalendar(group, context, this, fallbackZone);
    this.templates.set(key, calendar);
    return calendar;
  }

  check(policy: WorkTimePolicy | undefined, calendar: WorkCalendar | undefined): void {
    if (policy && !this.compiled.has(policy.id)) {
      if (
        !Number.isInteger(policy.weekStartsOn) ||
        policy.weekStartsOn < 0 ||
        policy.weekStartsOn > 6 ||
        !Number.isFinite(policy.latenessToleranceMinutes) ||
        policy.latenessToleranceMinutes < 0 ||
        !Number.isSafeInteger(policy.latenessToleranceMinutes * 60_000)
      ) {
        throw new WorkforceError(
          'INVALID_POLICY',
          'Lateness tolerance must be nonnegative exact minutes; weekStartsOn must be zero through six.',
        );
      }
      for (const window of policy.windows) {
        if (
          !window.code ||
          !Number.isInteger(window.startMinute) ||
          window.startMinute < 0 ||
          window.startMinute >= 1440 ||
          !Number.isInteger(window.endMinute) ||
          window.endMinute < 0 ||
          window.endMinute > 1440 ||
          window.startMinute === window.endMinute
        ) {
          throw new WorkforceError(
            'INVALID_POLICY',
            'Time windows require a code and distinct integer minute boundaries within the local day.',
          );
        }
      }
      const compiled = compileOvertime(policy);
      this.compiled.set(policy.id, compiled);
      if (policy.derivedTimeCodes?.length) this.derivedRules.set(policy.id, compileDerived(policy));
      const periodKey = periodRuleKey(policy, compiled.period);
      if (periodKey !== undefined) this.periodKeys.set(policy.id, periodKey);
    }
    if (calendar && !this.checkedCalendars.has(calendar.id)) {
      if (
        calendar.week.length !== 7 ||
        calendar.week.some(
          (kind) => kind !== 'workday' && kind !== 'rest-day' && kind !== 'holiday',
        )
      ) {
        throw new WorkforceError(
          'INVALID_POLICY',
          'Calendars require seven explicit weekday classifications.',
        );
      }
      this.checkedCalendars.add(calendar.id);
    }
  }

  overtime(policy: WorkTimePolicy | undefined): CompiledOvertime | undefined {
    return policy && this.compiled.get(policy.id);
  }
  derived(policy: WorkTimePolicy): readonly CompiledDerived[] | undefined {
    return this.derivedRules.get(policy.id);
  }
  periodKey(policy: WorkTimePolicy): string {
    return this.periodKeys.get(policy.id)!;
  }

  dayCuts(date: LocalDate, zone: string, policy: WorkTimePolicy | undefined): readonly number[] {
    const key = JSON.stringify([zone, date, policy?.id, policy?.revision]);
    const cached = this.cuts.get(key);
    if (cached) return cached;
    const day = this.day(date, zone);
    const values = new Set([day.startMs, day.endMs]);
    if (policy?.windows.length && day.startMs < day.endMs) {
      for (const transition of timeZoneTransitionBoundaries(day, zone)) values.add(transition);
      for (const window of policy.windows) {
        for (const minute of [window.startMinute, window.endMinute]) {
          for (const disambiguation of ['earlier', 'later'] as const) {
            const edge = resolveLocalDateTime({
              date: minute === 1440 ? this.dates.next(date) : date,
              minute: minute === 1440 ? 0 : minute,
              timeZone: zone,
              disambiguation,
            });
            if (edge > day.startMs && edge < day.endMs) values.add(edge);
          }
        }
      }
    }
    const result = [...values].sort((a, b) => a - b);
    this.cuts.set(key, result);
    return result;
  }
}

function buildCalendar(
  group: FactGroup,
  context: Interval,
  index: CalendarIndex,
  fallbackZone: string,
): PreparedCalendar {
  const events: CalendarEvent[] = [
    { time: context.startMs, add: false },
    { time: context.endMs, add: false },
  ];
  for (
    let date = index.dates.dateAt(context.startMs, fallbackZone);
    ;
    date = index.dates.next(date)
  ) {
    const day = index.day(date, fallbackZone);
    if (day.startMs >= context.endMs) break;
    if (day.endMs > context.startMs && day.endMs < context.endMs)
      events.push({ time: day.endMs, add: false });
  }
  for (let arrangementIndex = 0; arrangementIndex < group.arrangements.length; arrangementIndex++) {
    const arrangement = group.arrangements[arrangementIndex]!;
    const relevant = overlap(arrangementRange(arrangement, index.dates), context);
    if (!relevant) continue;
    const policy =
      arrangement.policyId === undefined ? undefined : index.policies.get(arrangement.policyId);
    const calendar =
      arrangement.calendarId === undefined
        ? undefined
        : index.calendars.get(arrangement.calendarId);
    index.check(policy, calendar);
    for (
      let date = index.dates.dateAt(relevant.startMs, arrangement.timeZone);
      ;
      date = index.dates.next(date)
    ) {
      const day = index.day(date, arrangement.timeZone);
      if (day.startMs >= relevant.endMs) break;
      const physical = overlap(day, relevant);
      if (!physical) continue;
      const fragment: DayFragment = {
        ...physical,
        arrangement,
        arrangementIndex,
        policy,
        calendar,
        localDate: date,
        dayKind:
          calendar?.overrides[date]?.kind ?? calendar?.week[index.dates.weekday(date)] ?? null,
      };
      events.push(
        { time: physical.startMs, fragment, add: true },
        { time: physical.endMs, fragment, add: false },
      );
      for (const time of index.dayCuts(date, arrangement.timeZone, policy)) {
        if (time > physical.startMs && time < physical.endMs) events.push({ time, add: false });
      }
    }
  }
  events.sort((a, b) => a.time - b.time || Number(a.add) - Number(b.add));
  const active = new Set<DayFragment>();
  const segments: CalendarSegment[] = [];
  const dayIndices = new Map<string, number>();
  const periodIndices = new Map<string, number>();
  const derivedIndices = new Map<string, number>();
  let plannedDaily = false,
    plannedPeriod = false,
    countOnlyDailyFirst = false,
    countOnlyPeriodFirst = false;
  const defaultWeek: OvertimePeriod = { kind: 'week' };
  function ordinal(indices: Map<string, number>, key: string): number {
    let value = indices.get(key);
    if (value === undefined) {
      value = indices.size;
      indices.set(key, value);
    }
    return value;
  }
  let i = 0;
  while (i < events.length) {
    const startMs = events[i]!.time;
    while (i < events.length && events[i]!.time === startMs) {
      const event = events[i++]!;
      if (event.fragment) {
        if (event.add) active.add(event.fragment);
        else active.delete(event.fragment);
      }
    }
    if (i === events.length) break;
    const endMs = events[i]!.time;
    if (startMs >= endMs) continue;
    let chosen: DayFragment | undefined;
    for (const fragment of active) {
      if (!chosen || compareText(fragment.arrangement.id, chosen.arrangement.id) < 0)
        chosen = fragment;
    }
    const arrangement = chosen?.arrangement;
    const policy = chosen?.policy;
    const localDate = chosen?.localDate ?? index.dates.dateAt(startMs, fallbackZone);
    const dayKind = chosen?.dayKind ?? null;
    const problems: CalendarIssueCode[] = [];
    if (!arrangement) problems.push('missing-arrangement');
    if (active.size > 1) problems.push('overlapping-arrangements');
    if (arrangement && !policy)
      problems.push(arrangement.policyId === undefined ? 'unconfigured-policy' : 'missing-policy');
    if (arrangement && !chosen?.calendar)
      problems.push(
        arrangement.calendarId === undefined ? 'unconfigured-calendar' : 'missing-calendar',
      );
    const minute =
      arrangement && policy?.windows.length
        ? localDateTimeAt(startMs, arrangement.timeZone).minute
        : 0;
    const codes: string[] = [];
    if (policy) {
      for (const window of policy.windows) {
        if (window.dayKinds && (dayKind === null || !window.dayKinds.includes(dayKind))) continue;
        if (
          window.startMinute < window.endMinute
            ? minute >= window.startMinute && minute < window.endMinute
            : minute >= window.startMinute || minute < window.endMinute
        ) {
          codes.push(window.code);
        }
      }
      codes.sort(compareText);
    }
    const overtime = index.overtime(policy);
    if (overtime?.daily?.planned) plannedDaily = true;
    if (overtime?.period?.planned) plannedPeriod = true;
    if (overtime?.daily?.countOnlyFirst) countOnlyDailyFirst = true;
    if (overtime?.period?.countOnlyFirst) countOnlyPeriodFirst = true;
    const period = policy?.periodOvertime
      ? (policy.periodOvertime.period ?? defaultWeek)
      : undefined;
    const periodIndex =
      arrangement && policy && period
        ? ordinal(
            periodIndices,
            JSON.stringify([
              arrangement.timeZone,
              index.periodKey(policy),
              index.dates.periodDates(localDate, policy.weekStartsOn, period).start,
            ]),
          )
        : -1;
    let derived: DerivedBucket[] | undefined;
    if (arrangement && policy) {
      const rules = index.derived(policy);
      if (rules) {
        derived = [];
        for (const rule of rules) {
          const period = rule.source.period;
          const bucket =
            period && period.kind !== 'day'
              ? index.dates.periodDates(localDate, policy.weekStartsOn, period).start
              : localDate;
          derived.push({
            rule,
            index: ordinal(
              derivedIndices,
              JSON.stringify([arrangement.timeZone, rule.key, bucket]),
            ),
          });
        }
      }
    }
    const segment: CalendarSegment = {
      startMs,
      endMs,
      arrangementIndex: chosen?.arrangementIndex,
      policy,
      localDate,
      dayKind,
      codes: [...new Set(codes)],
      problems,
      dayIndex: ordinal(dayIndices, JSON.stringify([arrangement?.timeZone ?? 'UTC', localDate])),
      periodIndex,
      overtime,
      ...(derived ? { derived } : {}),
    };
    segments.push(segment);
  }
  // Segments are contiguous and ordered; each boundary is needed only once.
  const cuts: number[] = [context.startMs];
  for (const segment of segments) cuts.push(segment.endMs);
  return {
    segments,
    cuts,
    dayCount: dayIndices.size,
    periodCount: periodIndices.size,
    derivedCount: derivedIndices.size,
    plannedDaily,
    plannedPeriod,
    countOnlyDailyFirst,
    countOnlyPeriodFirst,
  };
}
