export type ErrorCode =
  | 'INVALID_INTERVAL'
  | 'INVALID_DATE'
  | 'INVALID_POLICY'
  | 'INVALID_RECORD'
  | 'AMBIGUOUS_TIME'
  | 'MISSING_REFERENCE'
  | 'NOT_FOUND'
  | 'REVISION_CONFLICT'
  | 'SNAPSHOT_CONFLICT'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INVALID_TRANSITION'
  | 'INCOMPLETE_CONTEXT'
  | 'REVIEW_BLOCKED'
  | 'LIMIT_EXCEEDED';
export class WorkforceError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'WorkforceError';
  }
}
