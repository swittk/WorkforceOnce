import { WorkforceError } from './errors.js';
import { canonicalKey } from './canonical.js';
import type { CommandContext, CreateInput, Data, Entity, Table, Tables } from './model.js';
import type { StoreChange, StoreQuery, WorkforceStore } from './storage.js';
import { assertText, validateEntity } from './validation.js';

export interface WorkforceOptions {
  readonly store: WorkforceStore;
  readonly scopeId: string;
  readonly clock?: () => number;
  readonly actorId?: string;
  readonly defaultTimeZone?: string;
  readonly defaultEngagementId?: string;
  readonly defaultAssignmentState?: 'draft' | 'published';
}
export class Session {
  snapshot?: string;
  readonly changes: StoreChange[] = [];
  private readonly identities = new Map<Table, Map<string, Entity | undefined>>();
  private identityTable(table: Table): Map<string, Entity | undefined> {
    let rows = this.identities.get(table);
    if (!rows) {
      rows = new Map();
      this.identities.set(table, rows);
    }
    return rows;
  }
  constructor(
    readonly options: WorkforceOptions,
    readonly command: Required<CommandContext>,
    readonly atMs: number,
  ) {}
  async findBatch<Q extends Record<string, StoreQuery>>(
    queries: Q,
  ): Promise<{ [K in keyof Q]: Tables[Q[K]['table']][] }> {
    const pending: Record<string, StoreQuery> = Object.create(null);
    const rows: Record<string, Entity[]> = Object.create(null);
    let remaining = 0;
    for (const [name, query] of Object.entries(queries)) {
      pending[name] = { ...query, limit: 1000 };
      rows[name] = [];
      remaining++;
    }
    while (remaining) {
      const result = await this.options.store.read(this.options.scopeId, pending, this.snapshot);
      this.snapshot = result.snapshotToken;
      for (const [name, page] of Object.entries(result.pages)) {
        const query = pending[name]!;
        const output = rows[name]!;
        for (const row of page.items) output.push(row);
        if (output.length > 100000)
          throw new WorkforceError('LIMIT_EXCEEDED', 'Operation exceeds the bounded record limit.');
        if (page.nextCursor === undefined) {
          delete pending[name];
          remaining--;
        } else pending[name] = { ...query, afterId: page.nextCursor };
      }
    }
    return rows as { [K in keyof Q]: Tables[Q[K]['table']][] };
  }
  async find<K extends Table>(
    table: K,
    query: Omit<StoreQuery, 'table'> = {},
  ): Promise<Tables[K][]> {
    return (await this.findBatch({ data: { ...query, table } })).data;
  }
  /** Batch known identity lookups, including known missing rows, for a command. */
  async prefetch<K extends Table>(table: K, ids: Iterable<string>): Promise<void> {
    const cache = this.identityTable(table);
    const needed = new Set<string>();
    for (const id of ids) if (!cache.has(id)) needed.add(id);
    if (!needed.size) return;
    const rows = await this.find(table, { ids: [...needed] });
    for (const id of needed) cache.set(id, undefined);
    for (const row of rows) cache.set(row.id, row);
  }
  async get<K extends Table>(table: K, id: string): Promise<Tables[K]> {
    const row = await this.optional(table, id);
    if (!row) throw new WorkforceError('NOT_FOUND', table + ' record not found: ' + id);
    return row;
  }
  async optional<K extends Table>(table: K, id: string): Promise<Tables[K] | undefined> {
    const cache = this.identityTable(table);
    if (!cache.has(id)) await this.prefetch(table, [id]);
    return cache.get(id) as Tables[K] | undefined;
  }
  create<K extends Table>(table: K, input: CreateInput<Tables[K]>): Tables[K] {
    const value = {
      ...input,
      scopeId: this.options.scopeId,
      revision: 1,
      createdAtMs: this.atMs,
      updatedAtMs: this.atMs,
    } as Tables[K];
    this.put(table, value, null);
    return value;
  }
  revise<K extends Table>(
    table: K,
    old: Tables[K],
    expectedRevision: number,
    data: Data<Tables[K]>,
  ): Tables[K] {
    if (old.revision !== expectedRevision)
      throw new WorkforceError(
        'REVISION_CONFLICT',
        'Expected revision does not match current record.',
      );
    const value = {
      ...data,
      id: old.id,
      scopeId: old.scopeId,
      revision: old.revision + 1,
      createdAtMs: old.createdAtMs,
      updatedAtMs: this.atMs,
    } as Tables[K];
    this.put(table, value, expectedRevision);
    return value;
  }
  private put<K extends Table>(table: K, value: Tables[K], expectedRevision: number | null): void {
    validateEntity(table, value);
    this.changes.push({ table, value, expectedRevision } as StoreChange);
    this.identityTable(table).set(value.id, value);
  }
}
export interface Runner {
  readonly options: WorkforceOptions;
  run<T>(
    operation: string,
    input: CommandContext,
    apply: (session: Session) => Promise<T>,
    reason?: string,
  ): Promise<T>;
  session(): Session;
}
export function createRunner(options: WorkforceOptions): Runner {
  assertText(options.scopeId, 'scopeId');
  if (options.actorId !== undefined) assertText(options.actorId, 'actorId');
  if (options.defaultEngagementId !== undefined)
    assertText(options.defaultEngagementId, 'defaultEngagementId');
  if (options.defaultTimeZone !== undefined)
    new Intl.DateTimeFormat('en', { timeZone: options.defaultTimeZone });
  return {
    options,
    session() {
      return new Session(
        options,
        { commandId: 'read', actorId: 'read' },
        (options.clock ?? Date.now)(),
      );
    },
    async run<T>(
      operation: string,
      input: CommandContext,
      apply: (session: Session) => Promise<T>,
      reason?: string,
    ): Promise<T> {
      assertText(input.commandId, 'commandId');
      if (
        options.actorId !== undefined &&
        input.actorId !== undefined &&
        input.actorId !== options.actorId
      )
        throw new WorkforceError('INVALID_RECORD', 'Command actor differs from the bound actor.');
      const actorId = options.actorId ?? input.actorId;
      if (actorId === undefined)
        throw new WorkforceError('INVALID_RECORD', 'Supply an actor or bind one to the facade.');
      assertText(actorId, 'actorId');
      const payloadKey = canonicalKey({ operation, input: { ...input, actorId }, reason });
      const prior = await options.store.command(options.scopeId, input.commandId);
      if (prior) {
        if (prior.payloadKey !== payloadKey)
          throw new WorkforceError('IDEMPOTENCY_CONFLICT', 'Command key has different input.');
        return prior.result as T;
      }
      const atMs = (options.clock ?? Date.now)();
      if (!Number.isSafeInteger(atMs))
        throw new WorkforceError('INVALID_RECORD', 'Clock must return integer epoch milliseconds.');
      const session = new Session(options, { commandId: input.commandId, actorId }, atMs);
      let result: T;
      try {
        result = await apply(session);
      } catch (error) {
        const committed = await options.store.command(options.scopeId, input.commandId);
        if (!committed) throw error;
        if (committed.payloadKey !== payloadKey)
          throw new WorkforceError('IDEMPOTENCY_CONFLICT', 'Command key has different input.');
        return committed.result as T;
      }
      if (session.snapshot === undefined) {
        const read = await options.store.read(options.scopeId, {});
        session.snapshot = read.snapshotToken;
      }
      const receipt = await options.store.commit({
        scopeId: options.scopeId,
        expectedSnapshot: session.snapshot,
        audit: {
          commandId: input.commandId,
          actorId,
          atMs,
          ...(reason === undefined ? {} : { reason }),
        },
        payloadKey,
        changes: session.changes,
        result,
      });
      return receipt.result as T;
    },
  };
}
export function dataOf<T extends Entity>(value: T): Data<T> {
  const { id, scopeId, revision, createdAtMs, updatedAtMs, ...data } = value;
  return data;
}
