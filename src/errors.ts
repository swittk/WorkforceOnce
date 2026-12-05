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
