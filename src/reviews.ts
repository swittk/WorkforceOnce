import { WorkforceError, WorkforceReviewError } from './errors.js';
import type { ErrorCode } from './errors.js';
import type {
  CommandContext,
  Data,
  Interval,
  WorkCalculation,
  WorkIssue,
  WorkQuery,
  WorkReview,
} from './model.js';
import { calculateFromStore, calculationInputKey, loadWork } from './calculations.js';
import { calculatePreparedEngagements } from './accounting.js';
import { readers, type ReadResource } from './resources.js';
import { dataOf, type Runner, type Session } from './session.js';
import { assertText } from './validation.js';

/**
 * A reasoned acknowledgement of unresolved issues for the exact calculation input key. Not
 * certification of payroll eligibility.
 */
export interface ReviewAcknowledgement {
  readonly inputKey: string;
  readonly reason: string;
}
/** New review ID, or the expected revision of a reopened review, plus optional acknowledgement. */
export interface ReviewTarget {
  readonly id: string;
  /** Omit for a new review; supply the current reopened review revision for reapproval. */
  readonly expectedRevision?: number;
  /** If supplied, approve only the exact calculation the caller displayed. */
  readonly expectedInputKey?: string;
  readonly acknowledgement?: ReviewAcknowledgement;
}
/** One person/engagement target within a shared reporting period. */
export interface EngagementReviewTarget extends ReviewTarget {
  readonly personId: string;
  readonly engagementId: string;
}
/** An individual bulk-review target that could not be approved, with the reason and available issue details. */
export interface SkippedReview {
  readonly id: string;
  readonly personId: string;
  readonly engagementId: string;
  readonly code: ErrorCode;
  readonly message: string;
  readonly issues?: readonly WorkIssue[];
  readonly inputKey?: string;
}
async function saveApproval(
  session: Session,
  input: ReviewTarget,
  snapshot: WorkCalculation,
): Promise<WorkReview> {
  const old = await session.optional('reviews', input.id);
  if (old && (old.state !== 'reopened' || input.expectedRevision !== old.revision))
    throw new WorkforceError(
      'INVALID_TRANSITION',
      'Reopen the existing review and supply its current revision before approving again.',
    );
  if (!old && input.expectedRevision !== undefined)
    throw new WorkforceError('NOT_FOUND', 'The review does not exist.');
  const inputKey = calculationInputKey(snapshot);
  if (input.expectedInputKey !== undefined && input.expectedInputKey !== inputKey)
    throw new WorkforceReviewError(
      'REVISION_CONFLICT',
      'The displayed calculation has changed.',
      inputKey,
      snapshot.issues,
    );
  if (!snapshot.summaries.length)
    throw new WorkforceReviewError(
      'NO_WORK_FACTS',
      'No work facts or applicable arrangement in this period.',
      inputKey,
      snapshot.issues,
    );
  if (input.acknowledgement) {
    assertText(input.acknowledgement.reason, 'Acknowledgement reason');
    if (input.acknowledgement.inputKey !== inputKey)
      throw new WorkforceReviewError(
        'REVISION_CONFLICT',
        'The acknowledged calculation has changed.',
        inputKey,
        snapshot.issues,
      );
  } else if (snapshot.issues.some((issue) => issue.severity === 'blocking')) {
    throw new WorkforceReviewError(
      'REVIEW_BLOCKED',
      'Resolve or explicitly acknowledge the unresolved calculation issues.',
      inputKey,
      snapshot.issues,
    );
  }
  const value: Data<WorkReview> = {
    state: 'approved',
    snapshot,
    inputKey,
    approvedBy: session.command.actorId,
    approvedAtMs: session.atMs,
    ...(input.acknowledgement ? { acknowledgement: input.acknowledgement } : {}),
  };
  return old
    ? session.revise('reviews', old, input.expectedRevision!, value)
    : session.create('reviews', { ...value, id: input.id });
}
const ownerKey = (personId: string, engagementId: string) =>
  JSON.stringify([personId, engagementId]);
/** Save calculated results for human review and downstream use. */
export function reviewResource(runner: Runner) {
  return {
    ...readers(runner, 'reviews'),
    /**
     * Save an observed calculation and its exact input revisions. Blocking issues require explicit
     * acknowledgement of that calculation; reapproval requires reopening first.
     * expectedInputKey optionally binds approval to the displayed calculation.
     * Empty targets reject with NO_WORK_FACTS; calculation rejections carry current issues and inputKey.
     */
    approve(input: CommandContext & ReviewTarget & { readonly query: WorkQuery }) {
      return runner.run(
        'reviews.approve',
        input,
        async (session) =>
          saveApproval(session, input, await calculateFromStore(session, input.query)),
        input.acknowledgement?.reason,
      );
    },
    /**
     * Publish ready engagement reviews independently; unresolved targets are reported, not silently
     * approved.
     */
    approveMany(
      input: CommandContext & Interval & { readonly values: readonly EngagementReviewTarget[] },
    ) {
      return runner.run('reviews.approveMany', input, async (session) => {
        const ids = new Set<string>(),
          people = new Set<string>(),
          engagements = new Set<string>();
        const targets = new Map<string, EngagementReviewTarget>();
        for (const value of input.values) {
          assertText(value.id, 'Review identity');
          assertText(value.personId, 'personId');
          assertText(value.engagementId, 'engagementId');
          const key = ownerKey(value.personId, value.engagementId);
          if (ids.has(value.id) || targets.has(key))
            throw new WorkforceError(
              'INVALID_RECORD',
              'Duplicate review identity or engagement in batch.',
            );
          ids.add(value.id);
          people.add(value.personId);
          engagements.add(value.engagementId);
          targets.set(key, value);
        }
        const query = {
          startMs: input.startMs,
          endMs: input.endMs,
          personIds: [...people],
          engagementIds: [...engagements],
        };
        const { facts, plan } = await loadWork(session, query);
        await session.prefetch('reviews', ids);
        const approved: WorkReview[] = [],
          skipped: SkippedReview[] = [];
        for (const snapshot of calculatePreparedEngagements(facts, plan)) {
          const personId = snapshot.query.personIds[0]!,
            engagementId = snapshot.query.engagementIds![0]!;
          const key = ownerKey(personId, engagementId);
          const target = targets.get(key);
          if (!target) continue;
          targets.delete(key);
          try {
            approved.push(await saveApproval(session, target, snapshot));
          } catch (error) {
            if (
              !(error instanceof WorkforceError) ||
              (error.code !== 'NO_WORK_FACTS' &&
                error.code !== 'REVIEW_BLOCKED' &&
                error.code !== 'REVISION_CONFLICT' &&
                error.code !== 'INVALID_TRANSITION' &&
                error.code !== 'NOT_FOUND')
            )
              throw error;
            skipped.push({
              id: target.id,
              personId,
              engagementId,
              code: error.code,
              message: error.message,
              issues: snapshot.issues,
              inputKey:
                error instanceof WorkforceReviewError
                  ? error.inputKey
                  : calculationInputKey(snapshot),
            });
          }
        }
        for (const target of targets.values())
          skipped.push({
            id: target.id,
            personId: target.personId,
            engagementId: target.engagementId,
            code: 'NO_WORK_FACTS',
            message: 'No work facts or applicable arrangement in this period.',
          });
        return { approved, skipped };
      });
    },
    /**
     * Reopen an approved review at its current revision, preserving the previously approved
     * snapshot in history.
     */
    reopen(
      input: CommandContext & {
        readonly id: string;
        /** Revision of the saved review being reopened; not the calculation input key. */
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
    /**
     * Recalculate the review query and compare exact input identity with the saved result. Does not
     * update the review; inspect state as well as stale. currentInputKey belongs
     * to the returned current calculation and can be used for the next approval.
     */
    async status(id: string) {
      const session = runner.session();
      const review = await session.get('reviews', id);
      const current = await calculateFromStore(session, review.snapshot.query);
      const currentInputKey = calculationInputKey(current);
      return { review, stale: review.inputKey !== currentInputKey, current, currentInputKey };
    },
  };
}

/** Save calculated results for human review and downstream use. */
export type ReviewResource = ReadResource<WorkReview> & ReturnType<typeof reviewResource>;
