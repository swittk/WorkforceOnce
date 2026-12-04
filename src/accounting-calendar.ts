import type {
  DayKind,
  Interval,
  LocalDate,
  WorkArrangement,
  WorkCalendar,
  WorkFacts,
  WorkIssue,
  WorkTimePolicy,
} from './model.js';
import { WorkforceError } from './errors.js';
import {
  addLocalDays,
  localDateAt,
  localDateTimeAt,
  localDayInterval,
  resolveLocalDateTime,
  startOfWeekDate,
  timeZoneTransitionBoundaries,
  weekday,
} from './time.js';
import { arrangementRange, compareText } from './accounting-context.js';
import type { FactGroup } from './accounting-context.js';
import { overlap } from './accounting-sweep.js';

export interface CalendarSegment extends Interval {
  readonly arrangement?: WorkArrangement;
  readonly policy?: WorkTimePolicy;
  readonly localDate: LocalDate;
  readonly dayKind: DayKind;
  readonly codes: readonly string[];
  readonly problems: readonly string[];
  readonly weekKey?: string;
}
interface DayFragment extends Interval {
  readonly arrangement: WorkArrangement;
  readonly policy?: WorkTimePolicy;
  readonly calendar?: WorkCalendar;
  readonly localDate: LocalDate;
  readonly dayKind: DayKind;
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
  private readonly days = new Map<string, Interval>();
  private readonly cuts = new Map<string, readonly number[]>();
  private readonly checkedPolicies = new Set<string>();
  private readonly checkedCalendars = new Set<string>();

  constructor(facts: WorkFacts) {
    this.policies = new Map();
    this.calendars = new Map();
    for (const policy of facts.policies) this.policies.set(policy.id, policy);
    for (const calendar of facts.calendars) this.calendars.set(calendar.id, calendar);
  }

  day(date: LocalDate, zone: string): Interval {
    const key = JSON.stringify([zone, date]);
    let result = this.days.get(key);
    if (!result) {
      result = localDayInterval(date, zone);
      this.days.set(key, result);
    }
    return result;
  }

  check(policy: WorkTimePolicy | undefined, calendar: WorkCalendar | undefined): void {
    if (policy && !this.checkedPolicies.has(policy.id)) {
      const thresholds = [policy.dailyThresholdMinutes, policy.weeklyThresholdMinutes];
      if (
        thresholds.some(
          (value) =>
            value !== undefined &&
            (!Number.isFinite(value) || value < 0 || !Number.isSafeInteger(value * 60_000)),
        ) ||
        !Number.isInteger(policy.weekStartsOn) ||
        policy.weekStartsOn < 0 ||
        policy.weekStartsOn > 6 ||
        !Number.isFinite(policy.latenessToleranceMinutes) ||
        policy.latenessToleranceMinutes < 0 ||
        !Number.isSafeInteger(policy.latenessToleranceMinutes * 60_000)
      ) {
        throw new WorkforceError(
          'INVALID_POLICY',
          'Thresholds and tolerances must be nonnegative millisecond-exact durations; weekStartsOn must be zero through six.',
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
      this.checkedPolicies.add(policy.id);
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
              date: minute === 1440 ? addLocalDays(date, 1) : date,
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

function signature(segment: CalendarSegment): string {
  return JSON.stringify([
    segment.arrangement?.timeZone,
    segment.arrangement?.calendarId,
    segment.policy?.weekStartsOn,
    segment.policy?.weeklyThresholdMinutes ?? null,
  ]);
}

export function buildCalendar(
  group: FactGroup,
  context: Interval,
  index: CalendarIndex,
): { readonly segments: readonly CalendarSegment[]; readonly issues: readonly WorkIssue[] } {
  const events: CalendarEvent[] = [
    { time: context.startMs, add: false },
    { time: context.endMs, add: false },
  ];
  // UTC is an explicitly provisional date label when no arrangement exists.
  for (let date = localDateAt(context.startMs, 'UTC'); ; date = addLocalDays(date, 1)) {
    const day = index.day(date, 'UTC');
    if (day.startMs >= context.endMs) break;
    if (day.endMs > context.startMs && day.endMs < context.endMs)
      events.push({ time: day.endMs, add: false });
  }
  for (const arrangement of group.arrangements) {
    const relevant = overlap(arrangementRange(arrangement), context);
    if (!relevant) continue;
    const policy = index.policies.get(arrangement.policyId);
    const calendar = index.calendars.get(arrangement.calendarId);
    index.check(policy, calendar);
    for (
      let date = localDateAt(relevant.startMs, arrangement.timeZone);
      ;
      date = addLocalDays(date, 1)
    ) {
      const day = index.day(date, arrangement.timeZone);
      if (day.startMs >= relevant.endMs) break;
      const physical = overlap(day, relevant);
      if (!physical) continue;
      const fragment: DayFragment = {
        ...physical,
        arrangement,
        policy,
        calendar,
        localDate: date,
        dayKind: calendar?.overrides[date]?.kind ?? calendar?.week[weekday(date)] ?? 'workday',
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
  const issues: WorkIssue[] = [];
  let previous: CalendarSegment | undefined;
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
    const localDate = chosen?.localDate ?? localDateAt(startMs, 'UTC');
    const dayKind = chosen?.dayKind ?? 'workday';
    const problems: string[] = [];
    if (!arrangement) problems.push('missing-arrangement');
    if (active.size > 1) problems.push('overlapping-arrangements');
    if (arrangement && !policy) problems.push('missing-policy');
    if (arrangement && !chosen?.calendar) problems.push('missing-calendar');
    const minute =
      arrangement && policy?.windows.length
        ? localDateTimeAt(startMs, arrangement.timeZone).minute
        : 0;
    const codes: string[] = [];
    if (policy) {
      for (const window of policy.windows) {
        if (window.dayKinds && !window.dayKinds.includes(dayKind)) continue;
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
    const segment: CalendarSegment = {
      startMs,
      endMs,
      arrangement,
      policy,
      localDate,
      dayKind,
      codes: [...new Set(codes)],
      problems,
      ...(arrangement && policy
        ? {
            weekKey: JSON.stringify([
              arrangement.timeZone,
              startOfWeekDate(localDate, policy.weekStartsOn),
            ]),
          }
        : {}),
    };
    segments.push(segment);
    if (
      arrangement &&
      policy &&
      previous?.arrangement &&
      previous.policy &&
      signature(previous) !== signature(segment) &&
      (previous.policy.weeklyThresholdMinutes !== undefined ||
        policy.weeklyThresholdMinutes !== undefined)
    ) {
      const oldStartDate = startOfWeekDate(
        localDateAt(previous.endMs - 1, previous.arrangement.timeZone),
        previous.policy.weekStartsOn,
      );
      const newStartDate = startOfWeekDate(localDate, policy.weekStartsOn);
      const oldWeek = {
        startMs: index.day(oldStartDate, previous.arrangement.timeZone).startMs,
        endMs: index.day(addLocalDays(oldStartDate, 7), previous.arrangement.timeZone).startMs,
      };
      const newWeek = {
        startMs: index.day(newStartDate, arrangement.timeZone).startMs,
        endMs: index.day(addLocalDays(newStartDate, 7), arrangement.timeZone).startMs,
      };
      if (startMs !== oldWeek.endMs || startMs !== newWeek.startMs) {
        issues.push({
          code: 'weekly-policy-conflict',
          severity: 'blocking',
          message:
            'A weekly threshold, week boundary, time zone or calendar changes inside a counting week.',
          personId: group.personId,
          engagementId: group.engagementId,
          sourceIds: [
            ...new Set([previous.arrangement.id, arrangement.id, previous.policy.id, policy.id]),
          ].sort(compareText),
          interval: {
            startMs: Math.max(context.startMs, Math.min(oldWeek.startMs, newWeek.startMs)),
            endMs: Math.min(context.endMs, Math.max(oldWeek.endMs, newWeek.endMs)),
          },
        });
      }
    }
    if (arrangement && policy) previous = segment;
  }
  return { segments, issues };
}
