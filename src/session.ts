import { WorkforceError } from './errors.js';
import { executeCommand, resumeCommand } from './commands.js';
import { canonicalKey } from './canonical.js';
import type { CommandContext, CreateInput, Data, Entity, Table, Tables } from './model.js';
import type { StoreChange, StoreQuery, WorkforceStore } from './storage.js';
import { assertText, validateEntity } from './validation.js';

/** Configuration for one application-facing facade. No global singleton or implicit application database. */
export interface WorkforceOptions {
  /** Application-supplied storage. The memory store is suitable for examples and tests. */
  readonly store: WorkforceStore;
  /** Tenant/workspace identity. All reads and writes are scoped to it. */
  readonly scopeId: string;
  /** Optional audit clock in integer epoch milliseconds; defaults to Date.now. */
  readonly clock?: () => number;
  /**
   * Bind an authenticated actor once, or supply actorId on every mutation. A command cannot
   * override another bound actor.
   */
  readonly actorId?: string;
  /** IANA zone used when no applicable arrangement or explicit zone supplies one; final fallback UTC. */
  readonly defaultTimeZone?: string;
  /**
   * Fallback engagement ID when no applicable arrangement supplies one; defaults
   * to the string "default". Multiple applicable relationships require an explicit choice.
   */
  readonly defaultEngagementId?: string;
  /**
   * New plan default; draft when omitted. Set published only for workflows where creation is
   * already authorization to schedule.
   */
  readonly defaultAssignmentState?: 'draft' | 'published';
}
/**
 * Per-command working state: scoped reads, cached identities and proposed revision changes. Writes
 * are published by the command runner.
 */
export class Session {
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
      pending[name] = { ...query, limit: 10000 };
      rows[name] = [];
      remaining++;
    }
    while (remaining) {
      const result = await this.options.store.read(this.options.scopeId, pending);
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
/**
 * Bind scope/actor defaults, recover an existing receipt before planning, then publish one command
 * plan through the chosen store guarantee.
 */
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
      if (prior) return (await resumeCommand(options.store, prior, payloadKey)) as T;
      const atMs = (options.clock ?? Date.now)();
      if (!Number.isSafeInteger(atMs))
        throw new WorkforceError('INVALID_RECORD', 'Clock must return integer epoch milliseconds.');
      const session = new Session(options, { commandId: input.commandId, actorId }, atMs);
      let result: T;
      try {
        result = await apply(session);
      } catch (error) {
        const prepared = await options.store.command(options.scopeId, input.commandId);
        if (!prepared) throw error;
        return (await resumeCommand(options.store, prepared, payloadKey)) as T;
      }
      return (await executeCommand(options.store, {
        scopeId: options.scopeId,
        audit: {
          commandId: input.commandId,
          actorId,
          atMs,
          ...(reason === undefined ? {} : { reason }),
        },
        payloadKey,
        changes: session.changes,
        result,
      })) as T;
    },
  };
}
export function dataOf<T extends Entity>(value: T): Data<T> {
  const { id, scopeId, revision, createdAtMs, updatedAtMs, ...data } = value;
  return data;
}
