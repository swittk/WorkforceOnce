import type { WorkIssue } from './model.js';

/** Stable domain error codes for application-level handling; do not parse error message text. */
export type ErrorCode =
  | 'INVALID_INTERVAL'
  | 'INVALID_DATE'
  | 'INVALID_POLICY'
  | 'INVALID_RECORD'
  | 'AMBIGUOUS_TIME'
  | 'MISSING_REFERENCE'
  | 'NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'WRITE_INTERRUPTED'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INVALID_TRANSITION'
  | 'INCOMPLETE_CONTEXT'
  | 'REVIEW_BLOCKED'
  | 'NO_WORK_FACTS'
  | 'INSUFFICIENT_LEAVE_BALANCE'
  | 'LIMIT_EXCEEDED';
/**
 * Rejected operation or invalid domain input. Calculation discrepancies are returned separately as
 * WorkIssue values.
 */
export class WorkforceError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'WorkforceError';
  }
}

/** Rejection of an observed calculation, with the exact current evidence.
 * A caller may present issues immediately without another calculation.
 * This does not establish a cross-command snapshot or authorize bypassing issues. */
export class WorkforceReviewError extends WorkforceError {
  declare readonly code: 'REVIEW_BLOCKED' | 'REVISION_CONFLICT' | 'NO_WORK_FACTS';
  constructor(
    code: 'REVIEW_BLOCKED' | 'REVISION_CONFLICT' | 'NO_WORK_FACTS',
    message: string,
    /** Key of the calculation that actually failed the approval check. */
    readonly inputKey: string,
    /** All current reconciliation issues, including any blocking ones. */
    readonly issues: readonly WorkIssue[],
  ) {
    super(code, message);
    this.name = 'WorkforceReviewError';
  }
}

/** A prepared command remains retryable. Only the confirmed prefix is known to have applied. */
export class WorkforceCommandError extends WorkforceError {
  constructor(
    readonly commandId: string,
    readonly confirmedWrites: number,
    readonly totalWrites: number,
    cause: unknown,
  ) {
    super(
      cause instanceof WorkforceError ? cause.code : 'WRITE_INTERRUPTED',
      'Command interrupted after ' +
        confirmedWrites +
        '/' +
        totalWrites +
        ' confirmed writes: ' +
        (cause instanceof Error ? cause.message : String(cause)),
    );
    this.name = 'WorkforceCommandError';
    this.cause = cause;
  }
}
