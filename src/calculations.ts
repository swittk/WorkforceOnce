import { calculatePreparedWork, calculationInputKey } from './accounting.js';
import { prepareAccountingContext, assignmentContext } from './accounting-context.js';
import type { Entity, WorkCalculation, WorkFacts, WorkQuery } from './model.js';
import type { Session, Runner } from './session.js';
import { addLocalDays, localDateAt } from './time.js';
import { assertInterval, assertText } from './validation.js';
function merge<T extends Entity>(...groups: readonly (readonly T[])[]): T[] {
  const rows = new Map<string, T>();
  for (const group of groups) for (const row of group) rows.set(row.id, row);
  return [...rows.values()];
}
/** Load the complete relevant fact set once, merging physical, roster and linked-evidence reads. */
export async function loadWork(session: Session, query: WorkQuery) {
  assertInterval(query);
  for (const id of query.personIds) assertText(id, 'personId');
  const selector = { personIds: query.personIds, engagementIds: query.engagementIds };
  const arrangements = await session.find('arrangements', selector);
  const policyIds = new Set<string>();
  const calendarIds = new Set<string>();
  for (const row of arrangements) {
    if (row.policyId !== undefined) policyIds.add(row.policyId);
    if (row.calendarId !== undefined) calendarIds.add(row.calendarId);
  }
  const { policies, calendars } = await session.findBatch({
    policies: { table: 'policies', ids: [...policyIds] },
    calendars: { table: 'calendars', ids: [...calendarIds] },
  } as const);
  const plan = prepareAccountingContext({ query, arrangements, policies });
  const context = plan.window;
  const exceptions = await session.find('exceptions', { ...selector, overlap: context });
  const complete = assignmentContext(plan, exceptions);
  // Roster dates can differ from physical dates; fetch both bounded selectors.
  const rosterDateRange = {
    startDate: addLocalDays(localDateAt(query.startMs, 'UTC'), -1),
    endDate: addLocalDays(localDateAt(query.endMs - 1, 'UTC'), 2),
  };
  const {
    physicalAssignments,
    rosterAssignments,
    physicalRecords,
    rosterRecords,
    eventsInContext,
  } = await session.findBatch({
    physicalAssignments: { table: 'assignments', ...selector, overlap: complete },
    rosterAssignments: { table: 'assignments', ...selector, rosterDateRange },
    physicalRecords: { table: 'records', ...selector, overlap: context },
    rosterRecords: { table: 'records', ...selector, rosterDateRange },
    eventsInContext: { table: 'events', ...selector, overlap: context },
  } as const);
  const assignments = merge(physicalAssignments, rosterAssignments);
  const contextEventIds: string[] = [];
  for (const event of eventsInContext) contextEventIds.push(event.id);
  const eventOwners = contextEventIds.length
    ? await session.find('records', {
        eventIds: contextEventIds,
        ...selector,
      })
    : [];
  const records = merge(physicalRecords, rosterRecords, eventOwners);
  const eventIds = new Set<string>();
  for (const record of records) for (const id of record.evidence.eventIds ?? []) eventIds.add(id);
  const linkedEvents = eventIds.size
    ? await session.find('events', { ...selector, ids: [...eventIds] })
    : [];
  const events = merge(eventsInContext, linkedEvents);
  // Templates/catalogue definitions do not alter already recorded physical facts.
  const facts: WorkFacts = {
    activities: [],
    patterns: [],
    calendars,
    policies,
    arrangements,
    assignments,
    events,
    records,
    exceptions,
  };
  return { facts, plan, complete };
}
/** Shared stored-fact calculation path. Quantity-only callers omit unused output and provenance. */
export async function calculateFromStore(
  session: Session,
  query: WorkQuery,
  entries = true,
  quantitiesOnly = false,
): Promise<WorkCalculation> {
  const { facts, plan, complete } = await loadWork(session, query);
  return calculatePreparedWork(facts, plan, complete, entries, quantitiesOnly);
}
/** Read-only working-time calculation and reporting. */
export function timeResource(runner: Runner) {
  return {
    /**
     * Calculate detailed time entries, engagement and person summaries, discrepancies and exact
     * input references. Uses complete relevant local days and counting periods before report clipping.
     */
    calculate(query: WorkQuery) {
      return calculateFromStore(runner.session(), query);
    },
    /**
     * Return quantities per person and engagement, without constructing detailed entries, issues or
     * input references. Use calculate for review or discrepancy workflows.
     */
    async summarize(query: WorkQuery) {
      return (await calculateFromStore(runner.session(), query, false, true)).summaries;
    },
    /**
     * Return elapsed physical time per person across selected engagements, counting overlapping
     * active work only once. Does not aggregate contractual overtime or credit.
     */
    async summarizePeople(query: WorkQuery) {
      return (await calculateFromStore(runner.session(), query, false, true)).personSummaries;
    },
    /**
     * Return classified physical intervals with source, activity, location and policy attribution.
     * The full calculate method also returns summary and issue information.
     */
    async entries(query: WorkQuery) {
      return (await calculateFromStore(runner.session(), query)).entries;
    },
  };
}
export { calculationInputKey };

/** Read-only working-time calculation and reporting. */
export type TimeResource = ReturnType<typeof timeResource>;
