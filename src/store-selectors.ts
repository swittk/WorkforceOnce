import type { SourceRef, Table, Tables } from './model.js';
import type { StoreQuery } from './storage.js';
import { startOfLocalDate } from './time.js';

type Value = Tables[Table];
export const sourceKey = (source: SourceRef) => JSON.stringify([source.system, source.id]);
export function sourceOf(value: Value): SourceRef | undefined {
  if ('source' in value) return value.source;
  if ('evidence' in value) return value.evidence.source;
  return undefined;
}
export function eventIdsOf(value: Value): readonly string[] {
  return 'evidence' in value ? (value.evidence.eventIds ?? []) : [];
}
export function occurrenceOf(value: Value): string | undefined {
  return 'occurrenceKey' in value && value.occurrenceKey !== undefined
    ? JSON.stringify([value.patternId, value.occurrenceKey])
    : undefined;
}
export function prepareSelector(query: StoreQuery) {
  const ids = query.ids && new Set(query.ids);
  const people = query.personIds && new Set(query.personIds);
  const engagements = query.engagementIds && new Set(query.engagementIds);
  const events = query.eventIds && new Set(query.eventIds);
  const duties = query.dutyIds && new Set(query.dutyIds);
  const assignments = query.assignmentIds && new Set(query.assignmentIds);
  const source = query.source && sourceKey(query.source);
  const sources = query.sources === undefined ? undefined : new Set<string>();
  if (sources) for (const item of query.sources!) sources.add(sourceKey(item));
  const activities = query.activityIds && new Set(query.activityIds);
  const locations = query.locationIds && new Set(query.locationIds);
  const states = query.states && new Set(query.states);
  const matches = (value: Value): boolean => {
    if (query.afterId !== undefined && value.id <= query.afterId) return false;
    if (ids && !ids.has(value.id)) return false;
    if (people && (!('personId' in value) || !people.has(value.personId))) return false;
    if (engagements && (!('engagementId' in value) || !engagements.has(value.engagementId)))
      return false;
    if (source !== undefined || sources) {
      const actual = sourceOf(value);
      if (!actual) return false;
      const key = sourceKey(actual);
      if ((source !== undefined && key !== source) || (sources && !sources.has(key))) return false;
    }
    if (
      activities &&
      (!('activityId' in value) ||
        value.activityId === undefined ||
        !activities.has(value.activityId))
    )
      return false;
    if (
      locations &&
      (!('locationId' in value) ||
        value.locationId === undefined ||
        !locations.has(value.locationId))
    )
      return false;
    if (states && (!('state' in value) || !states.has(value.state))) return false;
    if (
      query.rosterDateRange &&
      (!('rosterDate' in value) ||
        !value.rosterDate ||
        value.rosterDate < query.rosterDateRange.startDate ||
        value.rosterDate >= query.rosterDateRange.endDate)
    )
      return false;
    if (duties && (!('dutyId' in value) || value.dutyId === undefined || !duties.has(value.dutyId)))
      return false;
    if (
      assignments &&
      (!('assignmentId' in value) ||
        value.assignmentId === undefined ||
        !assignments.has(value.assignmentId))
    )
      return false;
    if (events) {
      let found = false;
      for (const id of eventIdsOf(value))
        if (events.has(id)) {
          found = true;
          break;
        }
      if (!found) return false;
    }
    if (
      query.patternId !== undefined &&
      (!('patternId' in value) || value.patternId !== query.patternId)
    )
      return false;
    if (query.overlap) {
      const { startMs, endMs } = query.overlap;
      if ('startMs' in value)
        return value.startMs < endMs && (value.endMs === null || value.endMs > startMs);
      if ('atMs' in value) return value.atMs >= startMs && value.atMs < endMs;
      if ('period' in value) {
        const p = value.period;
        const a = p.kind === 'interval' ? p.startMs : startOfLocalDate(p.startDate, p.timeZone);
        const b = p.kind === 'interval' ? p.endMs : startOfLocalDate(p.endDate, p.timeZone);
        return a < b && a < endMs && b > startMs;
      }
      if ('snapshot' in value)
        return value.snapshot.query.startMs < endMs && value.snapshot.query.endMs > startMs;
    }
    return true;
  };
  return {
    ids,
    people,
    events,
    duties,
    assignments,
    source,
    sources,
    activities,
    locations,
    states,
    matches,
  };
}
