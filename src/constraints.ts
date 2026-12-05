import type {
  Interval,
  WorkAssignment,
  WorkRecord,
  WorkQuery,
  InputReference,
  OvertimePeriod,
  LocalDate,
} from './model.js';
import type { Runner } from './session.js';
import { WorkforceError } from './errors.js';
import {
  checkPlanningFromStore,
  type PlanningQuery,
  type PlanningResult,
} from './planning-checks.js';
import { AccountingDates } from './accounting-dates.js';
import { assertInterval, overlaps, unionIntervals, subtractIntervals } from './intervals.js';
import {
  addLocalDays,
  expandCalculationContext,
  localDateAt,
  localDayInterval,
  validateOvertimePeriod,
} from './time.js';

/** Rules explicitly supplied by the caller, not inferred labor-law requirements. */
export interface WorkConstraints {
  readonly minimumRestMinutes?: number;
  readonly maximumDailyWorkMinutes?: number;
  readonly maximumPeriodWork?: {
    readonly minutes: number;
    readonly period?: OvertimePeriod;
    readonly weekStartsOn?: number;
  };
  readonly maximumConsecutiveWorkDays?: number;
  readonly minimumBreak?: { readonly afterWorkMinutes: number; readonly breakMinutes: number };
  /** Include on-call standby in the physical coverage used by these checks. */
  readonly includeStandby?: boolean;
}
export interface ConstraintQuery extends WorkQuery {
  readonly source: 'planned' | 'actual';
  readonly rules: WorkConstraints;
  /** By default reconcile a person's selected engagements together. */
  readonly scope?: 'person' | 'engagement';
  readonly timeZone?: string;
  /** Planned checks include drafts and published assignments by default. */
  readonly includeDrafts?: boolean;
}
/** Independent work/rest checks. A finding is not an enforcement decision. */
export type ConstraintFindingCode =
  | 'minimum-rest'
  | 'maximum-daily-work'
  | 'maximum-period-work'
  | 'maximum-consecutive-days'
  | 'minimum-break'
  | 'incomplete-constraint-attendance';

export interface ConstraintFinding {
  readonly code: ConstraintFindingCode;
  readonly message: string;
  readonly personId: string;
  readonly engagementId?: string;
  readonly interval: Interval;
  readonly sourceIds: readonly string[];
  readonly observedMs?: number;
  readonly limitMs?: number;
  /** Required pause length, for minimum-break findings. */
  readonly requiredBreakMs?: number;
  /** Known consecutive days; at least this many when lookback begins within a longer streak. */
  readonly observedDays?: number;
  readonly limitDays?: number;
}
export interface ConstraintResult {
  readonly context: Interval;
  readonly findings: readonly ConstraintFinding[];
  readonly inputs: readonly InputReference[];
  /** False if an open actual record prevents a complete check. */
  readonly complete: boolean;
}
type Duty = WorkAssignment | WorkRecord;
type ResolvedQuery = ConstraintQuery & { readonly timeZone: string };
function exactMinutes(value: number | undefined, name: string, positive = false): void {
  if (
    value !== undefined &&
    (!Number.isSafeInteger(value * 60_000) || value < 0 || (positive && value === 0))
  )
    throw new WorkforceError(
      'INVALID_POLICY',
      name + ' requires ' + (positive ? 'positive' : 'nonnegative') + ' exact minutes.',
    );
}
function validateRules(rules: WorkConstraints): void {
  exactMinutes(rules.minimumRestMinutes, 'Minimum rest');
  exactMinutes(rules.maximumDailyWorkMinutes, 'Maximum daily work');
  exactMinutes(rules.maximumPeriodWork?.minutes, 'Maximum period work');
  exactMinutes(rules.minimumBreak?.afterWorkMinutes, 'Break threshold', true);
  exactMinutes(rules.minimumBreak?.breakMinutes, 'Minimum break', true);
  if (
    rules.maximumConsecutiveWorkDays !== undefined &&
    (!Number.isSafeInteger(rules.maximumConsecutiveWorkDays) ||
      rules.maximumConsecutiveWorkDays < 1 ||
      rules.maximumConsecutiveWorkDays > 366)
  )
    throw new WorkforceError('INVALID_POLICY', 'Consecutive work-day limit must be 1–366.');
  if (rules.maximumPeriodWork) {
    validateOvertimePeriod(rules.maximumPeriodWork.period);
    const start = rules.maximumPeriodWork.weekStartsOn ?? 1;
    if (!Number.isInteger(start) || start < 0 || start > 6)
      throw new WorkforceError('INVALID_POLICY', 'Week start must be 0 through 6.');
  }
}
function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
function envelope(a: Interval, b: Interval): Interval {
  return { startMs: Math.min(a.startMs, b.startMs), endMs: Math.max(a.endMs, b.endMs) };
}
/** Full counting periods, preceding consecutive days, and the rest lookback. */
export function requiredConstraintContext(input: ResolvedQuery): Interval {
  assertInterval(input);
  validateRules(input.rules);
  const rules = input.rules,
    zone = input.timeZone;
  const query = { startMs: input.startMs, endMs: input.endMs };
  let context = expandCalculationContext({
    period: query,
    timeZone: zone,
    countingPeriod: rules.maximumPeriodWork
      ? (rules.maximumPeriodWork.period ?? { kind: 'week' })
      : undefined,
    weekStartsOn: rules.maximumPeriodWork?.weekStartsOn,
  });
  if (rules.maximumConsecutiveWorkDays !== undefined) {
    const first = localDateAt(query.startMs, zone);
    context = envelope(
      context,
      localDayInterval(addLocalDays(first, -rules.maximumConsecutiveWorkDays), zone),
    );
  }
  if (rules.minimumRestMinutes !== undefined)
    context = envelope(context, {
      startMs: query.startMs - rules.minimumRestMinutes * 60_000,
      endMs: query.endMs,
    });
  return context;
}
function selected(
  row: Duty,
  input: ConstraintQuery,
  people: ReadonlySet<string>,
  engagements?: ReadonlySet<string>,
): boolean {
  if (!people.has(row.personId) || (engagements && !engagements.has(row.engagementId)))
    return false;
  if (row.kind !== 'active' && !input.rules.includeStandby) return false;
  return input.source === 'planned'
    ? row.state === 'published' || (input.includeDrafts !== false && row.state === 'draft')
    : row.state === 'current';
}
function closed(row: Duty): row is Duty & Interval {
  return row.endMs !== null && !('pendingBreak' in row && row.pendingBreak);
}
function dutyIdentity(row: Duty): string {
  const identity =
    row.dutyId !== undefined
      ? ['duty', row.dutyId]
      : 'assignmentId' in row && row.assignmentId !== undefined
        ? ['assignment', row.assignmentId]
        : ['record', row.id];
  return JSON.stringify([row.personId, row.engagementId, ...identity]);
}
interface Group {
  readonly personId: string;
  readonly engagementId?: string;
  readonly rows: Duty[];
}
interface WorkPiece extends Interval {
  readonly id: string;
}
interface Presence extends Interval {
  readonly key: string;
  readonly id: string;
}
function firstOverlap(rows: readonly Interval[], start: number): number {
  let lo = 0,
    hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid]!.endMs <= start) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}
/** Build one ordered piece stream and union; prefix maxima let diagnostic
 * lookups skip every piece ending before the relevant accounting interval. */
function constraintCoverage(pieces: WorkPiece[]) {
  pieces.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs || compare(a.id, b.id));
  const coverage: Interval[] = [];
  const endPrefix = new Float64Array(pieces.length);
  let currentStart = Infinity,
    currentEnd = -Infinity,
    maxEnd = -Infinity;
  for (let i = 0; i < pieces.length; i++) {
    const piece = pieces[i]!;
    maxEnd = Math.max(maxEnd, piece.endMs);
    endPrefix[i] = maxEnd;
    if (piece.startMs <= currentEnd) currentEnd = Math.max(currentEnd, piece.endMs);
    else {
      if (currentStart < currentEnd) coverage.push({ startMs: currentStart, endMs: currentEnd });
      currentStart = piece.startMs;
      currentEnd = piece.endMs;
    }
  }
  if (currentStart < currentEnd) coverage.push({ startMs: currentStart, endMs: currentEnd });
  function sources(interval: Interval): string[] {
    let lo = 0,
      hi = pieces.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (endPrefix[mid]! <= interval.startMs) lo = mid + 1;
      else hi = mid;
    }
    const ids = new Set<string>();
    for (let i = lo; i < pieces.length; i++) {
      const piece = pieces[i]!;
      if (piece.startMs >= interval.endMs) break;
      if (piece.endMs > interval.startMs) ids.add(piece.id);
    }
    return [...ids].sort(compare);
  }
  return { coverage, sources };
}

/** Pure check; provide all facts overlapping required context, and all
 * segments of report-overlapping logical duties for minimum-break checks.
 * The facade fetches these automatically. No facts or review are modified. */
export function checkWorkConstraints(
  input: ResolvedQuery & {
    readonly context: Interval;
    readonly assignments?: readonly WorkAssignment[];
    readonly records?: readonly WorkRecord[];
  },
): ConstraintResult {
  const needed = requiredConstraintContext(input);
  if (input.context.startMs > needed.startMs || input.context.endMs < needed.endMs)
    throw new WorkforceError('INCOMPLETE_CONTEXT', 'Supply the full constraint context.');
  const people = new Set(input.personIds),
    engagements = input.engagementIds && new Set(input.engagementIds);
  const rules = input.rules,
    zone = input.timeZone,
    query = { startMs: input.startMs, endMs: input.endMs };
  const groups = new Map<string, Group>(),
    refs: InputReference[] = [],
    findings: ConstraintFinding[] = [];
  const dates = new AccountingDates(query);
  let complete = true;
  for (const row of input.source === 'planned'
    ? (input.assignments ?? [])
    : (input.records ?? [])) {
    if (
      !selected(row, input, people, engagements) ||
      row.startMs >= input.context.endMs ||
      (row.endMs !== null && row.endMs <= input.context.startMs)
    )
      continue;
    const key = JSON.stringify([
      row.personId,
      input.scope === 'engagement' ? row.engagementId : undefined,
    ]);
    let group = groups.get(key);
    if (!group) {
      group = {
        personId: row.personId,
        engagementId: input.scope === 'engagement' ? row.engagementId : undefined,
        rows: [],
      };
      groups.set(key, group);
    }
    group.rows.push(row);
    refs.push({
      table: input.source === 'planned' ? 'assignments' : 'records',
      id: row.id,
      revision: row.revision,
    });
  }
  for (const group of groups.values()) {
    const presence: Presence[] = [],
      pieces: WorkPiece[] = [];
    const duties = new Map<string, Interval>(),
      targets = new Set<string>();
    for (const row of group.rows) {
      if (!closed(row)) {
        if (row.startMs < input.context.endMs) {
          complete = false;
          findings.push({
            code: 'incomplete-constraint-attendance',
            message: 'Open attendance prevents a complete constraint check.',
            personId: group.personId,
            engagementId: group.engagementId,
            interval: {
              startMs: Math.max(row.startMs, input.context.startMs),
              endMs: input.context.endMs,
            },
            sourceIds: [row.id],
          });
        }
        continue;
      }
      assertInterval(row);
      const key = dutyIdentity(row);
      presence.push({ startMs: row.startMs, endMs: row.endMs, key, id: row.id });
      for (const piece of subtractIntervals([row], row.breaks))
        pieces.push({ ...piece, id: row.id });
      if (rules.minimumBreak) {
        const previous = duties.get(key);
        duties.set(
          key,
          previous ? envelope(previous, row) : { startMs: row.startMs, endMs: row.endMs },
        );
        if (overlaps(row, query)) targets.add(key);
      }
    }
    const evidence = constraintCoverage(pieces);
    const { coverage } = evidence;
    const add = (
      code: ConstraintFindingCode,
      message: string,
      interval: Interval,
      extra: Partial<
        Pick<
          ConstraintFinding,
          'observedMs' | 'limitMs' | 'requiredBreakMs' | 'observedDays' | 'limitDays'
        >
      > = {},
      sourceIds?: readonly string[],
      evidenceInterval: Interval = interval,
    ) => {
      if (!overlaps(interval, query)) return;
      findings.push({
        code,
        message,
        personId: group.personId,
        ...(group.engagementId === undefined ? {} : { engagementId: group.engagementId }),
        interval,
        sourceIds: sourceIds ?? evidence.sources(evidenceInterval),
        ...extra,
      });
    };

    // Sorted physical presence: overlap merges, adjacency between distinct
    // logical duties has zero rest. A split duty is not its own next shift.
    if (rules.minimumRestMinutes !== undefined && presence.length) {
      const min = rules.minimumRestMinutes * 60_000;
      presence.sort(
        (a, b) =>
          a.startMs - b.startMs ||
          a.endMs - b.endMs ||
          (a.key < b.key ? -1 : a.key > b.key ? 1 : 0),
      );
      const first = presence[0]!;
      let previousEnd = first.endMs;
      const endKeys = new Set([first.key]);
      const endIds = new Set([first.id]);
      for (let i = 1; i < presence.length; i++) {
        const next = presence[i]!;
        if (next.startMs >= previousEnd) {
          if (
            next.startMs - previousEnd < min &&
            !endKeys.has(next.key) &&
            next.startMs >= query.startMs &&
            next.startMs < query.endMs
          )
            add(
              'minimum-rest',
              'Rest before this duty is shorter than configured.',
              { startMs: next.startMs, endMs: next.endMs },
              { observedMs: next.startMs - previousEnd, limitMs: min },
              [...endIds, next.id],
            );
          endKeys.clear();
          endKeys.add(next.key);
          endIds.clear();
          endIds.add(next.id);
          previousEnd = next.endMs;
        } else if (next.endMs > previousEnd) {
          previousEnd = next.endMs;
          endKeys.clear();
          endKeys.add(next.key);
          endIds.clear();
          endIds.add(next.id);
        } else if (next.endMs === previousEnd) {
          endKeys.add(next.key);
          endIds.add(next.id);
        }
      }
    }
    // Aggregate complete physical local days once, reusing their totals for
    // longer periods and streaks. No per-minute simulation or DST assumption.
    const dailyLimit =
      rules.maximumDailyWorkMinutes === undefined
        ? undefined
        : rules.maximumDailyWorkMinutes * 60_000;
    const periodLimit = rules.maximumPeriodWork;
    const streakLimit = rules.maximumConsecutiveWorkDays;
    if (dailyLimit !== undefined || periodLimit || streakLimit !== undefined) {
      const periods = new Map<LocalDate, { interval: Interval; ms: number }>();
      let cursor = 0,
        streak = 0,
        streakStart = needed.startMs;
      for (let date = dates.dateAt(needed.startMs, zone); ; date = dates.next(date)) {
        const day = dates.day(date, zone);
        if (day.startMs >= needed.endMs) break;
        if (day.startMs === day.endMs) continue;
        while (cursor < coverage.length && coverage[cursor]!.endMs <= day.startMs) cursor++;
        let ms = 0;
        for (let i = cursor; i < coverage.length; i++) {
          const span = coverage[i]!;
          if (span.startMs >= day.endMs) break;
          ms += Math.max(0, Math.min(day.endMs, span.endMs) - Math.max(day.startMs, span.startMs));
        }
        if (dailyLimit !== undefined && ms > dailyLimit)
          add('maximum-daily-work', 'Work exceeds the configured local-day limit.', day, {
            observedMs: ms,
            limitMs: dailyLimit,
          });
        if (ms) {
          if (!streak) streakStart = day.startMs;
          streak++;
        } else streak = 0;
        if (streakLimit !== undefined && streak > streakLimit)
          add(
            'maximum-consecutive-days',
            'Consecutive workdays exceed the configured limit.',
            day,
            { observedDays: streak, limitDays: streakLimit },
            undefined,
            { startMs: streakStart, endMs: day.endMs },
          );
        if (periodLimit) {
          const bucket = dates.periodDates(
            date,
            periodLimit.weekStartsOn ?? 1,
            periodLimit.period ?? { kind: 'week' },
          );
          let value = periods.get(bucket.start);
          if (!value) {
            value = {
              interval: {
                startMs: dates.day(bucket.start, zone).startMs,
                endMs: dates.day(bucket.last, zone).endMs,
              },
              ms: 0,
            };
            periods.set(bucket.start, value);
          }
          value.ms += ms;
        }
      }
      if (periodLimit)
        for (const value of periods.values())
          if (value.ms > periodLimit.minutes * 60_000)
            add(
              'maximum-period-work',
              'Work exceeds the configured counting-period limit.',
              value.interval,
              { observedMs: value.ms, limitMs: periodLimit.minutes * 60_000 },
            );
    }
    if (rules.minimumBreak) {
      const limit = rules.minimumBreak.afterWorkMinutes * 60_000,
        gap = rules.minimumBreak.breakMinutes * 60_000;
      const windows: Interval[] = [];
      for (const key of targets) {
        const window = duties.get(key)!;
        if (window.startMs < input.context.startMs || window.endMs > input.context.endMs)
          throw new WorkforceError(
            'INCOMPLETE_CONTEXT',
            'Minimum-break checks need the complete target duty envelopes.',
          );
        windows.push(window);
      }
      // Other simultaneous duties may fill a supposed break. Use the person's
      // union of selected work inside the complete target-duty envelopes.
      for (const window of unionIntervals(windows)) {
        let accumulated = 0,
          previousEnd = -Infinity,
          runStart = window.startMs;
        for (let i = firstOverlap(coverage, window.startMs); i < coverage.length; i++) {
          const span = coverage[i]!;
          if (span.startMs >= window.endMs) break;
          const a = Math.max(span.startMs, window.startMs),
            b = Math.min(span.endMs, window.endMs);
          if (a - previousEnd >= gap) {
            accumulated = 0;
            runStart = a;
          }
          const before = accumulated;
          accumulated += b - a;
          if (accumulated > limit)
            add(
              'minimum-break',
              'Work exceeds the configured break threshold without a qualifying pause.',
              { startMs: a + Math.max(0, limit - before), endMs: b },
              { observedMs: accumulated, limitMs: limit, requiredBreakMs: gap },
              undefined,
              { startMs: runStart, endMs: b },
            );
          previousEnd = b;
        }
      }
    }
  }
  findings.sort(
    (a, b) =>
      a.interval.startMs - b.interval.startMs ||
      compare(a.personId, b.personId) ||
      compare(a.code, b.code),
  );
  refs.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { context: input.context, findings, inputs: refs, complete };
}

/** Fetch the bounded interval context and complete target logical duties
 * using native identity selectors, not a scan of a person's work history. */
export function constraintResource(runner: Runner) {
  return {
    /** Read-only roster feasibility and coverage checks using caller-supplied
     * availability, person tags and staffing requirements. No automatic enforcement. */
    checkPlanning(input: PlanningQuery): Promise<PlanningResult> {
      return checkPlanningFromStore(runner, input);
    },
    /** Evaluate draft/published plans or closed actual attendance without writes. */
    async check(input: ConstraintQuery): Promise<ConstraintResult> {
      const resolved = {
        ...input,
        timeZone: input.timeZone ?? runner.options.defaultTimeZone ?? 'UTC',
      };
      let context = requiredConstraintContext(resolved);
      const table = input.source === 'planned' ? 'assignments' : 'records';
      const states =
        input.source === 'planned'
          ? input.includeDrafts === false
            ? ['published']
            : ['draft', 'published']
          : ['current'];
      const session = runner.session();
      const common = { personIds: input.personIds, engagementIds: input.engagementIds, states };
      const initial = await session.find(table, { ...common, overlap: context });
      const rows = new Map<string, Duty>();
      for (const row of initial) rows.set(row.id, row);
      if (input.rules.minimumBreak) {
        const targets = new Set<string>(),
          dutyIds = new Set<string>(),
          assignmentIds = new Set<string>();
        for (const row of initial) {
          if (
            !closed(row) ||
            !overlaps(row, input) ||
            (row.kind !== 'active' && !input.rules.includeStandby)
          )
            continue;
          targets.add(dutyIdentity(row));
          if (row.dutyId !== undefined) dutyIds.add(row.dutyId);
          else if ('assignmentId' in row && row.assignmentId !== undefined)
            assignmentIds.add(row.assignmentId);
        }
        const queries: Record<string, import('./storage.js').StoreQuery> = {};
        if (dutyIds.size) queries.duties = { table, ...common, dutyIds: [...dutyIds] };
        if (assignmentIds.size)
          queries.linked = { table, ...common, assignmentIds: [...assignmentIds] };
        if (dutyIds.size || assignmentIds.size) {
          const related = await session.findBatch(queries);
          for (const values of Object.values(related))
            for (const item of values) {
              const row = item as Duty;
              if (targets.has(dutyIdentity(row))) rows.set(row.id, row);
            }
        }
        let extended = context;
        for (const row of rows.values())
          if (closed(row) && targets.has(dutyIdentity(row))) extended = envelope(extended, row);
        if (extended.startMs !== context.startMs || extended.endMs !== context.endMs) {
          for (const row of await session.find(table, { ...common, overlap: extended }))
            rows.set(row.id, row);
          context = extended;
        }
      }
      return checkWorkConstraints({
        ...resolved,
        context,
        ...(table === 'assignments'
          ? { assignments: [...rows.values()] as WorkAssignment[] }
          : { records: [...rows.values()] as WorkRecord[] }),
      });
    },
  };
}
export type ConstraintResource = ReturnType<typeof constraintResource>;
