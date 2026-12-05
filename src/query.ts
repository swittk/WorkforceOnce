import type {
  InputReference,
  PersonWorkSummary,
  Interval,
  WorkAssignment,
  WorkEntry,
  WorkException,
  WorkIssue,
  WorkQuery,
  WorkRecord,
  WorkSummary,
} from './model.js';
import type { StoreQuery } from './storage.js';
import type { Runner } from './session.js';
import { loadWork } from './calculations.js';
import { calculatePreparedWork } from './accounting.js';
import { prepareSelector } from './store-selectors.js';
import { assertInterval, assertText } from './validation.js';

/** Views to include in a composed query; omit include for the usual roster and summary views. */
export type QueryInclude =
  | 'assignments'
  | 'attendance'
  | 'exceptions'
  | 'entries'
  | 'summaries'
  | 'personSummaries'
  | 'issues';
/** Combine raw roster/attendance views and calculated results for a common period. */
export interface WorkforceQuery extends WorkQuery {
  readonly include?: readonly QueryInclude[];
  /** Raw view selectors only; accounting always sees complete selected engagements. */
  readonly rawFilters?: {
    readonly activityIds?: readonly string[];
    readonly locationIds?: readonly string[];
    readonly assignmentStates?: readonly WorkAssignment['state'][];
    readonly attendanceStates?: readonly WorkRecord['state'][];
    readonly exceptionStates?: readonly WorkException['state'][];
  };
}
/** Only requested views are returned. Accounting views also include context and input references. */
export interface WorkforceQueryResult {
  readonly assignments?: readonly WorkAssignment[];
  readonly attendance?: readonly WorkRecord[];
  readonly exceptions?: readonly WorkException[];
  readonly entries?: readonly WorkEntry[];
  readonly summaries?: readonly WorkSummary[];
  readonly personSummaries?: readonly PersonWorkSummary[];
  readonly issues?: readonly WorkIssue[];
  readonly context?: Interval;
  readonly inputs?: readonly InputReference[];
}
function selectRows<T extends WorkAssignment | WorkRecord | WorkException>(
  rows: readonly T[],
  query: StoreQuery,
): T[] {
  const matches = prepareSelector(query).matches;
  const output: T[] = [];
  for (const row of rows) if (matches(row)) output.push(row);
  output.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return output;
}
/** Create the composed query function, sharing fetched facts across requested views. */
export function queryResource(runner: Runner): QueryResource {
  /** Load selected views together. Raw location/activity filters never narrow accounting evidence. */
  const queryViews = async (input: WorkforceQuery): Promise<WorkforceQueryResult> => {
    const query: WorkQuery = {
      startMs: input.startMs,
      endMs: input.endMs,
      personIds: input.personIds,
      engagementIds: input.engagementIds,
    };
    assertInterval(query);
    for (const id of query.personIds) assertText(id, 'personId');
    const include = new Set<QueryInclude>(
      input.include ?? [
        'assignments',
        'attendance',
        'exceptions',
        'summaries',
        'personSummaries',
        'issues',
      ],
    );
    const session = runner.session();
    const common = {
      personIds: query.personIds,
      engagementIds: query.engagementIds,
      overlap: { startMs: query.startMs, endMs: query.endMs },
    };
    const dimensions = {
      activityIds: input.rawFilters?.activityIds,
      locationIds: input.rawFilters?.locationIds,
    };
    const assignmentQuery = {
      table: 'assignments',
      ...common,
      ...dimensions,
      states: input.rawFilters?.assignmentStates,
    } as const;
    const recordQuery = {
      table: 'records',
      ...common,
      ...dimensions,
      states: input.rawFilters?.attendanceStates,
    } as const;
    const exceptionQuery = {
      table: 'exceptions',
      ...common,
      states: input.rawFilters?.exceptionStates,
    } as const;
    const output: { -readonly [K in keyof WorkforceQueryResult]: WorkforceQueryResult[K] } = {};
    if (
      include.has('entries') ||
      include.has('summaries') ||
      include.has('personSummaries') ||
      include.has('issues')
    ) {
      const { facts, plan, complete } = await loadWork(session, query);
      const calculation = calculatePreparedWork(facts, plan, complete, include.has('entries'));
      if (include.has('assignments'))
        output.assignments = selectRows(facts.assignments, assignmentQuery);
      if (include.has('attendance')) output.attendance = selectRows(facts.records, recordQuery);
      if (include.has('exceptions'))
        output.exceptions = selectRows(facts.exceptions, exceptionQuery);
      if (include.has('entries')) output.entries = calculation.entries;
      if (include.has('summaries')) output.summaries = calculation.summaries;
      if (include.has('personSummaries')) output.personSummaries = calculation.personSummaries;
      if (include.has('issues')) output.issues = calculation.issues;
      output.context = calculation.context;
      output.inputs = calculation.inputs;
    } else {
      const reads: Record<string, StoreQuery> = Object.create(null);
      if (include.has('assignments')) reads.assignments = assignmentQuery;
      if (include.has('attendance')) reads.attendance = recordQuery;
      if (include.has('exceptions')) reads.exceptions = exceptionQuery;
      const rows = await session.findBatch(reads);
      if (include.has('assignments')) output.assignments = rows.assignments as WorkAssignment[];
      if (include.has('attendance')) output.attendance = rows.attendance as WorkRecord[];
      if (include.has('exceptions')) output.exceptions = rows.exceptions as WorkException[];
    }
    return output;
  };
  return queryViews as QueryResource;
}

/** Views the default composed query always supplies (all except entries). */
export type DefaultWorkforceQueryResult = WorkforceQueryResult &
  Required<Pick<WorkforceQueryResult, Exclude<QueryInclude, 'entries'> | 'context' | 'inputs'>>;

type AccountingView = 'entries' | 'summaries' | 'personSummaries' | 'issues';
type IncludesView<I extends readonly QueryInclude[], K extends QueryInclude> = I extends readonly [
  infer First extends QueryInclude,
  ...infer Rest extends QueryInclude[],
]
  ? [First] extends [K]
    ? true
    : IncludesView<Rest, K>
  : false;
type GuaranteedViews<I extends readonly QueryInclude[]> = {
  [K in QueryInclude]: IncludesView<I, K> extends true ? K : never;
}[QueryInclude];

/** Literal selections have non-optional requested views. A runtime-selected
 * array retains optional fields rather than falsely promising every possible
 * view. Context and inputs are guaranteed when a tuple includes an accounting view. */
export type SelectedWorkforceQueryResult<I extends readonly QueryInclude[]> = WorkforceQueryResult &
  Required<
    Pick<
      WorkforceQueryResult,
      | GuaranteedViews<I>
      | (IncludesView<I, AccountingView> extends true ? 'context' | 'inputs' : never)
    >
  >;

/** Composed read-only roster and accounting query. */
export interface QueryResource {
  /** Default roster, attendance, leave, summary and issue views. */
  (input: WorkforceQuery & { readonly include?: undefined }): Promise<DefaultWorkforceQueryResult>;
  /** Requested literal views are present, even if their arrays are empty. */
  <const I extends readonly QueryInclude[]>(
    input: WorkforceQuery & { readonly include: I },
  ): Promise<SelectedWorkforceQueryResult<I>>;
  /** Dynamic selection; check optional fields before using them. */
  (input: WorkforceQuery): Promise<WorkforceQueryResult>;
}
