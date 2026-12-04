import { WorkforceError } from './errors.js';
import type { Entity, SourceRef, Table, Tables } from './model.js';
import type {
  CommandReceipt,
  HistoricalRevision,
  StoreCommit,
  StorePage,
  StoreQuery,
  StoreRead,
  WorkforceStore,
} from './storage.js';
import { startOfLocalDate } from './time.js';

type Value = Tables[Table];
interface TableState {
  rows: Map<string, Value>;
  people: Map<string, Set<string>>;
  sources: Map<string, string>;
  eventOwners: Map<string, string>;
  occurrences: Map<string, string>;
  patterns: Map<string, Set<string>>;
  history: Map<string, HistoricalRevision[]>;
}
interface ScopeState {
  generation: number;
  tables: Map<Table, TableState>;
  commands: Map<string, CommandReceipt>;
}
const sourceKey = (source: SourceRef) => JSON.stringify([source.system, source.id]);
function sourceOf(value: Value): SourceRef | undefined {
  if ('source' in value) return value.source;
  if ('evidence' in value) return value.evidence.source;
  return undefined;
}
function eventIdsOf(value: Value): readonly string[] {
  return 'evidence' in value ? (value.evidence.eventIds ?? []) : [];
}
function occurrenceOf(value: Value): string | undefined {
  return 'occurrenceKey' in value && value.occurrenceKey !== undefined
    ? JSON.stringify([value.patternId, value.occurrenceKey])
    : undefined;
}
function token(scopeId: string, scope: ScopeState): string {
  return JSON.stringify([scopeId, scope.generation]);
}
function prepareSelector(query: StoreQuery) {
  const ids = query.ids && new Set(query.ids);
  const people = query.personIds && new Set(query.personIds);
  const engagements = query.engagementIds && new Set(query.engagementIds);
  const events = query.eventIds && new Set(query.eventIds);
  const source = query.source && sourceKey(query.source);
  const matches = (value: Value): boolean => {
    if (query.afterId !== undefined && value.id <= query.afterId) return false;
    if (ids && !ids.has(value.id)) return false;
    if (people && (!('personId' in value) || !people.has(value.personId))) return false;
    if (engagements && (!('engagementId' in value) || !engagements.has(value.engagementId)))
      return false;
    if (source !== undefined) {
      const actual = sourceOf(value);
      if (!actual || sourceKey(actual) !== source) return false;
    }
    if (
      query.rosterDateRange &&
      (!('rosterDate' in value) ||
        !value.rosterDate ||
        value.rosterDate < query.rosterDateRange.startDate ||
        value.rosterDate >= query.rosterDateRange.endDate)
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
  return { ids, people, events, source, matches };
}
function addIndex(map: Map<string, Set<string>>, key: string, id: string): void {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(id);
}
function removeIndices(table: TableState, value: Value): void {
  if ('personId' in value) table.people.get(value.personId)?.delete(value.id);
  const source = sourceOf(value);
  if (source) table.sources.delete(sourceKey(source));
  for (const id of eventIdsOf(value)) table.eventOwners.delete(id);
  const occurrence = occurrenceOf(value);
  if (occurrence) table.occurrences.delete(occurrence);
  if ('patternId' in value && value.patternId !== undefined)
    table.patterns.get(value.patternId)?.delete(value.id);
}
function addIndices(table: TableState, value: Value): void {
  if ('personId' in value) addIndex(table.people, value.personId, value.id);
  const source = sourceOf(value);
  if (source) table.sources.set(sourceKey(source), value.id);
  for (const id of eventIdsOf(value)) table.eventOwners.set(id, value.id);
  const occurrence = occurrenceOf(value);
  if (occurrence) table.occurrences.set(occurrence, value.id);
  if ('patternId' in value && value.patternId !== undefined)
    addIndex(table.patterns, value.patternId, value.id);
}

/**
 * Executable reference adapter, isolated by scope and indexed by identity/person/source.
 * Overlap predicates filter the selected person buckets. Production providers use
 * native interval indexes for long histories; this adapter is intended for tests
 * and small embedded workloads. Methods have no await between read and publication.
 */
export function createMemoryStore(): WorkforceStore {
  const scopes = new Map<string, ScopeState>();
  function scopeFor(scopeId: string): ScopeState {
    let scope = scopes.get(scopeId);
    if (!scope) {
      scope = { generation: 0, tables: new Map(), commands: new Map() };
      scopes.set(scopeId, scope);
    }
    return scope;
  }
  function tableFor(scope: ScopeState, name: Table): TableState {
    let table = scope.tables.get(name);
    if (!table) {
      table = {
        rows: new Map(),
        people: new Map(),
        sources: new Map(),
        eventOwners: new Map(),
        occurrences: new Map(),
        patterns: new Map(),
        history: new Map(),
      };
      scope.tables.set(name, table);
    }
    return table;
  }
  return {
    async read(scopeId, queries, snapshotToken): Promise<StoreRead> {
      const scope = scopeFor(scopeId);
      const snapshot = token(scopeId, scope);
      if (snapshotToken !== undefined && snapshotToken !== snapshot) {
        throw new WorkforceError('SNAPSHOT_CONFLICT', 'The requested read snapshot has changed.');
      }
      const pages: Record<string, StorePage> = Object.create(null);
      for (const [name, query] of Object.entries(queries)) {
        const table = tableFor(scope, query.table);
        const limit = query.limit ?? 1000;
        if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000) {
          throw new WorkforceError('LIMIT_EXCEEDED', 'Read limit must be between 1 and 10000.');
        }
        const selector = prepareSelector(query);
        let ids: Iterable<string>;
        if (selector.ids) ids = selector.ids;
        else if (selector.source !== undefined) {
          const id = table.sources.get(selector.source);
          ids = id === undefined ? [] : [id];
        } else if (selector.events) {
          const selected = new Set<string>();
          for (const eventId of selector.events) {
            const id = table.eventOwners.get(eventId);
            if (id !== undefined) selected.add(id);
          }
          ids = selected;
        } else if (selector.people) {
          const selected = new Set<string>();
          for (const person of selector.people)
            for (const id of table.people.get(person) ?? []) selected.add(id);
          ids = selected;
        } else if (query.patternId !== undefined) ids = table.patterns.get(query.patternId) ?? [];
        else ids = table.rows.keys();
        const found: Entity[] = [];
        for (const id of ids) {
          const row = table.rows.get(id);
          if (row && selector.matches(row)) found.push(row);
        }
        found.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        const more = found.length > limit;
        const items = more ? found.slice(0, limit) : found;
        pages[name] = { items, ...(more ? { nextCursor: items[items.length - 1]!.id } : {}) };
      }
      return { snapshotToken: snapshot, pages };
    },
    async command(scopeId, commandId) {
      return scopeFor(scopeId).commands.get(commandId);
    },
    async commit(input: StoreCommit): Promise<CommandReceipt> {
      const scope = scopeFor(input.scopeId);
      const prior = scope.commands.get(input.audit.commandId);
      if (prior) {
        if (prior.payloadKey !== input.payloadKey)
          throw new WorkforceError(
            'IDEMPOTENCY_CONFLICT',
            'Command key was used with different input.',
          );
        return prior;
      }
      if (input.expectedSnapshot !== token(input.scopeId, scope)) {
        throw new WorkforceError(
          'SNAPSHOT_CONFLICT',
          'Facts changed before the command committed.',
        );
      }
      const changed = new Map<string, Value>();
      const removedUnique = new Set<string>();
      for (const change of input.changes) {
        const table = tableFor(scope, change.table);
        const key = JSON.stringify([change.table, change.value.id]);
        if (changed.has(key))
          throw new WorkforceError('INVALID_RECORD', 'A batch may change an entity only once.');
        changed.set(key, change.value);
        const old = table.rows.get(change.value.id);
        if ((old?.revision ?? null) !== change.expectedRevision) {
          throw new WorkforceError('REVISION_CONFLICT', 'Record revision changed before commit.');
        }
        if (
          change.value.scopeId !== input.scopeId ||
          change.value.revision !== (change.expectedRevision ?? 0) + 1
        ) {
          throw new WorkforceError(
            'INVALID_RECORD',
            'Scope or next revision does not match the change.',
          );
        }
        if (old) {
          const source = sourceOf(old),
            occurrence = occurrenceOf(old);
          const priorEvents = eventIdsOf(old);
          if (priorEvents.length) {
            const nextEvents = new Set(eventIdsOf(change.value));
            for (const eventId of priorEvents)
              if (!nextEvents.has(eventId))
                throw new WorkforceError(
                  'INVALID_TRANSITION',
                  'A record revision must retain its raw event references.',
                );
          }
          if (source)
            removedUnique.add(JSON.stringify([change.table, 'source', sourceKey(source)]));
          if (occurrence)
            removedUnique.add(JSON.stringify([change.table, 'occurrence', occurrence]));
        }
      }
      const unique = new Set<string>();
      for (const change of input.changes) {
        const table = tableFor(scope, change.table);
        const source = sourceOf(change.value),
          occurrence = occurrenceOf(change.value);
        const keys: [string, string, string | undefined][] = [];
        for (const eventId of eventIdsOf(change.value))
          keys.push(['event', eventId, table.eventOwners.get(eventId)]);
        if (source) keys.push(['source', sourceKey(source), table.sources.get(sourceKey(source))]);
        if (occurrence) keys.push(['occurrence', occurrence, table.occurrences.get(occurrence)]);
        for (const [kind, key, owner] of keys) {
          const compound = JSON.stringify([change.table, kind, key]);
          if (
            unique.has(compound) ||
            (owner !== undefined && owner !== change.value.id && !removedUnique.has(compound))
          ) {
            throw new WorkforceError(
              'IDEMPOTENCY_CONFLICT',
              'Source, event or occurrence identity is already assigned.',
            );
          }
          unique.add(compound);
        }
      }
      // All validation above completes before any authoritative mutation.
      for (const change of input.changes) {
        const table = tableFor(scope, change.table),
          old = table.rows.get(change.value.id);
        if (old) removeIndices(table, old);
      }
      for (const change of input.changes) {
        const table = tableFor(scope, change.table);
        table.rows.set(change.value.id, change.value);
        addIndices(table, change.value);
        let history = table.history.get(change.value.id);
        if (!history) {
          history = [];
          table.history.set(change.value.id, history);
        }
        history.push({ value: change.value, audit: input.audit });
      }
      if (input.changes.length) scope.generation++;
      const receipt = {
        payloadKey: input.payloadKey,
        result: input.result,
        snapshotToken: token(input.scopeId, scope),
      };
      scope.commands.set(input.audit.commandId, receipt);
      return receipt;
    },
    async history(scopeId, table, id) {
      return [...(tableFor(scopeFor(scopeId), table).history.get(id) ?? [])];
    },
  };
}
