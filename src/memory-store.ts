import { assertCommandKey } from './commands.js';
import { WorkforceError } from './errors.js';
import type { Audit, Entity, Table, Tables } from './model.js';
import type {
  CommandReceipt,
  HistoricalRevision,
  StorePage,
  StoreRead,
  AtomicWorkforceStore,
  OptimisticWorkforceStore,
  CompletedCommandReceipt,
  CommandPlan,
  StoreChange,
  WorkforceStore,
} from './storage.js';
import { assertArrangementDoesNotOverlap } from './validation.js';
import { sourceKey, sourceOf, eventIdsOf, prepareSelector } from './store-selectors.js';

type Value = Tables[Table];
interface TableState {
  rows: Map<string, Value>;
  people: Map<string, Set<string>>;
  activities: Map<string, Set<string>>;
  locations: Map<string, Set<string>>;
  states: Map<string, Set<string>>;
  sources: Map<string, string>;
  eventOwners: Map<string, string>;
  occurrences: Map<string, string>;
  patterns: Map<string, Set<string>>;
  duties: Map<string, Set<string>>;
  assignments: Map<string, Set<string>>;
  history: Map<string, HistoricalRevision[]>;
}
interface ScopeState {
  tables: Map<Table, TableState>;
  commands: Map<string, CommandReceipt>;
}
function occurrenceOf(value: Value): string | undefined {
  return 'occurrenceKey' in value && value.occurrenceKey !== undefined
    ? JSON.stringify([value.patternId, value.occurrenceKey])
    : undefined;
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
  if ('dutyId' in value && value.dutyId !== undefined)
    table.duties.get(value.dutyId)?.delete(value.id);
  if ('assignmentId' in value && value.assignmentId !== undefined)
    table.assignments.get(value.assignmentId)?.delete(value.id);
  if ('personId' in value) table.people.get(value.personId)?.delete(value.id);
  if ('activityId' in value && value.activityId !== undefined)
    table.activities.get(value.activityId)?.delete(value.id);
  if ('locationId' in value && value.locationId !== undefined)
    table.locations.get(value.locationId)?.delete(value.id);
  if ('state' in value) table.states.get(value.state)?.delete(value.id);
  const source = sourceOf(value);
  if (source) table.sources.delete(sourceKey(source));
  for (const id of eventIdsOf(value)) table.eventOwners.delete(id);
  const occurrence = occurrenceOf(value);
  if (occurrence) table.occurrences.delete(occurrence);
  if ('patternId' in value && value.patternId !== undefined)
    table.patterns.get(value.patternId)?.delete(value.id);
}
function addIndices(table: TableState, value: Value): void {
  if ('dutyId' in value && value.dutyId !== undefined)
    addIndex(table.duties, value.dutyId, value.id);
  if ('assignmentId' in value && value.assignmentId !== undefined)
    addIndex(table.assignments, value.assignmentId, value.id);
  if ('personId' in value) addIndex(table.people, value.personId, value.id);
  if ('activityId' in value && value.activityId !== undefined)
    addIndex(table.activities, value.activityId, value.id);
  if ('locationId' in value && value.locationId !== undefined)
    addIndex(table.locations, value.locationId, value.id);
  if ('state' in value) addIndex(table.states, value.state, value.id);
  const source = sourceOf(value);
  if (source) table.sources.set(sourceKey(source), value.id);
  for (const id of eventIdsOf(value)) table.eventOwners.set(id, value.id);
  const occurrence = occurrenceOf(value);
  if (occurrence) table.occurrences.set(occurrence, value.id);
  if ('patternId' in value && value.patternId !== undefined)
    addIndex(table.patterns, value.patternId, value.id);
}

/** Apply the shared ordered row invariant checks and write synchronously.
 * Return the previous row (undefined for insertion); null means already applied.
 */
function applyWrite(
  scopeId: string,
  table: TableState,
  audit: Audit,
  change: StoreChange,
): Value | undefined | null {
  const value = change.value;
  if (value.scopeId !== scopeId || value.revision !== (change.expectedRevision ?? 0) + 1)
    throw new WorkforceError('INVALID_RECORD', 'Scope or next revision does not match the change.');
  const old = table.rows.get(value.id);
  if ((old?.revision ?? null) !== change.expectedRevision) {
    const applied = table.history.get(value.id)?.[value.revision - 1];
    if (applied?.audit.commandId === audit.commandId) return null;
    throw new WorkforceError('REVISION_CONFLICT', 'Record revision changed.');
  }
  if (change.table === 'arrangements') {
    const others: Tables['arrangements'][] = [];
    for (const id of table.people.get(change.value.personId) ?? []) {
      const other = table.rows.get(id) as Tables['arrangements'] | undefined;
      if (other) others.push(other);
    }
    assertArrangementDoesNotOverlap(change.value, others);
  }
  if (old) {
    const retained = new Set(eventIdsOf(value));
    for (const id of eventIdsOf(old))
      if (!retained.has(id))
        throw new WorkforceError('INVALID_TRANSITION', 'Raw event ownership cannot be dropped.');
  }
  const events = new Set<string>();
  for (const id of eventIdsOf(value)) {
    const owner = table.eventOwners.get(id);
    if (events.has(id) || (owner !== undefined && owner !== value.id))
      throw new WorkforceError(
        'IDEMPOTENCY_CONFLICT',
        'Raw event already belongs to another record.',
      );
    events.add(id);
  }
  const source = sourceOf(value),
    occurrence = occurrenceOf(value);
  const sourceOwner = source && table.sources.get(sourceKey(source));
  const occurrenceOwner = occurrence === undefined ? undefined : table.occurrences.get(occurrence);
  if (
    (sourceOwner !== undefined && sourceOwner !== value.id) ||
    (occurrenceOwner !== undefined && occurrenceOwner !== value.id)
  )
    throw new WorkforceError(
      'IDEMPOTENCY_CONFLICT',
      'Source or occurrence already belongs to another record.',
    );
  if (old) removeIndices(table, old);
  table.rows.set(value.id, value);
  addIndices(table, value);
  let history = table.history.get(value.id);
  if (!history) {
    history = [];
    table.history.set(value.id, history);
  }
  history.push({ value, audit });
  return old;
}

interface AppliedWrite {
  readonly table: TableState;
  readonly value: Value;
  readonly previous: Value | undefined;
}

/** Undo one staged in-memory change; no asynchronous observer can see this intermediate state. */
function undoWrite({ table, value, previous }: AppliedWrite): void {
  removeIndices(table, value);
  if (previous) {
    table.rows.set(value.id, previous);
    addIndices(table, previous);
  } else table.rows.delete(value.id);
  const history = table.history.get(value.id)!;
  history.pop();
  if (!history.length) table.history.delete(value.id);
}

/**
 * Executable reference adapter, isolated by scope and indexed by identity/person/source.
 * Overlap predicates filter the selected person buckets. Production providers use
 * native interval indexes for long histories; this adapter is intended for tests
 * and small embedded workloads. Data is lost when the instance is discarded.
 * Defaults to optimistic; select { guarantee: 'atomic' } to test atomic publication.
 * Methods have no await between read and publication.
 */
export function createMemoryStore(options?: {
  readonly guarantee?: 'optimistic';
}): OptimisticWorkforceStore;
export function createMemoryStore(options: { readonly guarantee: 'atomic' }): AtomicWorkforceStore;
export function createMemoryStore(options: {
  readonly guarantee?: 'atomic' | 'optimistic';
}): WorkforceStore;
export function createMemoryStore(
  options: { readonly guarantee?: 'atomic' | 'optimistic' } = {},
): WorkforceStore {
  const scopes = new Map<string, ScopeState>();
  function scopeFor(scopeId: string): ScopeState {
    let scope = scopes.get(scopeId);
    if (!scope) {
      scope = { tables: new Map(), commands: new Map() };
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
        activities: new Map(),
        locations: new Map(),
        states: new Map(),
        sources: new Map(),
        eventOwners: new Map(),
        occurrences: new Map(),
        patterns: new Map(),
        duties: new Map(),
        assignments: new Map(),
        history: new Map(),
      };
      scope.tables.set(name, table);
    }
    return table;
  }
  const reads: Pick<WorkforceStore, 'read' | 'history'> = {
    async read(scopeId, queries): Promise<StoreRead> {
      const scope = scopeFor(scopeId);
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
        } else if (selector.sources) {
          const selected = new Set<string>();
          for (const source of selector.sources) {
            const id = table.sources.get(source);
            if (id !== undefined) selected.add(id);
          }
          ids = selected;
        } else if (selector.events) {
          const selected = new Set<string>();
          for (const eventId of selector.events) {
            const id = table.eventOwners.get(eventId);
            if (id !== undefined) selected.add(id);
          }
          ids = selected;
        } else if (selector.duties || selector.assignments) {
          const keys = selector.duties ?? selector.assignments!;
          const index = selector.duties ? table.duties : table.assignments;
          const selected = new Set<string>();
          for (const key of keys) for (const id of index.get(key) ?? []) selected.add(id);
          ids = selected;
        } else if (selector.people) {
          const selected = new Set<string>();
          for (const person of selector.people)
            for (const id of table.people.get(person) ?? []) selected.add(id);
          ids = selected;
        } else if (query.patternId !== undefined) ids = table.patterns.get(query.patternId) ?? [];
        else if (selector.activities || selector.locations || selector.states) {
          const keys = selector.activities ?? selector.locations ?? selector.states!;
          const index = selector.activities
            ? table.activities
            : selector.locations
              ? table.locations
              : table.states;
          const selected = new Set<string>();
          for (const key of keys) for (const id of index.get(key) ?? []) selected.add(id);
          ids = selected;
        } else ids = table.rows.keys();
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
      return { pages };
    },
    async history(scopeId, table, id) {
      return [...(tableFor(scopeFor(scopeId), table).history.get(id) ?? [])];
    },
  };
  if (options.guarantee === 'atomic') {
    return {
      ...reads,
      guarantee: 'atomic',
      async command(scopeId, commandId) {
        // This store is created in one mode and never persists pending receipts.
        return scopeFor(scopeId).commands.get(commandId) as CompletedCommandReceipt | undefined;
      },
      async executeAtomic(plan: CommandPlan) {
        const scope = scopeFor(plan.scopeId);
        const prior = scope.commands.get(plan.audit.commandId) as
          | CompletedCommandReceipt
          | undefined;
        if (prior) {
          assertCommandKey(prior, plan.payloadKey);
          return prior;
        }
        const applied: AppliedWrite[] = [];
        try {
          for (const change of plan.changes) {
            const table = tableFor(scope, change.table);
            const previous = applyWrite(plan.scopeId, table, plan.audit, change);
            if (previous !== null) applied.push({ table, value: change.value, previous });
          }
        } catch (error) {
          for (let i = applied.length - 1; i >= 0; i--) undoWrite(applied[i]!);
          throw error;
        }
        const receipt: CompletedCommandReceipt = {
          state: 'complete',
          payloadKey: plan.payloadKey,
          result: plan.result,
        };
        scope.commands.set(plan.audit.commandId, receipt);
        return receipt;
      },
    };
  }
  return {
    ...reads,
    guarantee: 'optimistic',
    async command(scopeId, commandId) {
      return scopeFor(scopeId).commands.get(commandId);
    },
    async prepare(plan) {
      const scope = scopeFor(plan.scopeId);
      const prior = scope.commands.get(plan.audit.commandId);
      if (prior) {
        assertCommandKey(prior, plan.payloadKey);
        return prior;
      }
      const receipt: CommandReceipt = { state: 'pending', plan };
      scope.commands.set(plan.audit.commandId, receipt);
      return receipt;
    },
    async write(scopeId, audit, change) {
      applyWrite(scopeId, tableFor(scopeFor(scopeId), change.table), audit, change);
    },
    async complete(scopeId, commandId, payloadKey) {
      const scope = scopeFor(scopeId);
      const prior = scope.commands.get(commandId);
      if (!prior) throw new WorkforceError('NOT_FOUND', 'Prepared command not found.');
      assertCommandKey(prior, payloadKey);
      if (prior.state === 'pending')
        scope.commands.set(commandId, { state: 'complete', payloadKey, result: prior.plan.result });
    },
  };
}
