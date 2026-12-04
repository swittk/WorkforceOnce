import { calculatePreparedWork, calculationInputKey } from './accounting.js';
import { prepareAccountingContext, assignmentContext } from './accounting-context.js';
import type { Entity, WorkCalculation, WorkFacts, WorkQuery } from './model.js';
import type { Session, Runner } from './session.js';
import { addLocalDays, localDateAt } from './time.js';
import { assertInterval, assertText } from './validation.js';
function merge<T extends Entity>(first: readonly T[], second: readonly T[]): T[] {
  const rows = new Map<string, T>();
  for (const row of first) rows.set(row.id, row);
  for (const row of second) rows.set(row.id, row);
  return [...rows.values()];
}
export async function calculateFromStore(
  session: Session,
  query: WorkQuery,
): Promise<WorkCalculation> {
  assertInterval(query);
  for (const id of query.personIds) assertText(id, 'personId');
  const selector = { personIds: query.personIds, engagementIds: query.engagementIds };
  const arrangements = await session.find('arrangements', selector);
  const policyIds = new Set<string>();
  const calendarIds = new Set<string>();
  for (const row of arrangements) {
    policyIds.add(row.policyId);
    calendarIds.add(row.calendarId);
  }
  const policies = await session.find('policies', { ids: [...policyIds] });
  const calendars = await session.find('calendars', { ids: [...calendarIds] });
  const plan = prepareAccountingContext({ query, arrangements, policies });
  const context = plan.window;
  const exceptions = await session.find('exceptions', { ...selector, overlap: context });
  const complete = assignmentContext(plan, exceptions);
  const physicalAssignments = await session.find('assignments', { ...selector, overlap: complete });
  // Include roster-date attribution even when a segment starts on a later physical day.
  // One UTC day either side covers every IANA local date; the engine applies exact zones.
  const rosterAssignments = await session.find('assignments', {
    ...selector,
    rosterDateRange: {
      startDate: addLocalDays(localDateAt(query.startMs, 'UTC'), -1),
      endDate: addLocalDays(localDateAt(query.endMs - 1, 'UTC'), 2),
    },
  });
  const assignments = merge(physicalAssignments, rosterAssignments);
  const physicalRecords = await session.find('records', { ...selector, overlap: context });
  const eventsInContext = await session.find('events', { ...selector, overlap: context });
  const contextEventIds: string[] = [];
  for (const event of eventsInContext) contextEventIds.push(event.id);
  const eventOwners = await session.find('records', {
    eventIds: contextEventIds,
    ...selector,
  });
  const records = merge(physicalRecords, eventOwners);
  const eventIds = new Set<string>();
  for (const record of records) for (const id of record.evidence.eventIds ?? []) eventIds.add(id);
  const linkedEvents = await session.find('events', { ...selector, ids: [...eventIds] });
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
  return calculatePreparedWork(facts, plan, complete);
}
export function timeResource(runner: Runner) {
  return {
    calculate(query: WorkQuery) {
      return calculateFromStore(runner.session(), query);
    },
    async summarize(query: WorkQuery) {
      return (await calculateFromStore(runner.session(), query)).summaries;
    },
    async entries(query: WorkQuery) {
      return (await calculateFromStore(runner.session(), query)).entries;
    },
  };
}
export { calculationInputKey };
