import type {
  Workforce,
  WorkforceQuery,
  QueryInclude,
  WorkIssueCode,
  ConstraintFinding,
  WorkSummary,
  WorkEntry,
} from '../dist/index.js';
import { WorkforceReviewError, groupWorkIssues } from '../dist/index.js';

declare const w: Workforce;
declare const base: Omit<WorkforceQuery, 'include'>;
declare const dynamic: QueryInclude[];
declare const either: 'assignments' | 'attendance';
declare const optional: WorkforceQuery;

async function consume() {
  const normal = await w.query(base);
  const totals: readonly WorkSummary[] = normal.summaries;
  normal.assignments.length;
  normal.context.startMs;
  normal.inputs.length;
  // @ts-expect-error Entries are not guaranteed by default.
  normal.entries.length;
  const selected = await w.query({ ...base, include: ['entries', 'summaries'] });
  const entries: readonly WorkEntry[] = selected.entries;
  selected.summaries.length;
  selected.inputs.length;
  selected.context.endMs;
  // @ts-expect-error The caller did not request this view.
  selected.attendance.length;
  const raw = await w.query({ ...base, include: ['assignments'] });
  raw.assignments.length;
  // @ts-expect-error Raw-only query has no guaranteed accounting context.
  raw.context.startMs;
  const computed = await w.query({ ...base, include: dynamic });
  // @ts-expect-error Dynamic selection cannot guarantee a particular view.
  computed.summaries.length;
  const mixed = await w.query({ ...base, include: [either, 'issues'] });
  mixed.issues.length;
  mixed.context.startMs;
  // @ts-expect-error A union-typed tuple item is not a guarantee of this one view.
  mixed.assignments.length;
  const unknown = await w.query(optional);
  // @ts-expect-error Optional include in an annotated input is not a default guarantee.
  unknown.summaries.length;
  const empty = await w.query({ ...base, include: [] });
  // @ts-expect-error Empty selection has no guaranteed summary.
  empty.summaries.length;
  const code: WorkIssueCode = 'missing-arrangement';
  // @ts-expect-error Misspelled domain issue code.
  const invalid: WorkIssueCode = 'missing-arrangment';
  const checked = await w.constraints.check({
    ...base,
    source: 'actual',
    rules: { minimumRestMinutes: 600 },
  });
  const finding: ConstraintFinding = checked.findings[0]!;
  finding.sourceIds.length;
  // @ts-expect-error Constraint evaluation carries no enforcement severity.
  finding.severity;
  try {
    await w.reviews.approve({
      commandId: 'review',
      id: 'review',
      query: base,
      expectedInputKey: 'shown',
    });
  } catch (error) {
    if (error instanceof WorkforceReviewError) {
      groupWorkIssues(error.issues);
      const key: string = error.inputKey;
    }
  }
  return { totals, entries, code };
}
