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
  WorkQuery,
  WorkRecord,
  WorkTimePolicy,
} from './model.js';
import { assertInterval, overlaps, unionIntervals } from './intervals.js';
import { expandCalculationContext, localDayInterval, startOfLocalDate } from './time.js';
import { intersectSortedIntervals, overlap } from './accounting-sweep.js';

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
}

export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function arrangementRange(arrangement: WorkArrangement): Interval {
  return {
    startMs: startOfLocalDate(arrangement.effectiveFrom, arrangement.timeZone),
    endMs: arrangement.effectiveTo
      ? startOfLocalDate(arrangement.effectiveTo, arrangement.timeZone)
      : Infinity,
  };
}

export function exceptionRange(exception: WorkException): Interval {
  const period = exception.period;
  return period.kind === 'interval'
    ? period
    : {
        startMs: startOfLocalDate(period.startDate, period.timeZone),
        endMs: startOfLocalDate(period.endDate, period.timeZone),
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
function ownerKey(value: Owner): string {
  return JSON.stringify([value.personId, value.engagementId]);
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
  readonly engagements: ReadonlyMap<string, EngagementContext>;
}
interface ContextInput {
  readonly query: WorkQuery;
  readonly arrangements: readonly WorkArrangement[];
  readonly policies: readonly WorkTimePolicy[];
}
function countingWeek(atMs: number, row: DatedArrangement): Interval {
  return expandCalculationContext({
    period: { startMs: atMs, endMs: atMs + 1 },
    timeZone: row.arrangement.timeZone,
    weekStartsOn: row.policy!.weekStartsOn,
    weekly: true,
  });
}
/** A transition is ambiguous only when either active weekly policy's counting
 * week contains time governed by the other arrangement. A gap alone is not a conflict. */
function transitionWindow(old: DatedArrangement, next: DatedArrangement): Interval | undefined {
  if (!Number.isFinite(old.range.endMs)) return;
  const a = old.arrangement,
    b = next.arrangement;
  if (
    a.timeZone === b.timeZone &&
    a.calendarId === b.calendarId &&
    old.policy?.weekStartsOn === next.policy?.weekStartsOn &&
    old.policy?.weeklyThresholdMinutes === next.policy?.weeklyThresholdMinutes
  )
    return;
  const oldWeek =
    old.policy?.weeklyThresholdMinutes === undefined
      ? undefined
      : countingWeek(old.range.endMs - 1, old);
  const newWeek =
    next.policy?.weeklyThresholdMinutes === undefined
      ? undefined
      : countingWeek(next.range.startMs, next);
  if (!(oldWeek && overlaps(oldWeek, next.range)) && !(newWeek && overlaps(newWeek, old.range)))
    return;
  return oldWeek && newWeek ? envelope(oldWeek, newWeek) : (oldWeek ?? newWeek);
}

/** Resolve each engagement independently; only the database fetch uses their union envelope. */
export function prepareAccountingContext(input: ContextInput): AccountingContextPlan {
  const { query } = input;
  assertInterval(query);
  const selected = selector(query);
  const policies = new Map<string, WorkTimePolicy>();
  for (const policy of input.policies) policies.set(policy.id, policy);
  const byOwner = new Map<string, DatedArrangement[]>();
  for (const arrangement of input.arrangements) {
    if (!selected(arrangement)) continue;
    const range = arrangementRange(arrangement);
    if (range.startMs >= range.endMs) continue;
    const key = ownerKey(arrangement);
    let rows = byOwner.get(key);
    if (!rows) {
      rows = [];
      byOwner.set(key, rows);
    }
    rows.push({
      arrangement,
      range,
      policy: arrangement.policyId === undefined ? undefined : policies.get(arrangement.policyId),
    });
  }
  const engagements = new Map<string, EngagementContext>();
  let window: Interval = { startMs: query.startMs, endMs: query.endMs };
  for (const [key, rows] of byOwner) {
    let context: Interval = { startMs: query.startMs, endMs: query.endMs };
    for (const row of rows) {
      const { arrangement, range, policy } = row;
      const weekly = policy?.weeklyThresholdMinutes !== undefined;
      const candidate = weekly
        ? expandCalculationContext({
            period: query,
            timeZone: arrangement.timeZone,
            weekStartsOn: policy!.weekStartsOn,
            weekly: true,
          })
        : query;
      const relevant = overlap(candidate, range);
      if (!relevant) continue;
      context = envelope(
        context,
        expandCalculationContext({
          period: relevant,
          timeZone: arrangement.timeZone,
          weekStartsOn: policy?.weekStartsOn ?? 1,
          weekly,
        }),
      );
    }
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
      const conflict = transitionWindow(old, next);
      if (!conflict || !overlaps(conflict, seed)) continue;
      context = envelope(context, conflict);
      const ids = new Set([
        old.arrangement.id,
        next.arrangement.id,
        ...(old.policy ? [old.policy.id] : []),
        ...(next.policy ? [next.policy.id] : []),
      ]);
      policyIssues.push({
        code: 'weekly-policy-conflict',
        severity: 'blocking',
        message:
          'A weekly threshold, week boundary, time zone or calendar changes inside a counting week.',
        personId: next.arrangement.personId,
        engagementId: next.arrangement.engagementId,
        sourceIds: [...ids].sort(compareText),
        interval: conflict,
      });
    }
    engagements.set(key, { context, policyIssues });
    window = envelope(window, context);
  }
  return { query, window, engagements };
}

function contextFor(plan: AccountingContextPlan, value: Owner): Interval {
  return plan.engagements.get(ownerKey(value))?.context ?? plan.query;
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
    const range = exceptionRange(exception);
    if (overlaps(range, contextFor(plan, exception))) window = envelope(window, range);
  }
  return window;
}

/** Complete fetch envelope. First resolve policy context, then pass approved
 * exceptions to include their full planned-work evidence. */
export function requiredContext(
  input: ContextInput & { readonly exceptions?: readonly WorkException[] },
): Interval {
  return assignmentContext(prepareAccountingContext(input), input.exceptions ?? []);
}

/** Canonical roster-attributed records use the authored day; otherwise use their physical start. */
export function recordAttributedTo(
  record: WorkRecord,
  query: Interval,
  day = localDayInterval,
): boolean {
  if (record.rosterDate === undefined)
    return record.startMs >= query.startMs && record.startMs < query.endMs;
  return overlaps(day(record.rosterDate, record.timeZone ?? 'UTC'), query);
}

/** Select the exact fact set that can affect quantities, discrepancies or provenance. */
export function collectGroups(
  facts: WorkFacts,
  query: WorkQuery,
  plan: AccountingContextPlan,
  perEngagement = false,
): {
  readonly groups: readonly FactGroup[];
  readonly inputs: readonly InputReference[];
} {
  const selected = selector(query);
  const groups = new Map<string, FactGroup>();
  const references = new Map<string, InputReference>();
  const recordedEvents = new Set<string>();
  const contextEventIds = new Set<string>();
  for (const event of facts.events) {
    if (!selected(event)) continue;
    const context = contextFor(plan, event);
    if (event.atMs >= context.startMs && event.atMs < context.endMs) contextEventIds.add(event.id);
  }
  const groupFor = (value: { personId: string; engagementId: string }): FactGroup => {
    const key = ownerKey(value);
    let group = groups.get(key);
    if (!group) {
      group = {
        personId: value.personId,
        engagementId: value.engagementId,
        context: contextFor(plan, value),
        policyIssues: plan.engagements.get(key)?.policyIssues ?? [],
        leaveRanges: [],
        inputs: [],
        arrangements: [],
        assignments: [],
        records: [],
        events: [],
        exceptions: [],
      };
      groups.set(key, group);
    }
    return group;
  };
  const reference = (table: FactTable, value: Entity, group?: FactGroup): void => {
    const ref = { table, id: value.id, revision: value.revision };
    if (perEngagement) group?.inputs.push(ref);
    else references.set(JSON.stringify([table, value.id]), ref);
  };
  for (const arrangement of facts.arrangements) {
    if (
      !selected(arrangement) ||
      !overlaps(contextFor(plan, arrangement), arrangementRange(arrangement))
    )
      continue;
    const group = groupFor(arrangement);
    group.arrangements.push(arrangement);
    reference('arrangements', arrangement, group);
  }
  for (const exception of facts.exceptions) {
    if (!selected(exception) || exception.state !== 'approved') continue;
    const range = exceptionRange(exception);
    if (!overlaps(range, contextFor(plan, exception))) continue;
    const group = groupFor(exception);
    group.exceptions.push(exception);
    if (exception.period.kind === 'dates') group.leaveRanges.push(range);
    reference('exceptions', exception, group);
  }
  for (const group of groups.values()) {
    const merged = unionIntervals(group.leaveRanges);
    group.leaveRanges.length = 0;
    for (const interval of merged) group.leaveRanges.push(interval);
  }
  for (const assignment of facts.assignments) {
    if (!selected(assignment) || assignment.state !== 'published') continue;
    const context = contextFor(plan, assignment);
    const existing = groups.get(ownerKey(assignment));
    if (
      !overlaps(assignment, context) &&
      !overlaps(localDayInterval(assignment.rosterDate, assignment.timeZone), query) &&
      !(
        assignment.kind === 'active' &&
        existing &&
        intersectSortedIntervals(existing.leaveRanges, assignment).length
      )
    )
      continue;
    const group = groupFor(assignment);
    group.assignments.push(assignment);
    reference('assignments', assignment, group);
  }
  for (const record of facts.records) {
    if (!selected(record)) continue;
    const context = contextFor(plan, record);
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
      recordAttributedTo(record, query);
    if (!contributesTime && !ownsEvent && !contributesDuty) continue;
    const group = groupFor(record);
    group.records.push(record);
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
  for (const policy of facts.policies) {
    policies.set(policy.id, policy);
  }
  const calendars = new Map<string, WorkFacts['calendars'][number]>();
  for (const calendar of facts.calendars) {
    calendars.set(calendar.id, calendar);
  }
  const result = [...groups.values()].sort(
    (a, b) => compareText(a.personId, b.personId) || compareText(a.engagementId, b.engagementId),
  );
  for (const group of result) {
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
    if (perEngagement)
      group.inputs.sort((a, b) => compareText(a.table, b.table) || compareText(a.id, b.id));
    group.arrangements.sort(
      (a, b) => compareText(a.effectiveFrom, b.effectiveFrom) || compareText(a.id, b.id),
    );
    group.assignments.sort((a, b) => a.startMs - b.startMs || compareText(a.id, b.id));
    group.records.sort((a, b) => a.startMs - b.startMs || compareText(a.id, b.id));
    group.events.sort((a, b) => a.atMs - b.atMs || compareText(a.id, b.id));
    group.exceptions.sort((a, b) => compareText(a.id, b.id));
  }
  return {
    groups: result,
    inputs: [...references.values()].sort(
      (a, b) => compareText(a.table, b.table) || compareText(a.id, b.id),
    ),
  };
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
