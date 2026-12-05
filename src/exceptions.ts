import { WorkforceError } from './errors.js';
import type { CommandContext, CreateInput, WorkException } from './model.js';
import { readers, insert, type ReadResource } from './resources.js';
import { dataOf, type Runner } from './session.js';
import { assertText } from './validation.js';
import { resolveSubject } from './subject.js';
import { LEAVE_PREFIX } from './leave-ledger.js';
/** Explicit leave or absence, either an exact interval or an exclusive local-date range. */
export type ExceptionInput = Omit<
  CreateInput<WorkException>,
  'state' | 'engagementId' | 'period' | 'code' | 'leaveBalance'
> & {
  readonly engagementId?: string;
  readonly code?: string;
  readonly state?: 'requested' | 'approved';
  readonly period:
    | Extract<WorkException['period'], { kind: 'interval' }>
    | (Omit<Extract<WorkException['period'], { kind: 'dates' }>, 'timeZone'> & {
        readonly timeZone?: string;
      });
};
/** Explicit leave and absence records and their approval transitions. */
export function exceptionResource(runner: Runner) {
  function transition(
    operation: string,
    input: CommandContext & {
      readonly id: string;
      /** Revision of the record the caller read; do not substitute a newly fetched revision after a conflict. */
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
    /**
     * Record leave or absence as an exact interval or local-date range. Leave defaults to
     * requested; absence defaults to approved. Date-based quantities use expected work, not 24-hour
     * days. Supply paid explicitly; a leave request is not implicitly unpaid.
     */
    record(input: CommandContext & ExceptionInput) {
      const { commandId, actorId, ...value } = input;
      return runner.run('exceptions.record', input, async (session) => {
        if (value.id.startsWith(LEAVE_PREFIX))
          throw new WorkforceError(
            'INVALID_RECORD',
            'Tracked leave must be created through leaveBalances.request.',
          );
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
          state: value.state ?? (value.type === 'leave' ? 'requested' : 'approved'),
        });
      });
    },
    /**
     * Approve a requested exception, making it eligible for accounting. Requires the current
     * revision and a reason.
     */
    approve(
      input: CommandContext & {
        readonly id: string;
        /** Revision of the record the caller read; do not substitute a newly fetched revision after a conflict. */
        readonly expectedRevision: number;
        readonly reason: string;
      },
    ) {
      return transition('approve', input, 'approved');
    },
    /** Reject a requested exception without deleting the original record. */
    reject(
      input: CommandContext & {
        readonly id: string;
        /** Revision of the record the caller read; do not substitute a newly fetched revision after a conflict. */
        readonly expectedRevision: number;
        readonly reason: string;
      },
    ) {
      return transition('reject', input, 'rejected');
    },
    /** Cancel a requested or approved exception with a reason, retaining its history. */
    cancel(
      input: CommandContext & {
        readonly id: string;
        /** Revision of the record the caller read; do not substitute a newly fetched revision after a conflict. */
        readonly expectedRevision: number;
        readonly reason: string;
      },
    ) {
      return transition('cancel', input, 'cancelled');
    },
  };
}

/** Explicit leave and absence records and their approval transitions. */
export type ExceptionResource = ReadResource<WorkException> & ReturnType<typeof exceptionResource>;
