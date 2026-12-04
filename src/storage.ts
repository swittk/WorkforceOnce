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
  readonly pages: Readonly<Record<string, StorePage>>;
}
export type StoreChange = {
  [K in Table]: {
    readonly table: K;
    readonly expectedRevision: number | null;
    readonly value: Tables[K];
  };
}[Table];
/** The exact proposed writes and return value, saved once before applying them. */
export interface CommandPlan {
  readonly scopeId: string;
  readonly audit: Audit;
  readonly payloadKey: string;
  readonly changes: readonly StoreChange[];
  readonly result: unknown;
}
export type CommandReceipt =
  | { readonly state: 'pending'; readonly plan: CommandPlan }
  | { readonly state: 'complete'; readonly payloadKey: string; readonly result: unknown };
export interface HistoricalRevision<T extends Entity = Entity> {
  readonly value: T;
  readonly audit: Audit;
}

/**
 * Ordinary indexed current-row reads; no scope snapshot or multi-row transaction.
 * prepare must insert-or-return the existing command by scope and command identity.
 * write is record-local compare-and-swap, including uniqueness, nonoverlapping arrangements for the same engagement, and retained raw
 * event ownership. It must recognize an already applied revision by audit command
 * identity, even after a later revision, and recover its historical evidence.
 * An interrupted write may have taken effect. Retry the same command, never
 * blindly repeat a new mutation. A batch can publish a prefix before failure.
 * complete replaces the pending plan with its exact result after all writes.
 * Durable providers use record/key-local exclusion or equivalent single-row
 * conditional writes, and indexed history. No organization-wide writer lock.
 */
export interface WorkforceStore {
  read(scopeId: string, queries: Readonly<Record<string, StoreQuery>>): Promise<StoreRead>;
  command(scopeId: string, commandId: string): Promise<CommandReceipt | undefined>;
  prepare(plan: CommandPlan): Promise<CommandReceipt>;
  write(scopeId: string, audit: Audit, change: StoreChange): Promise<void>;
  complete(scopeId: string, commandId: string, payloadKey: string): Promise<void>;
  history(scopeId: string, table: Table, id: string): Promise<readonly HistoricalRevision[]>;
}

export { assertArrangementDoesNotOverlap } from './validation.js';
