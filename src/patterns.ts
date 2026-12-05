import { WorkforceError } from './errors.js';
import type {
  CommandContext,
  CreateInput,
  Interval,
  WorkAssignment,
  WorkPattern,
} from './model.js';
import { expandWorkPattern } from './planning.js';
import { configResource, insert, type ConfigResource } from './resources.js';
import type { Runner, Session } from './session.js';
import { arrangementIndex, resolveSubject, type ArrangementIndex } from './subject.js';
/**
 * A recurring work rule with an authored anchor date and local segments; missing segments/labels
 * may come from the activity.
 */
export type PatternInput = Omit<
  CreateInput<WorkPattern>,
  | 'engagementId'
  | 'timeZone'
  | 'segments'
  | 'classificationCodes'
  | 'excludedDates'
  | 'overrides'
  | 'disambiguation'
  | 'recurrence'
> & {
  readonly engagementId?: string;
  readonly timeZone?: string;
  readonly segments?: WorkPattern['segments'];
  readonly classificationCodes?: WorkPattern['classificationCodes'];
  readonly excludedDates?: WorkPattern['excludedDates'];
  readonly overrides?: WorkPattern['overrides'];
  readonly disambiguation?: WorkPattern['disambiguation'];
  readonly recurrence: Omit<WorkPattern['recurrence'], 'interval'> & { readonly interval?: number };
};
async function patternValue(
  session: Session,
  value: PatternInput,
  index?: ArrangementIndex,
): Promise<CreateInput<WorkPattern>> {
  const owner = await resolveSubject(session, value, value.anchorDate, index);
  const activity =
    value.activityId === undefined ? undefined : await session.get('activities', value.activityId);
  return {
    ...value,
    ...owner,
    segments: value.segments ?? activity?.defaultSegments ?? [],
    classificationCodes: value.classificationCodes ?? activity?.classificationCodes ?? [],
    excludedDates: value.excludedDates ?? [],
    overrides: value.overrides ?? {},
    disambiguation: value.disambiguation ?? 'reject',
    recurrence: { ...value.recurrence, interval: value.recurrence.interval ?? 1 },
  };
}
/** Repeatable work rules and explicit occurrence creation. */
export function patternResource(runner: Runner) {
  return {
    ...configResource(runner, 'patterns'),
    /**
     * Create a recurring work rule. Segments and labels may be inherited from its activity; the
     * rule alone creates no expected work.
     */
    create(input: CommandContext & PatternInput) {
      const { commandId, actorId, ...value } = input;
      return runner.run('patterns.create', input, async (session) =>
        insert(session, 'patterns', await patternValue(session, value)),
      );
    },
    /** Create multiple recurring rules using batched person and activity lookups. */
    createMany(input: CommandContext & { readonly values: readonly PatternInput[] }) {
      return runner.run('patterns.createMany', input, async (session) => {
        const ids = new Set<string>(),
          people = new Set<string>(),
          activities = new Set<string>();
        for (const value of input.values) {
          ids.add(value.id);
          if (value.engagementId === undefined || value.timeZone === undefined)
            people.add(value.personId);
          if (value.activityId !== undefined) activities.add(value.activityId);
        }
        const index = await arrangementIndex(session, people);
        await session.prefetch('patterns', ids);
        await session.prefetch('activities', activities);
        const result: WorkPattern[] = [];
        for (const value of input.values)
          result.push(await insert(session, 'patterns', await patternValue(session, value, index)));
        return result;
      });
    },
    /** Expand the selected rule inside a bounded physical window without persisting assignments. */
    async preview(input: {
      readonly id: string;
      readonly window: Interval;
      readonly state?: 'draft' | 'published';
    }) {
      const pattern = await runner.session().get('patterns', input.id);
      return expandWorkPattern(
        pattern,
        input.window,
        input.state ?? runner.options.defaultAssignmentState ?? 'draft',
      );
    },
    /**
     * Create missing concrete occurrences of the selected pattern revision. Existing occurrences,
     * including cancelled ones, are returned unchanged.
     */
    materialize(
      input: CommandContext & {
        readonly id: string;
        /** Revision of the recurring pattern being materialized; rejects a changed definition. */
        readonly expectedRevision: number;
        readonly window: Interval;
        readonly state?: 'draft' | 'published';
      },
    ) {
      return runner.run('patterns.materialize', input, async (session) => {
        const pattern = await session.get('patterns', input.id);
        if (pattern.revision !== input.expectedRevision)
          throw new WorkforceError('REVISION_CONFLICT', 'Pattern revision changed.');
        const values = expandWorkPattern(
          pattern,
          input.window,
          input.state ?? runner.options.defaultAssignmentState ?? 'draft',
        );
        const ids = new Set<string>();
        for (const value of values) ids.add(value.id);
        await session.prefetch('assignments', ids);
        if (pattern.activityId !== undefined)
          await session.prefetch('activities', [pattern.activityId]);
        const assignments: WorkAssignment[] = [];
        let createdCount = 0;
        for (const value of values) {
          const existing = await session.optional('assignments', value.id);
          if (existing) {
            if (existing.patternId !== pattern.id || existing.occurrenceKey !== value.occurrenceKey)
              throw new WorkforceError(
                'REVISION_CONFLICT',
                'Occurrence identity belongs to another assignment.',
              );
            assignments.push(existing);
          } else {
            assignments.push(await insert(session, 'assignments', value));
            createdCount++;
          }
        }
        return { assignments, createdCount, existingCount: assignments.length - createdCount };
      });
    },
  };
}

/** Repeatable work rules and explicit occurrence creation. */
export type PatternResource = Pick<
  ConfigResource<'patterns'>,
  'get' | 'find' | 'history' | 'revise'
> &
  ReturnType<typeof patternResource>;
