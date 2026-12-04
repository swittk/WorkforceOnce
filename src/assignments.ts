import { WorkforceError } from './errors.js';
import type { BreakInterval, CommandContext, CreateInput, WorkAssignment } from './model.js';
import { readers, insert } from './resources.js';
import { dataOf, type Runner } from './session.js';
import { assertText } from './validation.js';

export type AssignmentInput = Omit<
  CreateInput<WorkAssignment>,
  'kind' | 'breaks' | 'classificationCodes' | 'state'
> & {
  readonly kind?: WorkAssignment['kind'];
  readonly breaks?: readonly BreakInterval[];
  readonly classificationCodes?: readonly string[];
  readonly state?: 'draft' | 'published';
};
function assignment(input: AssignmentInput): CreateInput<WorkAssignment> {
  return {
    ...input,
    kind: input.kind ?? 'active',
    breaks: input.breaks ?? [],
    classificationCodes: input.classificationCodes ?? [],
    state: input.state ?? 'draft',
  };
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
export function assignmentResource(runner: Runner) {
  return {
    ...readers(runner, 'assignments'),
    create(input: CommandContext & AssignmentInput) {
      const { commandId, actorId, ...value } = input;
      return runner.run('assignments.create', input, (session) =>
        insert(session, 'assignments', assignment(value)),
      );
    },
    createMany(input: CommandContext & { readonly values: readonly AssignmentInput[] }) {
      return runner.run('assignments.createMany', input, async (session) => {
        const result: WorkAssignment[] = [];
        for (const value of input.values)
          result.push(await insert(session, 'assignments', assignment(value)));
        return result;
      });
    },
    publish(input: CommandContext & { readonly id: string; readonly expectedRevision: number }) {
      return runner.run('assignments.publish', input, async (session) => {
        const old = await session.get('assignments', input.id);
        editable(old);
        if (old.state !== 'draft')
          throw new WorkforceError(
            'INVALID_TRANSITION',
            'Only draft assignments can be published.',
          );
        return session.revise('assignments', old, input.expectedRevision, {
          ...dataOf(old),
          state: 'published',
        });
      });
    },
    reschedule(
      input: CommandContext & {
        readonly id: string;
        readonly expectedRevision: number;
        readonly startMs: number;
        readonly endMs: number;
        readonly rosterDate: string;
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
          const delta = input.startMs - old.startMs;
          const breaks = input.breaks ?? shiftedBreaks(old.breaks, delta);
          return session.revise('assignments', old, input.expectedRevision, {
            ...dataOf(old),
            startMs: input.startMs,
            endMs: input.endMs,
            rosterDate: input.rosterDate,
            breaks,
          });
        },
        input.reason,
      );
    },
    cancel(
      input: CommandContext & {
        readonly id: string;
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
        readonly rosterDate: string;
        readonly personId?: string;
        readonly engagementId?: string;
        readonly breaks?: readonly BreakInterval[];
      },
    ) {
      return runner.run('assignments.copy', input, async (session) => {
        const source = await session.get('assignments', input.sourceId);
        editable(source);
        const delta = input.startMs - source.startMs;
        const { source: externalSource, patternId, occurrenceKey, ...data } = dataOf(source);
        return insert(session, 'assignments', {
          ...data,
          id: input.id,
          personId: input.personId ?? source.personId,
          engagementId: input.engagementId ?? source.engagementId,
          startMs: input.startMs,
          endMs: input.endMs,
          rosterDate: input.rosterDate,
          state: 'draft',
          breaks: input.breaks ?? shiftedBreaks(source.breaks, delta),
        });
      });
    },
    /** Exchanges owners atomically; recorded attendance remains attached to its original person. */
    swap(
      input: CommandContext & {
        readonly first: { readonly id: string; readonly expectedRevision: number };
        readonly second: { readonly id: string; readonly expectedRevision: number };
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
