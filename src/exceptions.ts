import { WorkforceError } from './errors.js';
import type { CommandContext, CreateInput, WorkException } from './model.js';
import { readers, insert } from './resources.js';
import { dataOf, type Runner } from './session.js';
import { assertText } from './validation.js';
export type ExceptionInput = Omit<CreateInput<WorkException>, 'state'>;
export function exceptionResource(runner: Runner) {
  function transition(
    operation: string,
    input: CommandContext & {
      readonly id: string;
      readonly expectedRevision: number;
      readonly reason: string;
    },
    state: WorkException['state'],
  ) {
    return runner.run(
      'exceptions.' + operation,
      input,
      async (session) => {
        assertText(input.reason, 'reason');
        const old = await session.get('exceptions', input.id);
        if (
          state === 'cancelled'
            ? old.state !== 'requested' && old.state !== 'approved'
            : old.state !== 'requested'
        )
          throw new WorkforceError(
            'INVALID_TRANSITION',
            'Exception is not in a state that permits this transition.',
          );
        return session.revise('exceptions', old, input.expectedRevision, { ...dataOf(old), state });
      },
      input.reason,
    );
  }
  return {
    ...readers(runner, 'exceptions'),
    record(input: CommandContext & ExceptionInput) {
      const { commandId, actorId, ...value } = input;
      return runner.run('exceptions.record', input, (session) =>
        insert(session, 'exceptions', {
          ...value,
          state: value.type === 'leave' ? 'requested' : 'approved',
        }),
      );
    },
    approve(
      input: CommandContext & {
        readonly id: string;
        readonly expectedRevision: number;
        readonly reason: string;
      },
    ) {
      return transition('approve', input, 'approved');
    },
    reject(
      input: CommandContext & {
        readonly id: string;
        readonly expectedRevision: number;
        readonly reason: string;
      },
    ) {
      return transition('reject', input, 'rejected');
    },
    cancel(
      input: CommandContext & {
        readonly id: string;
        readonly expectedRevision: number;
        readonly reason: string;
      },
    ) {
      return transition('cancel', input, 'cancelled');
    },
  };
}
