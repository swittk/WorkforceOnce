import type { Audit, Entity, Interval, SourceRef, Table, Tables } from './model.js';

/** Predicates are ANDed. Empty selector arrays match no rows. */
export interface StoreQuery {
  readonly table: Table;
  readonly ids?: readonly string[];
  readonly personIds?: readonly string[];
  readonly engagementIds?: readonly string[];
  readonly overlap?: Interval;
  readonly source?: SourceRef;
  readonly sources?: readonly SourceRef[];
  readonly activityIds?: readonly string[];
  readonly locationIds?: readonly string[];
  readonly states?: readonly string[];
  readonly patternId?: string;
  /** Records referencing any selected raw event; empty selection matches none. */
  readonly eventIds?: readonly string[];
  readonly rosterDateRange?: { readonly startDate: string; readonly endDate: string };
  readonly limit?: number;
  readonly afterId?: string;
}
export interface StorePage {
  readonly items: readonly Entity[];
  readonly nextCursor?: string;
}
export interface StoreRead {
  readonly snapshotToken: string;
  readonly pages: Readonly<Record<string, StorePage>>;
}
export type StoreChange = {
  [K in Table]: {
    readonly table: K;
    readonly expectedRevision: number | null;
    readonly value: Tables[K];
  };
}[Table];
export interface CommandReceipt {
  readonly payloadKey: string;
  readonly result: unknown;
  readonly snapshotToken: string;
}
export interface StoreCommit {
  readonly scopeId: string;
  readonly expectedSnapshot: string;
  readonly audit: Audit;
  readonly payloadKey: string;
  readonly changes: readonly StoreChange[];
  readonly result: unknown;
}
export interface HistoricalRevision<T extends Entity = Entity> {
  readonly value: T;
  readonly audit: Audit;
}

/**
 * Methods read/publish atomically within a scope. Stale snapshot reads fail.
 * commit checks revisions and source/occurrence uniqueness, then publishes
 * changes, historical revisions and the exact idempotency result atomically.
 * Matching receipt wins before revision checks. Rejected batches do not write.
 * Raw event ownership survives all record revisions; existing references cannot
 * be dropped. All checks must be atomic against concurrent writers.
 * Durable providers index scope/table/id, person/engagement plus overlap,
 * source identity, pattern occurrence, and historical revision.
 */
export interface WorkforceStore {
  read(
    scopeId: string,
    queries: Readonly<Record<string, StoreQuery>>,
    snapshotToken?: string,
  ): Promise<StoreRead>;
  command(scopeId: string, commandId: string): Promise<CommandReceipt | undefined>;
  commit(input: StoreCommit): Promise<CommandReceipt>;
  history(scopeId: string, table: Table, id: string): Promise<readonly HistoricalRevision[]>;
}
