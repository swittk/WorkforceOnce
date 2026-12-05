import type { Audit, Entity, Table, Tables } from './model.js';
import type {
  CommandPlan,
  CommandReceipt,
  HistoricalRevision,
  OptimisticWorkforceStore,
  StoreChange,
  StorePage,
  StoreQuery,
} from './storage.js';
import { WorkforceError } from './errors.js';
import { assertCommandKey } from './commands.js';
import { sourceKey, sourceOf, eventIdsOf, occurrenceOf } from './store-selectors.js';
import { assertArrangementDoesNotOverlap } from './validation.js';
import { startOfLocalDate } from './time.js';

/** One discriminator separates logical entity types, immutable history and receipts. */
export type WorkforceRowKind = Table | `history:${Table}` | 'command';
/** Native indexed fields, copied exclusively by the library's row projection. */
export interface WorkforceRowSearchFields {
  readonly personId?: string;
  readonly engagementId?: string;
  readonly activityId?: string;
  readonly locationId?: string;
  readonly state?: string;
  readonly rosterDate?: string;
  readonly sourceKey?: string;
  readonly occurrenceIdentity?: string;
  readonly rawEventIds?: readonly string[];
  readonly patternId?: string;
  readonly dutyId?: string;
  readonly assignmentId?: string;
  readonly rangeStartMs?: number;
  readonly rangeEndMs?: number;
  readonly atMs?: number;
}
/** Independently versioned generic row; valueJson is opaque to the host. */
export interface WorkforceRow extends WorkforceRowSearchFields {
  readonly scopeId: string;
  readonly kind: WorkforceRowKind;
  readonly rowKey: string;
  readonly version: number;
  readonly valueJson: string;
}
type Scalar = string | number;
export type WorkforceRowPredicate =
  | Scalar
  | {
      readonly in?: readonly string[];
      readonly gt?: Scalar;
      readonly gte?: Scalar;
      readonly lt?: Scalar;
    };
/** All predicates are ANDed. 'in' on an array field means any member matches.
 * A missing field never satisfies a supplied predicate. Sort by rowKey asc.
 * Always apply the supplied scope and kind natively, before the limit. */
export interface WorkforceRowQuery {
  readonly scopeId: string;
  readonly kind: WorkforceRowKind;
  readonly where?: Readonly<
    Partial<Record<keyof WorkforceRowSearchFields | 'rowKey', WorkforceRowPredicate>>
  >;
  readonly limit: number;
}
export interface WorkforceRowReader {
  /** Return at most limit rows in ascending rowKey order, without post-filtering. */
  list(query: WorkforceRowQuery): Promise<readonly WorkforceRow[]>;
}
export interface WorkforceRowUnit extends WorkforceRowReader {
  /** Insert a new unique scope/kind/rowKey. Duplicate identity is a conflict. */
  insert(row: WorkforceRow): Promise<void>;
  /**
   * Replace the exact version read by this unit. Remove omitted search fields.
   * The previous row comes from this unit's list; a host can retain its native
   * handle to avoid another read. Must reject a changed version/identity.
   */
  replace(previous: WorkforceRow, next: WorkforceRow): Promise<void>;
}
/** Small optimistic persistence port. The host owns native indexed queries
 * and shared key-local exclusion, not workforce state machines. */
export interface WorkforceRowStore extends WorkforceRowReader {
  /** Hold every requested key throughout work, across all writer instances.
   * This is mutual exclusion, NOT an all-or-nothing transaction. */
  runLocked<T>(keys: readonly string[], work: (unit: WorkforceRowUnit) => Promise<T>): Promise<T>;
}

/** Minimal identity/payload columns for archived revisions and command receipts.
 * When physically separated, these rows need no current-fact search indexes. */
export const workforceJournalRowColumns = {
  scopeId: 'string',
  kind: 'string',
  rowKey: 'string',
  version: 'number',
  valueJson: 'string',
  state: 'string',
} as const;

/** Complete schema for current rows, or a single unified physical collection.
 * Only the fields used by actual selectors are copied beside the payload. */
export const workforceRowColumns = {
  ...workforceJournalRowColumns,
  personId: 'string',
  engagementId: 'string',
  activityId: 'string',
  locationId: 'string',
  rosterDate: 'string',
  sourceKey: 'string',
  occurrenceIdentity: 'string',
  rawEventIds: 'string[]',
  patternId: 'string',
  dutyId: 'string',
  assignmentId: 'string',
  rangeStartMs: 'number',
  rangeEndMs: 'number',
  atMs: 'number',
} as const satisfies Record<keyof Required<WorkforceRow>, 'string' | 'number' | 'string[]'>;
export interface WorkforceRowIndex {
  readonly name: string;
  readonly key: Readonly<Record<string, 1 | -1>>;
  readonly unique?: boolean;
}
/** Identity is sufficient for receipt lookup and bounded history-key ranges. */
export const workforceJournalRowIndexes: readonly WorkforceRowIndex[] = [
  { name: 'scope_kind_row', key: { scopeId: 1, kind: 1, rowKey: 1 }, unique: true },
];

/** Optional physical grouping only; the logical row-store contract is unchanged. */
export function workforceRowRole(kind: WorkforceRowKind): 'current' | 'history' | 'command' {
  return kind === 'command' ? 'command' : kind.startsWith('history:') ? 'history' : 'current';
}
/** Index descriptors for current rows or a unified collection. Every lookup remains bounded by scope/kind. */
function rowIndexes(): readonly WorkforceRowIndex[] {
  const indexes: WorkforceRowIndex[] = [...workforceJournalRowIndexes];
  for (const field of [
    'personId',
    'engagementId',
    'activityId',
    'locationId',
    'state',
    'rosterDate',
    'sourceKey',
    'occurrenceIdentity',
    'rawEventIds',
    'patternId',
    'assignmentId',
    'dutyId',
    'atMs',
    'rangeEndMs',
  ] as const)
    indexes.push({
      name: 'scope_kind_' + field,
      key: { scopeId: 1, kind: 1, [field]: 1, rowKey: 1 },
    });
  indexes.push(
    {
      name: 'scope_kind_person_engagement',
      key: { scopeId: 1, kind: 1, personId: 1, engagementId: 1, rowKey: 1 },
    },
    {
      name: 'scope_kind_person_range',
      key: { scopeId: 1, kind: 1, personId: 1, rangeEndMs: 1, rangeStartMs: 1 },
    },
    {
      name: 'scope_kind_person_roster',
      key: { scopeId: 1, kind: 1, personId: 1, rosterDate: 1, rowKey: 1 },
    },
    {
      name: 'scope_kind_person_event_time',
      key: { scopeId: 1, kind: 1, personId: 1, atMs: 1, rowKey: 1 },
    },
  );
  return indexes;
}
export const workforceRowIndexes: readonly WorkforceRowIndex[] = rowIndexes();

/** Encode UTF-16 order for stable native keyset ordering, including non-ASCII IDs. */
export function workforceRowKey(id: string): string {
  let key = '';
  for (let i = 0; i < id.length; i++) key += id.charCodeAt(i).toString(16).padStart(4, '0');
  return key;
}
/** Immutable history key; revision order is numeric within the encoded identity. */
export function workforceHistoryKey(id: string, revision: number): string {
  return workforceRowKey(id) + ':' + revision.toString(16).padStart(14, '0');
}
function currentKind(table: Table): WorkforceRowKind {
  return table;
}
function historyKind(table: Table): WorkforceRowKind {
  return `history:${table}`;
}
function encodeHistory(
  prior: WorkforceRow,
  table: Table,
  id: string,
  revision: number,
): WorkforceRow {
  return {
    scopeId: prior.scopeId,
    kind: historyKind(table),
    rowKey: workforceHistoryKey(id, revision),
    version: 1,
    valueJson: prior.valueJson,
  };
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type Value = Tables[Table];
function encodeCurrent(table: Table, value: Value, audit: Audit): WorkforceRow {
  const row: Mutable<WorkforceRow> = {
    scopeId: value.scopeId,
    kind: currentKind(table),
    rowKey: workforceRowKey(value.id),
    version: value.revision,
    valueJson: JSON.stringify({ value, audit }),
  };
  // Only selector fields are duplicated. The authoritative entity is the payload.
  if ('personId' in value) {
    row.personId = value.personId;
    row.engagementId = value.engagementId;
  }
  if ('activityId' in value && value.activityId !== undefined) row.activityId = value.activityId;
  if ('locationId' in value && value.locationId !== undefined) row.locationId = value.locationId;
  if ('state' in value) row.state = value.state;
  if ('rosterDate' in value && value.rosterDate !== undefined) row.rosterDate = value.rosterDate;
  if ('patternId' in value && value.patternId !== undefined) row.patternId = value.patternId;
  if ('dutyId' in value && value.dutyId !== undefined) row.dutyId = value.dutyId;
  if ('assignmentId' in value && value.assignmentId !== undefined)
    row.assignmentId = value.assignmentId;
  const source = sourceOf(value);
  if (source) row.sourceKey = sourceKey(source);
  const occurrence = occurrenceOf(value);
  if (occurrence !== undefined) row.occurrenceIdentity = occurrence;
  const events = eventIdsOf(value);
  if (events.length) row.rawEventIds = events;
  if ('startMs' in value) {
    row.rangeStartMs = value.startMs;
    row.rangeEndMs = value.endMs ?? Number.MAX_SAFE_INTEGER;
  } else if ('period' in value) {
    const period = value.period;
    const start =
      period.kind === 'interval'
        ? period.startMs
        : startOfLocalDate(period.startDate, period.timeZone);
    const end =
      period.kind === 'interval' ? period.endMs : startOfLocalDate(period.endDate, period.timeZone);
    if (start < end) {
      row.rangeStartMs = start;
      row.rangeEndMs = end;
    }
  } else if ('snapshot' in value) {
    row.rangeStartMs = value.snapshot.query.startMs;
    row.rangeEndMs = value.snapshot.query.endMs;
  } else if ('atMs' in value) row.atMs = value.atMs;
  return row;
}
function decodeCurrent(row: WorkforceRow): HistoricalRevision<Value> {
  return JSON.parse(row.valueJson) as HistoricalRevision<Value>;
}
function commandRow(
  scopeId: string,
  commandId: string,
  receipt: CommandReceipt,
  version: number,
): WorkforceRow {
  return {
    scopeId,
    kind: 'command',
    rowKey: workforceRowKey(commandId),
    version,
    state: receipt.state,
    valueJson: JSON.stringify(receipt),
  };
}
function decodeCommand(row: WorkforceRow): CommandReceipt {
  return JSON.parse(row.valueJson) as CommandReceipt;
}
type Where = NonNullable<WorkforceRowQuery['where']>;
type MutableWhere = Mutable<Where>;
const ranges = new Set<Table>(['assignments', 'records', 'exceptions', 'reviews']);
/** Translate the domain selector vocabulary once, in the library. */
function rowWhere(query: StoreQuery): Where | undefined {
  const where: MutableWhere = {};
  for (const [key, values] of [
    ['personId', query.personIds],
    ['engagementId', query.engagementIds],
    ['activityId', query.activityIds],
    ['locationId', query.locationIds],
    ['state', query.states],
    ['rawEventIds', query.eventIds],
    ['dutyId', query.dutyIds],
    ['assignmentId', query.assignmentIds],
  ] as const) {
    if (values === undefined) continue;
    if (!values.length) return;
    where[key] = { in: values };
  }
  if (query.ids !== undefined) {
    if (!query.ids.length) return;
    const keys: string[] = [];
    for (const id of query.ids) keys.push(workforceRowKey(id));
    where.rowKey = { in: keys };
  }
  if (query.afterId !== undefined)
    where.rowKey = {
      ...(typeof where.rowKey === 'object' ? where.rowKey : {}),
      gt: workforceRowKey(query.afterId),
    };
  if (query.patternId !== undefined) where.patternId = query.patternId;
  if (query.sources !== undefined) {
    const keys = new Set<string>();
    for (const item of query.sources) keys.add(sourceKey(item));
    if (!keys.size) return;
    if (query.source !== undefined) {
      const key = sourceKey(query.source);
      if (!keys.has(key)) return;
      where.sourceKey = key;
    } else where.sourceKey = { in: [...keys] };
  } else if (query.source !== undefined) where.sourceKey = sourceKey(query.source);
  if (query.rosterDateRange !== undefined)
    where.rosterDate = { gte: query.rosterDateRange.startDate, lt: query.rosterDateRange.endDate };
  if (query.overlap !== undefined) {
    if (ranges.has(query.table)) {
      where.rangeStartMs = { lt: query.overlap.endMs };
      where.rangeEndMs = { gt: query.overlap.startMs };
    } else if (query.table === 'events')
      where.atMs = { gte: query.overlap.startMs, lt: query.overlap.endMs };
  }
  return where;
}
async function one(
  reader: WorkforceRowReader,
  scopeId: string,
  kind: WorkforceRowKind,
  rowKey: string,
): Promise<WorkforceRow | undefined> {
  const rows = await reader.list({ scopeId, kind, where: { rowKey }, limit: 2 });
  if (rows.length > 1)
    throw new WorkforceError('INVALID_RECORD', 'Duplicate physical workforce row identity.');
  return rows[0];
}
const PAGE = 1000;
async function readPage(
  reader: WorkforceRowReader,
  scopeId: string,
  query: StoreQuery,
): Promise<StorePage> {
  const limit = query.limit ?? PAGE;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10000)
    throw new WorkforceError('LIMIT_EXCEEDED', 'Read limit must be between 1 and 10000.');
  const initial = rowWhere(query);
  if (!initial) return { items: [] };
  let where = initial;
  const items: Entity[] = [];
  for (;;) {
    const count = Math.min(limit + 1 - items.length, PAGE);
    const page = await reader.list({
      scopeId,
      kind: currentKind(query.table),
      where,
      limit: count,
    });
    for (const row of page) items.push(decodeCurrent(row).value);
    if (items.length > limit) {
      items.pop();
      return { items, nextCursor: items[items.length - 1]!.id };
    }
    if (page.length < count) return { items };
    where = {
      ...where,
      rowKey: {
        ...(typeof where.rowKey === 'object' ? where.rowKey : {}),
        gt: page[page.length - 1]!.rowKey,
      },
    };
  }
}
function lockKey(scopeId: string, kind: WorkforceRowKind, identity: string): string {
  return JSON.stringify(['workforce', scopeId, kind, 'row', identity]);
}
function claimKeys(row: WorkforceRow, change: StoreChange): string[] {
  const keys = [lockKey(row.scopeId, row.kind, row.rowKey)];
  if (row.sourceKey !== undefined)
    keys.push(JSON.stringify(['workforce', row.scopeId, row.kind, 'source', row.sourceKey]));
  if (row.occurrenceIdentity !== undefined)
    keys.push(
      JSON.stringify(['workforce', row.scopeId, row.kind, 'occurrence', row.occurrenceIdentity]),
    );
  for (const id of row.rawEventIds ?? [])
    keys.push(JSON.stringify(['workforce', row.scopeId, row.kind, 'event', id]));
  if (change.table === 'arrangements')
    keys.push(
      JSON.stringify([
        'workforce',
        row.scopeId,
        'arrangement-owner',
        change.value.personId,
        change.value.engagementId,
      ]),
    );
  return keys;
}
async function assertAvailable(
  unit: WorkforceRowUnit,
  change: StoreChange,
  next: WorkforceRow,
  prior: WorkforceRow | undefined,
  old: Value | undefined,
): Promise<void> {
  for (const field of ['sourceKey', 'occurrenceIdentity'] as const) {
    const claim = next[field];
    if (claim === undefined || prior?.[field] === claim) continue;
    const found = await unit.list({
      scopeId: next.scopeId,
      kind: next.kind,
      where: { [field]: claim },
      limit: 2,
    });
    for (const row of found)
      if (row.rowKey !== next.rowKey)
        throw new WorkforceError(
          'IDEMPOTENCY_CONFLICT',
          'Source or occurrence already belongs to another record.',
        );
  }
  if ('evidence' in change.value) {
    const ids = eventIdsOf(change.value),
      unique = new Set(ids);
    if (unique.size !== ids.length)
      throw new WorkforceError('IDEMPOTENCY_CONFLICT', 'Duplicate raw event.');
    const oldIds = new Set(old ? eventIdsOf(old) : []);
    for (const id of oldIds)
      if (!unique.has(id))
        throw new WorkforceError('INVALID_TRANSITION', 'Raw event ownership cannot be dropped.');
    const added: string[] = [];
    for (const id of unique) if (!oldIds.has(id)) added.push(id);
    if (added.length)
      for (const row of await unit.list({
        scopeId: next.scopeId,
        kind: next.kind,
        where: { rawEventIds: { in: added } },
        limit: 2,
      }))
        if (row.rowKey !== next.rowKey)
          throw new WorkforceError(
            'IDEMPOTENCY_CONFLICT',
            'Raw event already belongs to another record.',
          );
  }
  if (change.table === 'arrangements') {
    let afterId: string | undefined;
    let count = 0;
    do {
      const page = await readPage(unit, next.scopeId, {
        table: 'arrangements',
        personIds: [change.value.personId],
        engagementIds: [change.value.engagementId],
        afterId,
      });
      assertArrangementDoesNotOverlap(
        change.value,
        page.items as readonly Tables['arrangements'][],
      );
      count += page.items.length;
      if (count > 100000)
        throw new WorkforceError(
          'LIMIT_EXCEEDED',
          'Arrangement ownership check exceeds the bounded record limit.',
        );
      afterId = page.nextCursor;
    } while (afterId !== undefined);
  }
}

/**
 * Build the ordinary optimistic WorkforceStore over one generic indexed row
 * port. All record revisions, ownership, history and resumable command semantics
 * are implemented here. The row provider never interprets valueJson.
 * Native atomic providers may instead implement the full WorkforceStore.
 */
export function createWorkforceStoreFromRows(rows: WorkforceRowStore): OptimisticWorkforceStore {
  return {
    guarantee: 'optimistic',
    async read(scopeId, queries) {
      const pages: Record<string, StorePage> = Object.create(null);
      for (const [name, query] of Object.entries(queries))
        pages[name] = await readPage(rows, scopeId, query);
      return { pages };
    },
    async command(scopeId, commandId) {
      const row = await one(rows, scopeId, 'command', workforceRowKey(commandId));
      return row ? decodeCommand(row) : undefined;
    },
    async prepare(plan: CommandPlan) {
      const scopeId = plan.scopeId,
        commandId = plan.audit.commandId,
        key = workforceRowKey(commandId);
      return rows.runLocked([lockKey(scopeId, 'command', key)], async (unit) => {
        const prior = await one(unit, scopeId, 'command', key);
        if (prior) {
          const receipt = decodeCommand(prior);
          assertCommandKey(receipt, plan.payloadKey);
          return receipt;
        }
        const receipt: CommandReceipt = { state: 'pending', plan };
        await unit.insert(commandRow(scopeId, commandId, receipt, 1));
        return receipt;
      });
    },
    async write(scopeId, audit, change) {
      const value = change.value;
      if (value.scopeId !== scopeId || value.revision !== (change.expectedRevision ?? 0) + 1)
        throw new WorkforceError(
          'INVALID_RECORD',
          'Scope or next revision does not match the change.',
        );
      const next = encodeCurrent(change.table, value, audit);
      await rows.runLocked(claimKeys(next, change), async (unit) => {
        const prior = await one(unit, scopeId, next.kind, next.rowKey);
        const old = prior ? decodeCurrent(prior) : undefined;
        if ((old?.value.revision ?? null) !== change.expectedRevision) {
          if (old?.value.revision === value.revision && old.audit.commandId === audit.commandId)
            return;
          if (old && old.value.revision > value.revision) {
            const archive = await one(
              unit,
              scopeId,
              historyKind(change.table),
              workforceHistoryKey(value.id, value.revision),
            );
            if (archive && decodeCurrent(archive).audit.commandId === audit.commandId) return;
          }
          throw new WorkforceError('REVISION_CONFLICT', 'Record revision changed.');
        }
        await assertAvailable(unit, change, next, prior, old?.value);
        if (prior && old) {
          const archive = encodeHistory(prior, change.table, value.id, old.value.revision);
          const existing = await one(unit, scopeId, archive.kind, archive.rowKey);
          if (existing) {
            if (decodeCurrent(existing).audit.commandId !== old.audit.commandId)
              throw new WorkforceError(
                'INVALID_RECORD',
                'Archived revision differs from current audit.',
              );
          } else await unit.insert(archive);
          await unit.replace(prior, next);
        } else await unit.insert(next);
      });
    },
    async complete(scopeId, commandId, payloadKey) {
      const key = workforceRowKey(commandId);
      await rows.runLocked([lockKey(scopeId, 'command', key)], async (unit) => {
        const prior = await one(unit, scopeId, 'command', key);
        if (!prior) throw new WorkforceError('NOT_FOUND', 'Prepared command is missing.');
        const receipt = decodeCommand(prior);
        assertCommandKey(receipt, payloadKey);
        if (receipt.state === 'complete') return;
        await unit.replace(
          prior,
          commandRow(
            scopeId,
            commandId,
            { state: 'complete', payloadKey, result: receipt.plan.result },
            prior.version + 1,
          ),
        );
      });
    },
    async history(scopeId, table, id) {
      const row = await one(rows, scopeId, currentKind(table), workforceRowKey(id));
      if (!row) return [];
      const current = decodeCurrent(row);
      const history: HistoricalRevision[] = [];
      const lower = workforceHistoryKey(id, 1);
      const upper = workforceHistoryKey(id, current.value.revision);
      let after: string | undefined;
      for (;;) {
        const page = await rows.list({
          scopeId,
          kind: historyKind(table),
          where: {
            rowKey: { gte: lower, lt: upper, ...(after === undefined ? {} : { gt: after }) },
          },
          limit: PAGE,
        });
        for (const item of page) history.push(decodeCurrent(item));
        if (page.length < PAGE) break;
        after = page[page.length - 1]!.rowKey;
      }
      history.push(current);
      return history;
    },
  };
}
