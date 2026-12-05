import type {
  Entity,
  FactTable,
  InputReference,
  Interval,
  WorkArrangement,
  WorkAssignment,
  WorkCalculation,
  WorkEvent,
  WorkException,
  WorkFacts,
  WorkIssue,
  WorkIssueCode,
  WorkQuery,
  WorkRecord,
  WorkTimePolicy,
  OvertimePeriod,
} from './model.js';
import { assertInterval, overlaps, unionIntervals } from './intervals.js';
import { localDayInterval, validateOvertimePeriod } from './time.js';
import { AccountingDates } from './accounting-dates.js';
import { intersectSortedIntervals, overlap } from './accounting-sweep.js';
import { periodRuleKey } from './overtime-policy.js';
import { derivedKey, compileDerived } from './derived-time.js';

export interface FactGroup {
  readonly personId: string;
  readonly engagementId: string;
  readonly context: Interval;
  readonly policyIssues: readonly WorkIssue[];
  readonly leaveRanges: Interval[];
  readonly inputs: InputReference[];
  readonly arrangements: WorkArrangement[];
  readonly assignments: WorkAssignment[];
  readonly records: WorkRecord[];
  readonly events: WorkEvent[];
  readonly exceptions: WorkException[];
  /** Null denotes mixed authored zones; undefined means no authored zone yet. */
  commonZone?: string | null;
}

export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function arrangementRange(arrangement: WorkArrangement, dates: AccountingDates): Interval {
  return {
    startMs: dates.start(arrangement.effectiveFrom, arrangement.timeZone),
    endMs: arrangement.effectiveTo
      ? dates.start(arrangement.effectiveTo, arrangement.timeZone)
      : Infinity,
  };
}

export function exceptionRange(exception: WorkException, dates: AccountingDates): Interval {
  const period = exception.period;
  return period.kind === 'interval'
    ? period
    : {
        startMs: dates.start(period.startDate, period.timeZone),
        endMs: dates.start(period.endDate, period.timeZone),
      };
}

function selector(
  query: WorkQuery,
): (value: { personId: string; engagementId: string }) => boolean {
  const people = new Set(query.personIds);
  const engagements = query.engagementIds && new Set(query.engagementIds);
  return (value) =>
    people.has(value.personId) && (!engagements || engagements.has(value.engagementId));
}

type Owner = { readonly personId: string; readonly engagementId: string };
/** The two identifiers are opaque; use their native keys, not a serialized tuple per fact. */
class OwnerIndex<T> {
  private readonly people = new Map<string, Map<string, T>>();
  private lastPerson?: string;
  private lastEngagement?: string;
  private lastValue?: T;
  get(owner: Owner): T | undefined {
    if (this.lastPerson === owner.personId && this.lastEngagement === owner.engagementId)
      return this.lastValue;
    const value = this.people.get(owner.personId)?.get(owner.engagementId);
    this.lastPerson = owner.personId;
    this.lastEngagement = owner.engagementId;
    this.lastValue = value;
    return value;
  }
  set(owner: Owner, value: T): void {
    let engagements = this.people.get(owner.personId);
    if (!engagements) {
      engagements = new Map();
      this.people.set(owner.personId, engagements);
    }
    engagements.set(owner.engagementId, value);
    this.lastPerson = owner.personId;
    this.lastEngagement = owner.engagementId;
    this.lastValue = value;
  }
  *values(): IterableIterator<T> {
    for (const engagements of this.people.values()) yield* engagements.values();
  }
}
function envelope(a: Interval, b: Interval): Interval {
  return { startMs: Math.min(a.startMs, b.startMs), endMs: Math.max(a.endMs, b.endMs) };
}
interface DatedArrangement {
  readonly arrangement: WorkArrangement;
  readonly range: Interval;
  readonly policy?: WorkTimePolicy;
}
interface EngagementContext {
  readonly context: Interval;
  readonly policyIssues: readonly WorkIssue[];
}
export interface AccountingContextPlan {
  readonly query: WorkQuery;
  readonly window: Interval;
  readonly engagements: OwnerIndex<EngagementContext>;
  readonly dates: AccountingDates;
}
interface ContextInput {
  readonly query: WorkQuery;
  readonly arrangements: readonly WorkArrangement[];
  readonly policies: readonly WorkTimePolicy[];
}
const DEFAULT_WEEK: OvertimePeriod = { kind: 'week' };
function countingPeriod(policy: WorkTimePolicy | undefined): OvertimePeriod | undefined {
  return policy?.periodOvertime ? (policy.periodOvertime.period ?? DEFAULT_WEEK) : undefined;
}
function countingWindow(atMs: number, row: DatedArrangement, dates: AccountingDates): Interval {
  return dates.expand(
    { startMs: atMs, endMs: atMs + 1 },
    row.arrangement.timeZone,
    row.policy!.weekStartsOn,
    countingPeriod(row.policy),
  );
}
/** A longer-period rule must not silently change or reset within its own bucket. */
function transitionWindow(
  old: DatedArrangement,
  next: DatedArrangement,
  dates: AccountingDates,
): Interval | undefined {
  if (!Number.isFinite(old.range.endMs)) return;
  const a = old.arrangement,
    b = next.arrangement;
  if (
    a.timeZone === b.timeZone &&
    a.calendarId === b.calendarId &&
    periodRuleKey(old.policy) === periodRuleKey(next.policy)
  )
    return;
  const oldPeriod = countingPeriod(old.policy)
    ? countingWindow(old.range.endMs - 1, old, dates)
    : undefined;
  const nextPeriod = countingPeriod(next.policy)
    ? countingWindow(next.range.startMs, next, dates)
    : undefined;
  if (
    !(oldPeriod && overlaps(oldPeriod, next.range)) &&
    !(nextPeriod && overlaps(nextPeriod, old.range))
  )
    return;
  return oldPeriod && nextPeriod ? envelope(oldPeriod, nextPeriod) : (oldPeriod ?? nextPeriod);
}

function derivedWindow(
  row: DatedArrangement,
  period: Interval,
  dates: AccountingDates,
): Interval | undefined {
  let result: Interval | undefined;
  for (const rule of row.policy?.derivedTimeCodes ?? []) {
    if (!(rule.afterMinutes && rule.afterMinutes > 0)) continue;
    const bucket = rule.period;
    const range = dates.expand(
      period,
      row.arrangement.timeZone,
      row.policy!.weekStartsOn,
      bucket?.kind === 'day' ? undefined : bucket,
    );
    result = result ? envelope(result, range) : range;
  }
  return result;
}
function derivedTransition(
  old: DatedArrangement,
  next: DatedArrangement,
  dates: AccountingDates,
): Interval | undefined {
  if (!Number.isFinite(old.range.endMs)) return;
  if (!old.policy?.derivedTimeCodes?.length && !next.policy?.derivedTimeCodes?.length) return;
  if (
    old.arrangement.timeZone === next.arrangement.timeZone &&
    old.arrangement.calendarId === next.arrangement.calendarId &&
    derivedKey(old.policy) === derivedKey(next.policy)
  )
    return;
  const a = derivedWindow(old, { startMs: old.range.endMs - 1, endMs: old.range.endMs }, dates);
  const b = derivedWindow(
    next,
    { startMs: next.range.startMs, endMs: next.range.startMs + 1 },
    dates,
  );
  if (!(a && overlaps(a, next.range)) && !(b && overlaps(b, old.range))) return;
  return a && b ? envelope(a, b) : (a ?? b);
}
/** Resolve each engagement independently; only the database fetch uses their union envelope. */
export function prepareAccountingContext(input: ContextInput): AccountingContextPlan {
  const { query } = input;
  assertInterval(query);
  const dates = new AccountingDates(query);
  const selected = selector(query);
  const policies = new Map<string, WorkTimePolicy>();
  for (const policy of input.policies) {
    validateOvertimePeriod(policy.periodOvertime?.period);
    if (policy.derivedTimeCodes?.length) compileDerived(policy);
    policies.set(policy.id, policy);
  }
  const byOwner = new OwnerIndex<DatedArrangement[]>();
  for (const arrangement of input.arrangements) {
    if (!selected(arrangement)) continue;
    const range = arrangementRange(arrangement, dates);
    if (range.startMs >= range.endMs) continue;
    let rows = byOwner.get(arrangement);
    if (!rows) {
      rows = [];
      byOwner.set(arrangement, rows);
    }
    rows.push({
      arrangement,
      range,
      policy: arrangement.policyId === undefined ? undefined : policies.get(arrangement.policyId),
    });
  }
  const engagements = new OwnerIndex<EngagementContext>();
  let window: Interval = { startMs: query.startMs, endMs: query.endMs };
  for (const rows of byOwner.values()) {
    let context: Interval = { startMs: query.startMs, endMs: query.endMs };
    let tagContext = context;
    for (const row of rows) {
      if (!row.policy?.derivedTimeCodes?.length) continue;
      const relevant = overlap(query, row.range);
      if (!relevant) continue;
      const window = derivedWindow(row, relevant, dates);
      if (window) tagContext = envelope(tagContext, window);
    }
    // Report-derived labels only depend on primary classification, not on
    // other derived labels. Expand primary buckets once over this envelope.
    for (const row of rows) {
      const { arrangement, range, policy } = row;
      const period = countingPeriod(policy);
      const candidate = period
        ? dates.expand(tagContext, arrangement.timeZone, policy!.weekStartsOn, period)
        : tagContext;
      const relevant = overlap(candidate, range);
      if (!relevant) continue;
      context = envelope(
        context,
        dates.expand(relevant, arrangement.timeZone, policy?.weekStartsOn ?? 1, period),
      );
    }
    context = envelope(context, tagContext);
    // Check original effective boundaries, not clipped calendar segments.
    // This also finds a predecessor outside the new policy's counting week.
    rows.sort(
      (a, b) =>
        a.range.startMs - b.range.startMs || compareText(a.arrangement.id, b.arrangement.id),
    );
    const seed = context;
    const policyIssues: WorkIssue[] = [];
    for (let i = 1; i < rows.length; i++) {
      const old = rows[i - 1]!,
        next = rows[i]!;
      const conflict = transitionWindow(old, next, dates);
      const tags = derivedTransition(old, next, dates);
      const addConflict = (
        range: Interval | undefined,
        code: WorkIssueCode,
        message: string,
        relevant: Interval,
      ) => {
        if (!range || !overlaps(range, relevant)) return;
        context = envelope(context, range);
        const ids = new Set([
          old.arrangement.id,
          next.arrangement.id,
          ...(old.policy ? [old.policy.id] : []),
          ...(next.policy ? [next.policy.id] : []),
        ]);
        policyIssues.push({
          code,
          severity: 'blocking',
          message,
          personId: next.arrangement.personId,
          engagementId: next.arrangement.engagementId,
          sourceIds: [...ids].sort(compareText),
          interval: range,
        });
      };
      addConflict(
        conflict,
        'period-policy-conflict',
        'A longer-period overtime rule, counting boundary, time zone or calendar changes within a counting period.',
        seed,
      );
      addConflict(
        tags,
        'derived-policy-conflict',
        'A cumulative derived time code, time zone or calendar changes within its counting period.',
        tagContext,
      );
    }
    engagements.set(rows[0]!.arrangement, { context, policyIssues });
    window = envelope(window, context);
  }
  return { query, window, engagements, dates };
}

function contextFor(plan: AccountingContextPlan, value: Owner): Interval {
  return plan.engagements.get(value)?.context ?? plan.query;
}

/** Date-based exceptions require the complete planned work in their own period,
 * not additional attendance, or other engagements' evidence. */
export function assignmentContext(
  plan: AccountingContextPlan,
  exceptions: readonly WorkException[],
): Interval {
  let window = plan.window;
  const selected = selector(plan.query);
  for (const exception of exceptions) {
    if (!selected(exception) || exception.state !== 'approved' || exception.period.kind !== 'dates')
      continue;
    const range = exceptionRange(exception, plan.dates);
    if (overlaps(range, contextFor(plan, exception))) window = envelope(window, range);
  }
  return window;
}

/**
 * Determine the complete fact-fetch envelope for the pure calculation API.
 * First call with arrangements and policies, fetch overlapping exceptions,
 * then call again with those exceptions to extend planned-work coverage
 * for date-based leave/absence. Attendance needs only the accounting context.
 * The requested report remains unchanged; this returns physical read bounds.
 */
export function requiredContext(
  input: ContextInput & { readonly exceptions?: readonly WorkException[] },
): Interval {
  return assignmentContext(prepareAccountingContext(input), input.exceptions ?? []);
}

/** Canonical roster-attributed records use the authored day; otherwise use their physical start. */
export function recordAttributedTo(
  record: WorkRecord,
  query: Interval,
  dates?: AccountingDates,
): boolean {
  if (record.rosterDate === undefined)
    return record.startMs >= query.startMs && record.startMs < query.endMs;
  const zone = record.timeZone ?? 'UTC';
  return dates
    ? dates.rosterDayMatches(record.rosterDate, zone)
    : overlaps(localDayInterval(record.rosterDate, zone), query);
}

/** Select the exact fact set that can affect quantities, discrepancies or provenance. */
export function collectGroups(
  facts: WorkFacts,
  query: WorkQuery,
  plan: AccountingContextPlan,
  perEngagement = false,
  includeReferences = true,
): {
  readonly groups: readonly FactGroup[];
  readonly inputs: readonly InputReference[];
} {
  const selected = selector(query);
  const groups = new OwnerIndex<FactGroup>();
  const references = includeReferences
    ? new Map<FactTable, Map<string, InputReference>>()
    : undefined;
  const recordedEvents = new Set<string>();
  const contextEventIds = new Set<string>();
  for (const event of facts.events) {
    if (!selected(event)) continue;
    const context = contextFor(plan, event);
    if (event.atMs >= context.startMs && event.atMs < context.endMs) contextEventIds.add(event.id);
  }
  const groupFor = (value: Owner): FactGroup => {
    let group = groups.get(value);
    if (!group) {
      const engagement = plan.engagements.get(value);
      group = {
        personId: value.personId,
        engagementId: value.engagementId,
        context: engagement?.context ?? query,
        policyIssues: engagement?.policyIssues ?? [],
        leaveRanges: [],
        inputs: [],
        arrangements: [],
        assignments: [],
        records: [],
        events: [],
        exceptions: [],
      };
      groups.set(value, group);
    }
    return group;
  };
  function observeZone(group: FactGroup, zone: string | undefined): void {
    if (zone === undefined || group.commonZone === null) return;
    if (group.commonZone === undefined) group.commonZone = zone;
    else if (group.commonZone !== zone) group.commonZone = null;
  }
  const reference = (table: FactTable, value: Entity, group?: FactGroup): void => {
    if (!includeReferences) return;
    const ref = { table, id: value.id, revision: value.revision };
    if (perEngagement) group?.inputs.push(ref);
    else {
      let rows = references!.get(table);
      if (!rows) {
        rows = new Map();
        references!.set(table, rows);
      }
      rows.set(value.id, ref);
    }
  };
  for (const arrangement of facts.arrangements) {
    if (
      !selected(arrangement) ||
      !overlaps(contextFor(plan, arrangement), arrangementRange(arrangement, plan.dates))
    )
      continue;
    const group = groupFor(arrangement);
    group.arrangements.push(arrangement);
    observeZone(group, arrangement.timeZone);
    reference('arrangements', arrangement, group);
  }
  for (const exception of facts.exceptions) {
    if (!selected(exception) || exception.state !== 'approved') continue;
    const range = exceptionRange(exception, plan.dates);
    if (!overlaps(range, contextFor(plan, exception))) continue;
    const group = groupFor(exception);
    group.exceptions.push(exception);
    if (exception.period.kind === 'dates') group.leaveRanges.push(range);
    reference('exceptions', exception, group);
  }
  for (const group of groups.values()) {
    if (group.leaveRanges.length < 2) continue;
    const merged = unionIntervals(group.leaveRanges);
    group.leaveRanges.length = 0;
    for (const interval of merged) group.leaveRanges.push(interval);
  }
  for (const assignment of facts.assignments) {
    if (!selected(assignment) || assignment.state !== 'published') continue;
    const existing = groups.get(assignment);
    const context = existing?.context ?? contextFor(plan, assignment);
    if (
      !overlaps(assignment, context) &&
      !plan.dates.rosterDayMatches(assignment.rosterDate, assignment.timeZone) &&
      !(
        assignment.kind === 'active' &&
        existing &&
        intersectSortedIntervals(existing.leaveRanges, assignment).length
      )
    )
      continue;
    const group = existing ?? groupFor(assignment);
    group.assignments.push(assignment);
    observeZone(group, assignment.timeZone);
    reference('assignments', assignment, group);
  }
  for (const record of facts.records) {
    if (!selected(record)) continue;
    const existing = groups.get(record);
    const context = existing?.context ?? contextFor(plan, record);
    const contributesTime =
      record.state === 'current' &&
      record.startMs < context.endMs &&
      (record.endMs === null || record.endMs > context.startMs);
    const ownsEvent = record.evidence.eventIds?.some((id) => contextEventIds.has(id)) ?? false;
    const contributesDuty =
      !contributesTime &&
      !ownsEvent &&
      record.state === 'current' &&
      record.endMs !== null &&
      recordAttributedTo(record, query, plan.dates);
    if (!contributesTime && !ownsEvent && !contributesDuty) continue;
    const group = existing ?? groupFor(record);
    group.records.push(record);
    observeZone(group, record.timeZone);
    reference('records', record, group);
    for (const eventId of record.evidence.eventIds ?? []) recordedEvents.add(eventId);
  }
  for (const event of facts.events) {
    if (!selected(event)) continue;
    if (!recordedEvents.has(event.id) && !contextEventIds.has(event.id)) continue;
    const group = groupFor(event);
    group.events.push(event);
    reference('events', event, group);
  }
  const policies = new Map<string, WorkTimePolicy>();
  const calendars = new Map<string, WorkFacts['calendars'][number]>();
  if (includeReferences) {
    for (const policy of facts.policies) policies.set(policy.id, policy);
    for (const calendar of facts.calendars) calendars.set(calendar.id, calendar);
  }
  const result = [...groups.values()].sort(
    (a, b) => compareText(a.personId, b.personId) || compareText(a.engagementId, b.engagementId),
  );
  for (const group of result) {
    if (includeReferences) {
      const groupPolicies = new Set<string>(),
        groupCalendars = new Set<string>();
      for (const arrangement of group.arrangements) {
        if (arrangement.policyId !== undefined) groupPolicies.add(arrangement.policyId);
        if (arrangement.calendarId !== undefined) groupCalendars.add(arrangement.calendarId);
      }
      for (const id of groupPolicies) {
        const policy = policies.get(id);
        if (policy) reference('policies', policy, group);
      }
      for (const id of groupCalendars) {
        const calendar = calendars.get(id);
        if (calendar) reference('calendars', calendar, group);
      }
    }
    if (perEngagement)
      group.inputs.sort((a, b) => compareText(a.table, b.table) || compareText(a.id, b.id));
    group.arrangements.sort(
      (a, b) => compareText(a.effectiveFrom, b.effectiveFrom) || compareText(a.id, b.id),
    );
    if (includeReferences) {
      group.assignments.sort((a, b) => a.startMs - b.startMs || compareText(a.id, b.id));
      group.records.sort((a, b) => a.startMs - b.startMs || compareText(a.id, b.id));
      group.events.sort((a, b) => a.atMs - b.atMs || compareText(a.id, b.id));
      group.exceptions.sort((a, b) => compareText(a.id, b.id));
    }
  }
  const inputs: InputReference[] = [];
  if (references)
    for (const rows of references.values())
      for (const reference of rows.values()) inputs.push(reference);
  if (inputs.length > 1)
    inputs.sort((a, b) => compareText(a.table, b.table) || compareText(a.id, b.id));
  return { groups: result, inputs };
}

/**
 * Exact dependency identity, deliberately not a lossy digest. Recalculate the
 * relevant fact set to detect late insertions as well as changed revisions.
 */
export function calculationInputKey(result: WorkCalculation): string {
  const inputs = [...result.inputs];
  inputs.sort((a, b) => compareText(a.table, b.table) || compareText(a.id, b.id));
  const revisions: [FactTable, string, number][] = [];
  for (const value of inputs) revisions.push([value.table, value.id, value.revision]);
  return JSON.stringify([
    'workforceonce-accounting-v1',
    [
      result.query.startMs,
      result.query.endMs,
      [...new Set(result.query.personIds)].sort(compareText),
      result.query.engagementIds
        ? [...new Set(result.query.engagementIds)].sort(compareText)
        : null,
    ],
    [result.context.startMs, result.context.endMs],
    revisions,
  ]);
}
