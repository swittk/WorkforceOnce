import { WorkforceError } from './errors.js';
import type { CommandContext, CreateInput, WorkException } from './model.js';
import { readers, insert } from './resources.js';
import { dataOf, type Runner } from './session.js';
import { assertText } from './validation.js';
import { resolveSubject } from './subject.js';
export type ExceptionInput = Omit<
  CreateInput<WorkException>,
  'state' | 'engagementId' | 'period' | 'paid' | 'code'
> & {
  readonly engagementId?: string;
  readonly code?: string;
  readonly paid?: boolean;
  readonly state?: 'requested' | 'approved';
  readonly period:
    | Extract<WorkException['period'], { kind: 'interval' }>
    | (Omit<Extract<WorkException['period'], { kind: 'dates' }>, 'timeZone'> & {
        readonly timeZone?: string;
      });
};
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
      return runner.run('exceptions.record', input, async (session) => {
        const period = value.period;
        const owner = await resolveSubject(
          session,
          {
            personId: value.personId,
            engagementId: value.engagementId,
            timeZone:
              period.kind === 'dates'
                ? period.timeZone
                : (session.options.defaultTimeZone ?? 'UTC'),
          },
          period.kind === 'dates' ? period.startDate : period.startMs,
        );
        return insert(session, 'exceptions', {
          ...value,
          engagementId: owner.engagementId,
          period: period.kind === 'dates' ? { ...period, timeZone: owner.timeZone } : period,
          code: value.code ?? value.type,
          paid: value.paid ?? false,
          state: value.state ?? (value.type === 'leave' ? 'requested' : 'approved'),
        });
      });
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
