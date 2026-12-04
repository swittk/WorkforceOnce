import { WorkforceError } from './errors.js';
import type { CommandContext, WorkQuery } from './model.js';
import { calculateFromStore, calculationInputKey } from './calculations.js';
import { readers } from './resources.js';
import { dataOf, type Runner } from './session.js';
import { assertText } from './validation.js';
export function reviewResource(runner: Runner) {
  return {
    ...readers(runner, 'reviews'),
    approve(
      input: CommandContext & {
        readonly id: string;
        readonly query: WorkQuery;
        readonly expectedRevision?: number;
      },
    ) {
      return runner.run('reviews.approve', input, async (session) => {
        const old = await session.optional('reviews', input.id);
        if (old && (old.state !== 'reopened' || input.expectedRevision !== old.revision))
          throw new WorkforceError(
            'INVALID_TRANSITION',
            'Reopen the existing review and supply its current revision before approving again.',
          );
        if (!old && input.expectedRevision !== undefined)
          throw new WorkforceError('NOT_FOUND', 'The review does not exist.');
        const snapshot = await calculateFromStore(session, input.query);
        if (snapshot.issues.some((issue) => issue.severity === 'blocking'))
          throw new WorkforceError(
            'REVIEW_BLOCKED',
            'Resolve blocking calculation issues before approval.',
          );
        const value = {
          state: 'approved' as const,
          snapshot,
          inputKey: calculationInputKey(snapshot),
          approvedBy: input.actorId,
          approvedAtMs: session.atMs,
        };
        return old
          ? session.revise('reviews', old, input.expectedRevision!, value)
          : session.create('reviews', { ...value, id: input.id });
      });
    },
    reopen(
      input: CommandContext & {
        readonly id: string;
        readonly expectedRevision: number;
        readonly reason: string;
      },
    ) {
      return runner.run(
        'reviews.reopen',
        input,
        async (session) => {
          assertText(input.reason, 'reason');
          const old = await session.get('reviews', input.id);
          if (old.state !== 'approved')
            throw new WorkforceError(
              'INVALID_TRANSITION',
              'Only approved reviews can be reopened.',
            );
          return session.revise('reviews', old, input.expectedRevision, {
            ...dataOf(old),
            state: 'reopened',
            reopenReason: input.reason,
          });
        },
        input.reason,
      );
    },
    async status(id: string) {
      const session = runner.session();
      const review = await session.get('reviews', id);
      const current = await calculateFromStore(session, review.snapshot.query);
      return { review, stale: review.inputKey !== calculationInputKey(current), current };
    },
  };
}
