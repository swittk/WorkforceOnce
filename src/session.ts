import { WorkforceError } from './errors.js';
import { canonicalKey } from './canonical.js';
import type { CommandContext, CreateInput, Data, Entity, Table, Tables } from './model.js';
import type { StoreChange, StoreQuery, WorkforceStore } from './storage.js';
import { assertText, validateEntity } from './validation.js';

export interface WorkforceOptions {
  readonly store: WorkforceStore;
  readonly scopeId: string;
  readonly clock?: () => number;
}
export class Session {
  snapshot?: string;
  readonly changes: StoreChange[] = [];
  constructor(
    readonly options: WorkforceOptions,
    readonly command: CommandContext,
    readonly atMs: number,
  ) {}
  async find<K extends Table>(
    table: K,
    query: Omit<StoreQuery, 'table'> = {},
  ): Promise<Tables[K][]> {
    const rows: Tables[K][] = [];
    let afterId: string | undefined;
    do {
      const result = await this.options.store.read(
        this.options.scopeId,
        { data: { ...query, table, limit: 1000, afterId } },
        this.snapshot,
      );
      this.snapshot = result.snapshotToken;
      const page = result.pages.data!;
      for (const row of page.items) rows.push(row as Tables[K]);
      if (rows.length > 100000)
        throw new WorkforceError('LIMIT_EXCEEDED', 'Operation exceeds the bounded record limit.');
      afterId = page.nextCursor;
    } while (afterId !== undefined);
    return rows;
  }
  async get<K extends Table>(table: K, id: string): Promise<Tables[K]> {
    const row = await this.optional(table, id);
    if (!row) throw new WorkforceError('NOT_FOUND', table + ' record not found: ' + id);
    return row;
  }
  async optional<K extends Table>(table: K, id: string): Promise<Tables[K] | undefined> {
    for (const change of this.changes)
      if (change.table === table && change.value.id === id) return change.value as Tables[K];
    const rows = await this.find(table, { ids: [id] });
    return rows[0];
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
      assertText(input.actorId, 'actorId');
      const payloadKey = canonicalKey({ operation, input, reason });
      const prior = await options.store.command(options.scopeId, input.commandId);
      if (prior) {
        if (prior.payloadKey !== payloadKey)
          throw new WorkforceError('IDEMPOTENCY_CONFLICT', 'Command key has different input.');
        return prior.result as T;
      }
      const atMs = (options.clock ?? Date.now)();
      if (!Number.isSafeInteger(atMs))
        throw new WorkforceError('INVALID_RECORD', 'Clock must return integer epoch milliseconds.');
      const session = new Session(options, input, atMs);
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
          actorId: input.actorId,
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
