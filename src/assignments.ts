import { WorkforceError } from './errors.js';
import type {
  BreakInterval,
  CommandContext,
  CreateInput,
  LocalDate,
  WorkAssignment,
} from './model.js';
import { readers, insert, type ReadResource } from './resources.js';
import { dataOf, type Runner, type Session } from './session.js';
import { assertText } from './validation.js';
import { assertInterval } from './intervals.js';
import { arrangementIndex, resolveSubject, type ArrangementIndex } from './subject.js';
import { localDateAt, addLocalDays, daysBetween } from './time.js';
import { resolveWorkSegment } from './planning.js';

/**
 * Create explicit planned work. Omit engagement/time zone to resolve the applicable arrangement or
 * facade defaults.
 */
export type AssignmentInput = Omit<
  CreateInput<WorkAssignment>,
  'kind' | 'breaks' | 'classificationCodes' | 'state' | 'engagementId' | 'timeZone' | 'rosterDate'
> & {
  readonly engagementId?: string;
  readonly timeZone?: string;
  readonly rosterDate?: LocalDate;
  readonly kind?: WorkAssignment['kind'];
  readonly breaks?: readonly BreakInterval[];
  readonly classificationCodes?: readonly string[];
  readonly state?: 'draft' | 'published';
};
async function assignment(
  session: Session,
  input: AssignmentInput,
  index?: ArrangementIndex,
): Promise<CreateInput<WorkAssignment>> {
  assertInterval(input);
  const owner = await resolveSubject(session, input, input.startMs, index);
  const activity =
    input.activityId === undefined ? undefined : await session.get('activities', input.activityId);
  return {
    ...input,
    ...owner,
    rosterDate: input.rosterDate ?? localDateAt(input.startMs, owner.timeZone),
    kind: input.kind ?? activity?.kind ?? 'active',
    breaks: input.breaks ?? [],
    classificationCodes: input.classificationCodes ?? activity?.classificationCodes ?? [],
    state: input.state ?? session.options.defaultAssignmentState ?? 'draft',
  };
}
/** Create an activity occurrence on one roster date, using the activity definition’s local segments. */
export type ActivityAssignmentInput = Omit<
  AssignmentInput,
  | 'id'
  | 'startMs'
  | 'endMs'
  | 'rosterDate'
  | 'activityId'
  | 'breaks'
  | 'kind'
  | 'patternId'
  | 'occurrenceKey'
  | 'dutyId'
  | 'source'
> & {
  /** Root identity for this occurrence; defaults to the stable command identity. */
  readonly id?: string;
  readonly activityId: string;
  readonly date: LocalDate;
  readonly disambiguation?: 'reject' | 'earlier' | 'later';
};
function movedRosterDate(old: WorkAssignment, startMs: number, timeZone: string): LocalDate {
  const from = localDateAt(old.startMs, old.timeZone);
  const to = localDateAt(startMs, timeZone);
  return addLocalDays(old.rosterDate, daysBetween(from, to));
}
async function publishAssignment(
  session: Session,
  input: {
    readonly id: string;
    /** Revision of the record the caller read; do not substitute a newly fetched revision after a conflict. */
    readonly expectedRevision: number;
  },
) {
  const old = await session.get('assignments', input.id);
  editable(old);
  if (old.revision !== input.expectedRevision)
    throw new WorkforceError(
      'REVISION_CONFLICT',
      'Expected revision does not match current record.',
    );
  if (old.state === 'published') return old;
  return session.revise('assignments', old, input.expectedRevision, {
    ...dataOf(old),
    state: 'published',
  });
}
/** Move existing planned breaks by the same physical offset as the assignment. */
function shiftedBreaks(breaks: readonly BreakInterval[], delta: number): BreakInterval[] {
  const result: BreakInterval[] = [];
  for (const pause of breaks) {
    result.push({ startMs: pause.startMs + delta, endMs: pause.endMs + delta, paid: pause.paid });
  }
  return result;
}
function editable(value: WorkAssignment): void {
  if (value.state === 'cancelled')
    throw new WorkforceError('INVALID_TRANSITION', 'Cancelled assignments cannot be changed.');
}
/** Concrete planned work and its revision history. */
export function assignmentResource(runner: Runner) {
  return {
    ...readers(runner, 'assignments'),
    /**
     * Create one planned interval. Defaults to a draft unless the facade or input selects
     * published; no attendance is recorded.
     */
    create(input: CommandContext & AssignmentInput) {
      const { commandId, actorId, ...value } = input;
      return runner.run('assignments.create', input, async (session) =>
        insert(session, 'assignments', await assignment(session, value)),
      );
    },
    /** Create multiple assignments with one command identity and batched reference lookups. */
    createMany(input: CommandContext & { readonly values: readonly AssignmentInput[] }) {
      return runner.run('assignments.createMany', input, async (session) => {
        const people = new Set<string>(),
          ids = new Set<string>(),
          activityIds = new Set<string>();
        for (const value of input.values) {
          ids.add(value.id);
          if (value.engagementId === undefined || value.timeZone === undefined)
            people.add(value.personId);
          if (value.activityId !== undefined) activityIds.add(value.activityId);
        }
        const index = await arrangementIndex(session, people);
        await session.prefetch('assignments', ids);
        await session.prefetch('activities', activityIds);
        const result: WorkAssignment[] = [];
        for (const value of input.values)
          result.push(
            await insert(session, 'assignments', await assignment(session, value, index)),
          );
        return result;
      });
    },
    /**
     * Expand one reusable activity into concrete assignments for a roster date. Split segments
     * share a logical duty ID.
     */
    createFromActivity(input: CommandContext & ActivityAssignmentInput) {
      return runner.run('assignments.createFromActivity', input, async (session) => {
        const activity = await session.get('activities', input.activityId);
        if (!activity.defaultSegments?.length)
          throw new WorkforceError(
            'INVALID_RECORD',
            'Activity has no default timing; create an assignment with explicit times.',
          );
        const owner = await resolveSubject(session, input, input.date);
        const root = input.id ?? JSON.stringify(['activity', input.commandId]);
        const dutyId = JSON.stringify(['activity', root]);
        const ids: string[] = [];
        for (let i = 0; i < activity.defaultSegments.length; i++)
          ids.push(activity.defaultSegments.length === 1 ? root : JSON.stringify([root, i]));
        await session.prefetch('assignments', ids);
        const result: WorkAssignment[] = [];
        for (let i = 0; i < activity.defaultSegments.length; i++) {
          const resolved = resolveWorkSegment(
            { timeZone: owner.timeZone, disambiguation: input.disambiguation ?? 'reject' },
            input.date,
            activity.defaultSegments[i]!,
          )!;
          result.push(
            await insert(session, 'assignments', {
              ...owner,
              ...resolved,
              id: ids[i]!,
              dutyId,
              activityId: activity.id,
              locationId: input.locationId,
              rosterDate: input.date,
              classificationCodes: input.classificationCodes ?? activity.classificationCodes,
              state: input.state ?? session.options.defaultAssignmentState ?? 'draft',
            }),
          );
        }
        return result;
      });
    },
    /** Publish the draft at the revision the caller reviewed; do not publish a newer unseen plan. */
    publish(
      input: CommandContext & {
        readonly id: string;
        /** Revision of the record the caller read; do not substitute a newly fetched revision after a conflict. */
        readonly expectedRevision: number;
      },
    ) {
      return runner.run('assignments.publish', input, (session) =>
        publishAssignment(session, input),
      );
    },
    /** Publish selected draft assignments using their individual expected revisions. */
    publishMany(
      input: CommandContext & {
        readonly values: readonly {
          readonly id: string;
          /** Revision of the record the caller read; do not substitute a newly fetched revision after a conflict. */
          readonly expectedRevision: number;
        }[];
      },
    ) {
      return runner.run('assignments.publishMany', input, async (session) => {
        const ids = new Set<string>();
        for (const value of input.values) {
          if (ids.has(value.id))
            throw new WorkforceError('INVALID_RECORD', 'Duplicate assignment in publication.');
          ids.add(value.id);
        }
        await session.prefetch('assignments', ids);
        const result: WorkAssignment[] = [];
        for (const value of input.values) result.push(await publishAssignment(session, value));
        return result;
      });
    },
    /**
     * Move a planned interval without altering attendance. Existing breaks shift with the start
     * unless replacement breaks are supplied.
     */
    reschedule(
      input: CommandContext & {
        readonly id: string;
        /** Revision of the record the caller read; do not substitute a newly fetched revision after a conflict. */
        readonly expectedRevision: number;
        readonly startMs: number;
        readonly endMs: number;
        readonly rosterDate?: LocalDate;
        readonly timeZone?: string;
        readonly breaks?: readonly BreakInterval[];
        readonly reason: string;
      },
    ) {
      return runner.run(
        'assignments.reschedule',
        input,
        async (session) => {
          assertText(input.reason, 'reason');
          const old = await session.get('assignments', input.id);
          editable(old);
          assertInterval(input);
          const delta = input.startMs - old.startMs;
          const breaks = input.breaks ?? shiftedBreaks(old.breaks, delta);
          return session.revise('assignments', old, input.expectedRevision, {
            ...dataOf(old),
            startMs: input.startMs,
            endMs: input.endMs,
            rosterDate:
              input.rosterDate ??
              movedRosterDate(old, input.startMs, input.timeZone ?? old.timeZone),
            timeZone: input.timeZone ?? old.timeZone,
            breaks,
          });
        },
        input.reason,
      );
    },
    /** Cancel expected work while retaining its identity and history. Existing attendance is not removed. */
    cancel(
      input: CommandContext & {
        readonly id: string;
        /** Revision of the record the caller read; do not substitute a newly fetched revision after a conflict. */
        readonly expectedRevision: number;
        readonly reason: string;
      },
    ) {
      return runner.run(
        'assignments.cancel',
        input,
        async (session) => {
          assertText(input.reason, 'reason');
          const old = await session.get('assignments', input.id);
          editable(old);
          return session.revise('assignments', old, input.expectedRevision, {
            ...dataOf(old),
            state: 'cancelled',
          });
        },
        input.reason,
      );
    },
    /** Copies one assignment to explicit new instants; callers choose how local dates move. */
    copy(
      input: CommandContext & {
        readonly sourceId: string;
        readonly id: string;
        readonly startMs: number;
        readonly endMs: number;
        readonly rosterDate?: LocalDate;
        readonly timeZone?: string;
        readonly personId?: string;
        readonly engagementId?: string;
        readonly breaks?: readonly BreakInterval[];
      },
    ) {
      return runner.run('assignments.copy', input, async (session) => {
        const source = await session.get('assignments', input.sourceId);
        editable(source);
        assertInterval(input);
        const delta = input.startMs - source.startMs;
        const personId = input.personId ?? source.personId;
        const samePerson = personId === source.personId;
        const owner = await resolveSubject(
          session,
          {
            personId,
            engagementId: input.engagementId ?? (samePerson ? source.engagementId : undefined),
            timeZone: input.timeZone ?? (samePerson ? source.timeZone : undefined),
          },
          input.startMs,
        );
        const {
          source: externalSource,
          patternId,
          occurrenceKey,
          dutyId,
          ...data
        } = dataOf(source);
        return insert(session, 'assignments', {
          ...data,
          ...owner,
          id: input.id,
          startMs: input.startMs,
          endMs: input.endMs,
          rosterDate: input.rosterDate ?? movedRosterDate(source, input.startMs, owner.timeZone),
          state: 'draft',
          breaks: input.breaks ?? shiftedBreaks(source.breaks, delta),
        });
      });
    },
    /**
     * Exchanges owners through a resumable command; recorded attendance remains attached to its
     * original person.
     */
    swap(
      input: CommandContext & {
        readonly first: {
          readonly id: string;
          /** Revision of the record the caller read; do not substitute a newly fetched revision after a conflict. */
          readonly expectedRevision: number;
        };
        readonly second: {
          readonly id: string;
          /** Revision of the record the caller read; do not substitute a newly fetched revision after a conflict. */
          readonly expectedRevision: number;
        };
        readonly reason: string;
      },
    ) {
      return runner.run(
        'assignments.swap',
        input,
        async (session) => {
          assertText(input.reason, 'reason');
          if (input.first.id === input.second.id)
            throw new WorkforceError('INVALID_RECORD', 'A swap needs two different assignments.');
          const a = await session.get('assignments', input.first.id),
            b = await session.get('assignments', input.second.id);
          editable(a);
          editable(b);
          const first = session.revise('assignments', a, input.first.expectedRevision, {
            ...dataOf(a),
            personId: b.personId,
            engagementId: b.engagementId,
          });
          const second = session.revise('assignments', b, input.second.expectedRevision, {
            ...dataOf(b),
            personId: a.personId,
            engagementId: a.engagementId,
          });
          return { first, second };
        },
        input.reason,
      );
    },
  };
}

/** Concrete planned work and its revision history. */
export type AssignmentResource = ReadResource<WorkAssignment> &
  ReturnType<typeof assignmentResource>;
