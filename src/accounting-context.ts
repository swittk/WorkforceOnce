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
  WorkQuery,
  WorkRecord,
  WorkTimePolicy,
} from './model.js';
import { assertInterval, overlaps } from './intervals.js';
import { expandCalculationContext, localDayInterval } from './time.js';
import { overlap } from './accounting-sweep.js';

export interface FactGroup {
  readonly personId: string;
  readonly engagementId: string;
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
    startMs: localDayInterval(arrangement.effectiveFrom, arrangement.timeZone).startMs,
    endMs: arrangement.effectiveTo
      ? localDayInterval(arrangement.effectiveTo, arrangement.timeZone).startMs
      : Infinity,
  };
}

export function exceptionRange(exception: WorkException): Interval {
  const period = exception.period;
  return period.kind === 'interval'
    ? period
    : {
        startMs: localDayInterval(period.startDate, period.timeZone).startMs,
        endMs: localDayInterval(period.endDate, period.timeZone).startMs,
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

/**
 * Fetch this complete interval before calculating. Weekly arrangements can affect
 * any report touching their counting week, including a report after they end.
 * Every candidate is seeded from the original query; expansion never recurses.
 */
export function requiredContext(input: {
  readonly query: WorkQuery;
  readonly arrangements: readonly WorkArrangement[];
  readonly policies: readonly WorkTimePolicy[];
}): Interval {
  const { query } = input;
  assertInterval(query);
  const selected = selector(query);
  const policies = new Map<string, WorkTimePolicy>();
  for (const policy of input.policies) policies.set(policy.id, policy);
  let startMs = query.startMs;
  let endMs = query.endMs;
  for (const arrangement of input.arrangements) {
    if (!selected(arrangement)) continue;
    const policy = policies.get(arrangement.policyId);
    const weekly = policy?.weeklyThresholdMinutes !== undefined;
    const candidate = weekly
      ? expandCalculationContext({
          period: query,
          timeZone: arrangement.timeZone,
          weekStartsOn: policy!.weekStartsOn,
          weekly: true,
        })
      : query;
    const relevant = overlap(candidate, arrangementRange(arrangement));
    if (!relevant) continue;
    const expanded = expandCalculationContext({
      period: relevant,
      timeZone: arrangement.timeZone,
      weekStartsOn: policy?.weekStartsOn ?? 1,
      weekly,
    });
    startMs = Math.min(startMs, expanded.startMs);
    endMs = Math.max(endMs, expanded.endMs);
  }
  return { startMs, endMs };
}

/** Select the exact fact set that can affect quantities, discrepancies or provenance. */
export function collectGroups(
  facts: WorkFacts,
  query: WorkQuery,
  context: Interval,
): {
  readonly groups: readonly FactGroup[];
  readonly inputs: readonly InputReference[];
} {
  const selected = selector(query);
  const groups = new Map<string, FactGroup>();
  const references = new Map<string, InputReference>();
  const usedPolicies = new Set<string>();
  const usedCalendars = new Set<string>();
  const recordedEvents = new Set<string>();
  const contextEventIds = new Set<string>();
  for (const event of facts.events) {
    if (selected(event) && event.atMs >= context.startMs && event.atMs < context.endMs) {
      contextEventIds.add(event.id);
    }
  }
  const groupFor = (value: { personId: string; engagementId: string }): FactGroup => {
    const key = JSON.stringify([value.personId, value.engagementId]);
    let group = groups.get(key);
    if (!group) {
      group = {
        personId: value.personId,
        engagementId: value.engagementId,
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
  const reference = (table: FactTable, value: Entity): void => {
    references.set(JSON.stringify([table, value.id]), {
      table,
      id: value.id,
      revision: value.revision,
    });
  };
  for (const arrangement of facts.arrangements) {
    if (!selected(arrangement) || !overlaps(context, arrangementRange(arrangement))) continue;
    groupFor(arrangement).arrangements.push(arrangement);
    usedPolicies.add(arrangement.policyId);
    usedCalendars.add(arrangement.calendarId);
    reference('arrangements', arrangement);
  }
  for (const assignment of facts.assignments) {
    if (!selected(assignment) || assignment.state !== 'published') continue;
    if (
      !overlaps(assignment, context) &&
      !overlaps(localDayInterval(assignment.rosterDate, assignment.timeZone), query)
    )
      continue;
    groupFor(assignment).assignments.push(assignment);
    reference('assignments', assignment);
  }
  for (const record of facts.records) {
    if (!selected(record)) continue;
    const contributesTime =
      record.state === 'current' &&
      record.startMs < context.endMs &&
      (record.endMs === null || record.endMs > context.startMs);
    const ownsEvent = record.evidence.eventIds?.some((id) => contextEventIds.has(id)) ?? false;
    if (!contributesTime && !ownsEvent) continue;
    groupFor(record).records.push(record);
    reference('records', record);
    for (const eventId of record.evidence.eventIds ?? []) recordedEvents.add(eventId);
  }
  for (const event of facts.events) {
    if (
      !selected(event) ||
      (!recordedEvents.has(event.id) &&
        !(event.atMs >= context.startMs && event.atMs < context.endMs))
    )
      continue;
    groupFor(event).events.push(event);
    reference('events', event);
  }
  for (const exception of facts.exceptions) {
    if (
      !selected(exception) ||
      exception.state !== 'approved' ||
      !overlaps(exceptionRange(exception), context)
    )
      continue;
    groupFor(exception).exceptions.push(exception);
    reference('exceptions', exception);
  }
  for (const policy of facts.policies)
    if (usedPolicies.has(policy.id)) reference('policies', policy);
  for (const calendar of facts.calendars)
    if (usedCalendars.has(calendar.id)) reference('calendars', calendar);
  const result = [...groups.values()].sort(
    (a, b) => compareText(a.personId, b.personId) || compareText(a.engagementId, b.engagementId),
  );
  for (const group of result) {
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
