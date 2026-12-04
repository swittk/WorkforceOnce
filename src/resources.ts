import { WorkforceError } from './errors.js';
import type {
  CommandContext,
  CreateInput,
  Data,
  Interval,
  SourceRef,
  Table,
  Tables,
} from './model.js';
import type { StoreQuery, HistoricalRevision } from './storage.js';
import type { Runner, Session } from './session.js';
import { assertInterval, assertText, assertDate } from './validation.js';

export interface FindInput {
  readonly ids?: readonly string[];
  readonly personIds?: readonly string[];
  readonly engagementIds?: readonly string[];
  readonly startMs?: number;
  readonly endMs?: number;
  readonly source?: SourceRef;
  readonly sources?: readonly SourceRef[];
  readonly activityIds?: readonly string[];
  readonly locationIds?: readonly string[];
  readonly states?: readonly string[];
  readonly patternId?: string;
  readonly eventIds?: readonly string[];
  readonly rosterDateRange?: { readonly startDate: string; readonly endDate: string };
  readonly limit?: number;
  readonly cursor?: string;
  readonly snapshotToken?: string;
}
export interface ResourcePage<T> {
  readonly items: readonly T[];
  readonly nextCursor?: string;
  readonly snapshotToken: string;
}
export function readers<K extends Table>(runner: Runner, table: K) {
  return {
    async get(id: string): Promise<Tables[K]> {
      return runner.session().get(table, id);
    },
    async find(input: FindInput = {}): Promise<ResourcePage<Tables[K]>> {
      let overlap: Interval | undefined;
      if (input.startMs !== undefined || input.endMs !== undefined) {
        if (input.startMs === undefined || input.endMs === undefined)
          throw new WorkforceError('INVALID_INTERVAL', 'Supply both range boundaries.');
        overlap = { startMs: input.startMs, endMs: input.endMs };
        assertInterval(overlap);
      }
      if (input.rosterDateRange) {
        assertDate(input.rosterDateRange.startDate);
        assertDate(input.rosterDateRange.endDate);
        if (input.rosterDateRange.startDate >= input.rosterDateRange.endDate)
          throw new WorkforceError('INVALID_DATE', 'Roster date range must be nonempty.');
      }
      const query: StoreQuery = {
        table,
        ids: input.ids,
        personIds: input.personIds,
        engagementIds: input.engagementIds,
        overlap,
        source: input.source,
        sources: input.sources,
        activityIds: input.activityIds,
        locationIds: input.locationIds,
        states: input.states,
        patternId: input.patternId,
        eventIds: input.eventIds,
        rosterDateRange: input.rosterDateRange,
        limit: input.limit,
        afterId: input.cursor,
      };
      const result = await runner.options.store.read(
        runner.options.scopeId,
        { data: query },
        input.snapshotToken,
      );
      return {
        items: result.pages.data!.items as readonly Tables[K][],
        nextCursor: result.pages.data!.nextCursor,
        snapshotToken: result.snapshotToken,
      };
    },
    async history(id: string): Promise<readonly HistoricalRevision<Tables[K]>[]> {
      return (await runner.options.store.history(
        runner.options.scopeId,
        table,
        id,
      )) as readonly HistoricalRevision<Tables[K]>[];
    },
  };
}
export async function validateReferences<K extends Table>(
  session: Session,
  table: K,
  value: CreateInput<Tables[K]> | Tables[K],
): Promise<void> {
  if ('activityId' in value && value.activityId) await session.get('activities', value.activityId);
  if (table === 'arrangements') {
    const row = value as CreateInput<Tables['arrangements']>;
    if (row.calendarId !== undefined) await session.get('calendars', row.calendarId);
    if (row.policyId !== undefined) await session.get('policies', row.policyId);
    const others = new Map<string, Tables['arrangements']>();
    for (const existing of await session.find('arrangements', {
      personIds: [row.personId],
      engagementIds: [row.engagementId],
    }))
      others.set(existing.id, existing);
    for (const change of session.changes)
      if (change.table === 'arrangements') others.set(change.value.id, change.value);
    for (const other of others.values()) {
      if (
        other.id !== row.id &&
        other.personId === row.personId &&
        other.engagementId === row.engagementId &&
        (other.effectiveTo === undefined || row.effectiveFrom < other.effectiveTo) &&
        (row.effectiveTo === undefined || other.effectiveFrom < row.effectiveTo)
      ) {
        throw new WorkforceError(
          'INVALID_RECORD',
          'Working arrangements for one engagement cannot overlap.',
        );
      }
    }
  }
}
export function commandData<T extends CommandContext>(input: T): Omit<T, keyof CommandContext> {
  const { commandId, actorId, ...data } = input;
  return data;
}
export async function insert<K extends Table>(
  session: Session,
  table: K,
  value: CreateInput<Tables[K]>,
): Promise<Tables[K]> {
  if (await session.optional(table, value.id))
    throw new WorkforceError('REVISION_CONFLICT', 'Record identity already exists.');
  await validateReferences(session, table, value);
  return session.create(table, value);
}
export type ConfigTable = 'activities' | 'calendars' | 'policies' | 'arrangements' | 'patterns';
type ConfigDefaults = {
  activities: 'kind' | 'classificationCodes';
  calendars: 'overrides';
  policies: 'weekStartsOn' | 'paidBreaks' | 'latenessToleranceMinutes' | 'windows';
  arrangements: 'engagementId' | 'timeZone' | 'expectation';
  patterns: never;
};
type OptionalFields<T, K extends keyof T> = Omit<T, K> & Partial<Pick<T, K>>;
export type ConfigInput<K extends ConfigTable> = OptionalFields<
  CreateInput<Tables[K]>,
  ConfigDefaults[K] & keyof CreateInput<Tables[K]>
>;
function configValue<K extends ConfigTable>(
  session: Session,
  table: K,
  input: ConfigInput<K>,
): CreateInput<Tables[K]> {
  const defaults = session.options;
  switch (table) {
    case 'activities': {
      const row = input as unknown as ConfigInput<'activities'>;
      return {
        ...row,
        kind: row.kind ?? 'active',
        classificationCodes: row.classificationCodes ?? [],
      } as unknown as CreateInput<Tables[K]>;
    }
    case 'calendars': {
      const row = input as unknown as ConfigInput<'calendars'>;
      return { ...row, overrides: row.overrides ?? {} } as unknown as CreateInput<Tables[K]>;
    }
    case 'policies': {
      const row = input as unknown as ConfigInput<'policies'>;
      return {
        ...row,
        weekStartsOn: row.weekStartsOn ?? 1,
        paidBreaks: row.paidBreaks ?? 'exclude',
        latenessToleranceMinutes: row.latenessToleranceMinutes ?? 0,
        windows: row.windows ?? [],
      } as unknown as CreateInput<Tables[K]>;
    }
    case 'arrangements': {
      const row = input as unknown as ConfigInput<'arrangements'>;
      return {
        ...row,
        engagementId: row.engagementId ?? defaults.defaultEngagementId ?? 'default',
        timeZone: row.timeZone ?? defaults.defaultTimeZone ?? 'UTC',
        expectation: row.expectation ?? { kind: 'assignments' },
      } as unknown as CreateInput<Tables[K]>;
    }
    default:
      return input as CreateInput<Tables[K]>;
  }
}
export function configResource<K extends ConfigTable>(runner: Runner, table: K) {
  return {
    ...readers(runner, table),
    create(input: ConfigInput<K> & CommandContext): Promise<Tables[K]> {
      return runner.run(table + '.create', input, (session) =>
        insert(
          session,
          table,
          configValue(session, table, commandData(input) as unknown as ConfigInput<K>),
        ),
      );
    },
    createMany(
      input: CommandContext & { readonly values: readonly ConfigInput<K>[] },
    ): Promise<readonly Tables[K][]> {
      return runner.run(table + '.createMany', input, async (session) => {
        const ids = new Set<string>();
        for (const value of input.values) ids.add((value as CreateInput<Tables[K]>).id);
        await session.prefetch(table, ids);
        const result: Tables[K][] = [];
        for (const value of input.values)
          result.push(await insert(session, table, configValue(session, table, value)));
        return result;
      });
    },
    revise(
      input: CommandContext & {
        readonly id: string;
        readonly expectedRevision: number;
        readonly value: Data<Tables[K]>;
        readonly reason: string;
      },
    ): Promise<Tables[K]> {
      return runner.run(
        table + '.revise',
        input,
        async (session) => {
          assertText(input.reason, 'reason');
          const old = await session.get(table, input.id);
          if (
            'personId' in old &&
            'personId' in input.value &&
            (old.personId !== input.value.personId ||
              old.engagementId !==
                (input.value as unknown as { engagementId: string }).engagementId)
          ) {
            throw new WorkforceError(
              'INVALID_TRANSITION',
              'A revision cannot transfer a record to a different person or engagement.',
            );
          }
          await validateReferences(session, table, { ...input.value, id: old.id } as CreateInput<
            Tables[K]
          >);
          return session.revise(table, old, input.expectedRevision, input.value);
        },
        input.reason,
      );
    },
  };
}
