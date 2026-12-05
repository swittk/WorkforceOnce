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
  /** Explicit logical duty identities on assignments or records. */
  readonly dutyIds?: readonly string[];
  /** Linked assignment identities on actual attendance. */
  readonly assignmentIds?: readonly string[];
  readonly rosterDateRange?: { readonly startDate: string; readonly endDate: string };
  readonly limit?: number;
  readonly afterId?: string;
}
export interface StorePage {
  readonly items: readonly Entity[];
  readonly nextCursor?: string;
}
export interface StoreRead {
  readonly pages: Readonly<Record<string, StorePage>>;
}
export type StoreChange = {
  [K in Table]: {
    readonly table: K;
    /** Required prior record revision; null means insert a new identity. */
    readonly expectedRevision: number | null;
    readonly value: Tables[K];
  };
}[Table];
/** The exact proposed writes and return value; the optimistic store saves these before applying them. */
export interface CommandPlan {
  readonly scopeId: string;
  readonly audit: Audit;
  readonly payloadKey: string;
  readonly changes: readonly StoreChange[];
  readonly result: unknown;
}
/** Durable result of a successfully published command. */
export interface CompletedCommandReceipt {
  readonly state: 'complete';
  readonly payloadKey: string;
  readonly result: unknown;
}
export type CommandReceipt =
  | { readonly state: 'pending'; readonly plan: CommandPlan }
  | CompletedCommandReceipt;
export interface HistoricalRevision<T extends Entity = Entity> {
  readonly value: T;
  readonly audit: Audit;
}

/** Both write guarantees use ordinary indexed current-row reads and immutable history. */
interface WorkforceReadStore {
  /** Read named bounded pages of current facts using indexed selectors. */
  read(scopeId: string, queries: Readonly<Record<string, StoreQuery>>): Promise<StoreRead>;
  /** Read all retained revisions and audits for a scoped identity, including current. */
  history(scopeId: string, table: Table, id: string): Promise<readonly HistoricalRevision[]>;
}

/**
 * Default guarantee: recoverable ordered record-local writes.
 * prepare inserts or returns the existing command by scope and command identity.
 * write checks record revision, uniqueness, nonoverlapping arrangements for the
 * same engagement and retained raw event ownership. It recognizes an applied
 * revision by its audit command identity, even after a later correction.
 * A failed write may already have taken effect. Retry the same saved plan.
 * complete replaces the pending plan with its exact result after all writes.
 * No organization-wide writer lock or transactional reads are required.
 */
export interface OptimisticWorkforceStore extends WorkforceReadStore {
  readonly guarantee?: 'optimistic';
  /** Look up a pending or completed receipt before planning new work. */
  command(scopeId: string, commandId: string): Promise<CommandReceipt | undefined>;
  /** Durably insert the exact plan or return the prior receipt for its command identity. */
  prepare(plan: CommandPlan): Promise<CommandReceipt>;
  /** Apply one revision with ownership checks; recognize the same applied command on retry. */
  write(scopeId: string, audit: Audit, change: StoreChange): Promise<void>;
  /** Replace the pending plan with its completed original result after all writes. */
  complete(scopeId: string, commandId: string, payloadKey: string): Promise<void>;
}

/**
 * Optional guarantee: one command's ordered record changes, historical revisions
 * and completed receipt publish atomically. Use the same record revision and
 * uniqueness rules as optimistic writes. Check the command identity within
 * the transaction before writing; matching keys return the first result.
 * A rejected command leaves no partial rows or receipt. An ambiguous commit
 * response must throw; the caller retries the same command identity.
 * No pending plans, scope generation, cross-command snapshot or scope lock.
 */
export interface AtomicWorkforceStore extends WorkforceReadStore {
  readonly guarantee: 'atomic';
  /** Look up a completed receipt. An atomic store never exposes pending plans. */
  command(scopeId: string, commandId: string): Promise<CompletedCommandReceipt | undefined>;
  /** Publish all changes, history and the completed receipt in one atomic command. */
  executeAtomic(plan: CommandPlan): Promise<CompletedCommandReceipt>;
}

/** Choose the host's persistence capability; domain planning is identical. */
export type WorkforceStore = OptimisticWorkforceStore | AtomicWorkforceStore;

export { assertArrangementDoesNotOverlap } from './validation.js';

/** Standard generic row adapter and its published schema/index requirements. */
export {
  createWorkforceStoreFromRows,
  workforceRowColumns,
  workforceRowIndexes,
  workforceJournalRowColumns,
  workforceJournalRowIndexes,
  workforceRowRole,
  workforceRowKey,
  workforceHistoryKey,
} from './rows.js';
export type {
  WorkforceRow,
  WorkforceRowKind,
  WorkforceRowSearchFields,
  WorkforceRowPredicate,
  WorkforceRowQuery,
  WorkforceRowReader,
  WorkforceRowUnit,
  WorkforceRowStore,
  WorkforceRowIndex,
} from './rows.js';
