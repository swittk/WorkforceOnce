import type {
  Interval,
  InputReference,
  WorkAssignment,
  WorkException,
  WorkKind,
  WorkQuery,
} from './model.js';
import type { Runner } from './session.js';
import { WorkforceError } from './errors.js';
import {
  assertInterval,
  subtractIntervals,
  unionIntervals,
  intersectIntervals,
} from './intervals.js';
import { AccountingDates } from './accounting-dates.js';
import { intersectSortedIntervals } from './accounting-sweep.js';
import { exceptionRange, compareText } from './accounting-context.js';
import { availabilityIntervals, type AvailabilityWindow } from './availability.js';

/** An optional person-wide or relationship-specific availability restriction.
 * Omitted available means unrestricted; an explicitly empty list means never
 * available. Unavailable windows override available windows. */
export interface PlanningAvailability {
  readonly personId: string;
  readonly engagementId?: string;
  readonly available?: readonly AvailabilityWindow[];
  readonly unavailable?: readonly AvailabilityWindow[];
}

/** Caller-owned qualifications or other person attributes valid for this query.
 * Assignment labels do not establish a person's qualifications. */
export interface PlanningPersonTags {
  readonly personId: string;
  readonly codes: readonly string[];
}

/** Conditions are ANDed. Required assignment codes must all be on the same
 * assignment, not spread across simultaneous records. */
export interface PlanningSelector {
  readonly activityId?: string;
  readonly locationId?: string;
  readonly kind?: WorkKind;
  readonly engagementId?: string;
  readonly requiredAssignmentCodes?: readonly string[];
}

/** Selected assignments must be held by a person with all required codes. */
export interface QualificationRequirement {
  readonly id: string;
  readonly select?: PlanningSelector;
  readonly requiredPersonCodes: readonly string[];
}

/** An independent minimum headcount over a physical interval.
 * Omitted select.kind means active work. No automatic staff allocation. */
export interface StaffingRequirement extends Interval {
  readonly id: string;
  readonly minimumPeople: number;
  readonly select?: PlanningSelector;
  readonly requiredPersonCodes?: readonly string[];
}

export interface PlanningQuery extends WorkQuery {
  /** Include draft plans as well as published plans; defaults to true. */
  readonly includeDrafts?: boolean;
  /** Person-wide and engagement-specific restrictions both apply. */
  readonly availability?: readonly PlanningAvailability[];
  readonly personTags?: readonly PlanningPersonTags[];
  readonly qualifications?: readonly QualificationRequirement[];
  readonly staffing?: readonly StaffingRequirement[];
  /** Detect overlapping active work for the same person; defaults to true.
   * Standby remains independent and is not treated as conflicting active work. */
  readonly checkOverlaps?: boolean;
  /** Check approved leave/absence in the same engagement; defaults to true.
   * Such intervals do not contribute eligible coverage. */
  readonly checkExceptions?: boolean;
}

/** A resolved proposed assignment can be evaluated without saving it.
 * Stored assignments also provide a revision for returned input references. */
export type PlanningAssignment = Pick<
  WorkAssignment,
  | 'id'
  | 'personId'
  | 'engagementId'
  | 'startMs'
  | 'endMs'
  | 'kind'
  | 'activityId'
  | 'locationId'
  | 'breaks'
  | 'classificationCodes'
  | 'state'
> & { readonly revision?: number };

interface PersonFinding {
  readonly personId: string;
  readonly interval: Interval;
  readonly assignmentIds: readonly string[];
}
export type PlanningFinding =
  | (PersonFinding & { readonly code: 'assignment-overlap' })
  | (PersonFinding & { readonly code: 'outside-availability'; readonly engagementId: string })
  | (PersonFinding & {
      readonly code: 'approved-exception-overlap';
      readonly engagementId: string;
      readonly exceptionIds: readonly string[];
    })
  | (PersonFinding & {
      readonly code: 'missing-qualification';
      readonly engagementId: string;
      readonly requirementId: string;
      readonly missingCodes: readonly string[];
    })
  | {
      readonly code: 'staffing-shortfall';
      readonly requirementId: string;
      readonly interval: Interval;
      readonly missingPeople: number;
    };

export type PlanningFindingCode = PlanningFinding['code'];

/** Counts are distinct people, not assignment records. Planned counts include
 * matching active/standby pieces after breaks. Eligible counts also respect
 * availability, approved exceptions and qualification requirements. */
export interface StaffingSlice extends Interval {
  readonly plannedPeople: number;
  readonly eligiblePeople: number;
  readonly missingPeople: number;
}
export interface StaffingCoverage {
  readonly requirementId: string;
  readonly minimumPeople: number;
  /** Complete clipped requirement, including zero coverage. Adjacent slices
   * with identical counts coalesce even if the individuals change. */
  readonly slices: readonly StaffingSlice[];
}
export interface PlanningResult {
  readonly findings: readonly PlanningFinding[];
  readonly coverage: readonly StaffingCoverage[];
  /** Persisted workforce inputs considered in this check; caller-owned facts are not versioned here. */
  readonly inputs: readonly InputReference[];
}
type Restriction = {
  readonly available?: readonly Interval[];
  readonly unavailable: readonly Interval[];
};
type ExceptionWindow = Interval & { readonly id: string };
interface Plan extends Interval {
  readonly assignment: PlanningAssignment;
  readonly pieces: readonly Interval[];
  eligible: readonly Interval[];
  readonly tags: ReadonlySet<string>;
  readonly codes: ReadonlySet<string>;
}

const EMPTY_CODES: ReadonlySet<string> = new Set();
const EMPTY_INTERVALS: readonly Interval[] = [];
function add<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  let list = map.get(key);
  if (!list) {
    list = [];
    map.set(key, list);
  }
  list.push(value);
}
function clipped(a: Interval, b: Interval): Interval | undefined {
  const startMs = Math.max(a.startMs, b.startMs),
    endMs = Math.min(a.endMs, b.endMs);
  return startMs < endMs ? { startMs, endMs } : undefined;
}
function ownerKey(personId: string, engagementId?: string): string {
  return JSON.stringify([personId, engagementId]);
}
function missingCodes(
  required: readonly string[] | undefined,
  actual: ReadonlySet<string>,
): string[] {
  const missing = new Set<string>();
  for (const code of required ?? []) if (!actual.has(code)) missing.add(code);
  return [...missing];
}
function matchesCodes(
  required: readonly string[] | undefined,
  actual: ReadonlySet<string>,
): boolean {
  for (const code of required ?? []) if (!actual.has(code)) return false;
  return true;
}
function matches(plan: Plan, select: PlanningSelector | undefined, kind?: WorkKind): boolean {
  const row = plan.assignment;
  return (
    (kind === undefined || row.kind === kind) &&
    (select?.engagementId === undefined || row.engagementId === select.engagementId) &&
    (select?.activityId === undefined || row.activityId === select.activityId) &&
    (select?.locationId === undefined || row.locationId === select.locationId) &&
    matchesCodes(select?.requiredAssignmentCodes, plan.codes)
  );
}

/** Reusable time lookup over selected plans. The prefix-end index skips old
 * nonoverlapping plans even when assignments vary substantially in duration. */
class IntervalBucket<T extends Interval> {
  private ends?: Float64Array;
  constructor(readonly items: T[]) {}
  *overlapping(period: Interval): IterableIterator<T> {
    if (!this.ends) {
      this.items.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
      const ends = new Float64Array(this.items.length);
      let max = -Infinity;
      for (let i = 0; i < this.items.length; i++) {
        max = Math.max(max, this.items[i]!.endMs);
        ends[i] = max;
      }
      this.ends = ends;
    }
    let lo = 0,
      hi = this.items.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.ends[mid]! <= period.startMs) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < this.items.length; i++) {
      const plan = this.items[i]!;
      if (plan.startMs >= period.endMs) break;
      if (plan.endMs > period.startMs) yield plan;
    }
  }
}
const dimensions = ['kind', 'engagementId', 'activityId', 'locationId'] as const;
type Dimension = (typeof dimensions)[number];
class PlanIndex {
  private readonly buckets = new Map<Dimension, Map<string, IntervalBucket<Plan>>>();
  private readonly all: IntervalBucket<Plan>;
  constructor(plans: Plan[], query: PlanningQuery) {
    this.all = new IntervalBucket(plans);
    const use = (select: PlanningSelector | undefined, staffing: boolean) => {
      for (const dimension of dimensions)
        if (select?.[dimension] !== undefined || (dimension === 'kind' && staffing))
          if (!this.buckets.has(dimension)) this.buckets.set(dimension, new Map());
    };
    for (const requirement of query.staffing ?? []) use(requirement.select, true);
    for (const requirement of query.qualifications ?? []) use(requirement.select, false);
    for (const plan of plans) {
      for (const [dimension, buckets] of this.buckets) {
        const value = plan.assignment[dimension];
        if (value === undefined) continue;
        let bucket = buckets.get(value);
        if (!bucket) {
          bucket = new IntervalBucket<Plan>([]);
          buckets.set(value, bucket);
        }
        bucket.items.push(plan);
      }
    }
  }
  *select(period: Interval, select?: PlanningSelector, kind?: WorkKind): IterableIterator<Plan> {
    let bucket = this.all;
    for (const dimension of dimensions) {
      const value = dimension === 'kind' ? kind : select?.[dimension];
      if (value === undefined) continue;
      const candidate = this.buckets.get(dimension)?.get(value);
      if (!candidate) return;
      if (candidate.items.length < bucket.items.length) bucket = candidate;
    }
    for (const plan of bucket.overlapping(period)) if (matches(plan, select, kind)) yield plan;
  }
}
type Edge = {
  readonly at: number;
  readonly key: string;
  readonly change: 1 | -1;
  readonly mask: 1 | 2 | 3;
};
function addEdges(
  edges: Edge[],
  pieces: readonly Interval[],
  period: Interval,
  key: string,
  mask: 1 | 2 | 3,
): void {
  for (const piece of pieces) {
    const startMs = Math.max(piece.startMs, period.startMs),
      endMs = Math.min(piece.endMs, period.endMs);
    if (startMs < endMs) {
      edges.push({ at: startMs, key, change: 1, mask });
      edges.push({ at: endMs, key, change: -1, mask });
    }
  }
}
function changeCount(counts: Map<string, number>, edge: Edge): void {
  const count = (counts.get(edge.key) ?? 0) + edge.change;
  if (count === 0) counts.delete(edge.key);
  else counts.set(edge.key, count);
}
/** Exact half-open endpoint sweep. Reuse nominal counts when every selected
 * contribution is eligible, and emit one shared edge for identical pieces. */
function sweep(
  edges: Edge[],
  period: Interval,
  separate: boolean,
  emit: (
    startMs: number,
    endMs: number,
    planned: ReadonlyMap<string, number>,
    eligible: ReadonlyMap<string, number>,
  ) => void,
): void {
  edges.sort((a, b) => a.at - b.at || a.change - b.change);
  const planned = new Map<string, number>(),
    eligible = separate ? new Map<string, number>() : planned;
  let cursor = period.startMs,
    i = 0;
  while (i < edges.length) {
    const at = edges[i]!.at;
    if (cursor < at) emit(cursor, at, planned, eligible);
    while (i < edges.length && edges[i]!.at === at) {
      const edge = edges[i++]!;
      if (edge.mask & 1) changeCount(planned, edge);
      if (separate && edge.mask & 2) changeCount(eligible, edge);
    }
    cursor = at;
  }
  if (cursor < period.endMs) emit(cursor, period.endMs, planned, eligible);
}
function coverageFor(
  index: PlanIndex,
  requirement: StaffingRequirement,
  period: Interval,
): StaffingCoverage {
  const edges: Edge[] = [];
  let separate = false;
  for (const plan of index.select(
    period,
    requirement.select,
    requirement.select?.kind ?? 'active',
  )) {
    const qualified = matchesCodes(requirement.requiredPersonCodes, plan.tags);
    const identical = qualified && plan.eligible === plan.pieces;
    addEdges(edges, plan.pieces, period, plan.assignment.personId, identical ? 3 : 1);
    if (!identical) {
      separate = true;
      if (qualified) addEdges(edges, plan.eligible, period, plan.assignment.personId, 2);
    }
  }
  const slices: StaffingSlice[] = [];
  sweep(edges, period, separate, (startMs, endMs, planned, eligible) => {
    const missingPeople = Math.max(0, requirement.minimumPeople - eligible.size);
    const previous = slices[slices.length - 1];
    if (
      previous &&
      previous.plannedPeople === planned.size &&
      previous.eligiblePeople === eligible.size
    ) {
      slices[slices.length - 1] = { ...previous, endMs };
    } else
      slices.push({
        startMs,
        endMs,
        plannedPeople: planned.size,
        eligiblePeople: eligible.size,
        missingPeople,
      });
  });
  return { requirementId: requirement.id, minimumPeople: requirement.minimumPeople, slices };
}
function uniqueId(ids: Set<string>, id: string, label: string): void {
  if (!id.trim() || ids.has(id))
    throw new WorkforceError('INVALID_RECORD', 'Duplicate or empty ' + label + ' identity.');
  ids.add(id);
}

/** Evaluate the complete selected planning facts without persistence or
 * enforcement. All supplied assignments belong to the same application scope;
 * the caller supplies all relevant approved exceptions for the chosen period.
 * Coverage requirements are independent checks, not a joint allocation. */
export function checkPlanning(
  input: PlanningQuery & {
    readonly assignments: readonly PlanningAssignment[];
    readonly exceptions: readonly WorkException[];
  },
): PlanningResult {
  assertInterval(input);
  const period = { startMs: input.startMs, endMs: input.endMs };
  const people = new Set(input.personIds),
    engagements = input.engagementIds && new Set(input.engagementIds);
  const selected = (row: { personId: string; engagementId?: string }) =>
    people.has(row.personId) &&
    (!engagements || row.engagementId === undefined || engagements.has(row.engagementId));
  const findings: PlanningFinding[] = [],
    coverage: StaffingCoverage[] = [],
    inputs: InputReference[] = [];
  const tags = new Map<string, ReadonlySet<string>>();
  for (const person of input.personTags ?? []) {
    if (!people.has(person.personId)) continue;
    if (tags.has(person.personId))
      throw new WorkforceError('INVALID_RECORD', 'Supply one tag set per person.');
    tags.set(person.personId, new Set(person.codes));
  }
  const restrictions = new Map<string, Restriction>();
  const recurringCache = new Map<string, readonly Interval[]>();
  for (const rule of input.availability ?? []) {
    if (!selected(rule)) continue;
    const key = ownerKey(rule.personId, rule.engagementId);
    if (restrictions.has(key))
      throw new WorkforceError(
        'INVALID_RECORD',
        'Supply one availability rule per person or engagement.',
      );
    restrictions.set(key, {
      available:
        rule.available === undefined
          ? undefined
          : availabilityIntervals(rule.available, period, recurringCache),
      unavailable: availabilityIntervals(rule.unavailable ?? [], period, recurringCache),
    });
  }
  const exceptions = new Map<string, ExceptionWindow[]>();
  if (input.checkExceptions !== false) {
    const dates = new AccountingDates(period),
      ids = new Set<string>();
    for (const row of input.exceptions) {
      if (row.state !== 'approved' || !selected(row)) continue;
      const interval = clipped(exceptionRange(row, dates), period);
      if (!interval) continue;
      uniqueId(ids, row.id, 'exception');
      inputs.push({ table: 'exceptions', id: row.id, revision: row.revision });
      add(exceptions, ownerKey(row.personId, row.engagementId), { ...interval, id: row.id });
    }
  }
  const plans: Plan[] = [],
    byPerson = new Map<string, Plan[]>(),
    ids = new Set<string>();
  const blockedByOwner = new Map<string, readonly Interval[]>();
  const exceptionBuckets = new Map<string, IntervalBucket<ExceptionWindow>>();
  const availabilityByOwner = new Map<string, readonly Interval[]>();
  for (const row of input.assignments) {
    if (
      !selected(row) ||
      row.state === 'cancelled' ||
      (row.state === 'draft' && input.includeDrafts === false)
    )
      continue;
    const interval = clipped(row, period);
    if (!interval) continue;
    assertInterval(row);
    uniqueId(ids, row.id, 'assignment');
    if (row.revision !== undefined)
      inputs.push({ table: 'assignments', id: row.id, revision: row.revision });
    const pieces = subtractIntervals([interval], row.breaks);
    const key = ownerKey(row.personId, row.engagementId);
    const related = exceptions.get(key);
    let unavailable = availabilityByOwner.get(key);
    if (!unavailable) {
      const person = restrictions.get(ownerKey(row.personId)),
        engagement = restrictions.get(key);
      if (!person && !engagement) unavailable = EMPTY_INTERVALS;
      else {
        let allowed: readonly Interval[] = [period];
        for (const restriction of [person, engagement]) {
          if (!restriction) continue;
          if (restriction.available !== undefined)
            allowed = intersectIntervals(allowed, restriction.available);
          if (restriction.unavailable.length)
            allowed = subtractIntervals(allowed, restriction.unavailable);
        }
        unavailable = subtractIntervals([period], allowed);
      }
      availabilityByOwner.set(key, unavailable);
    }
    const localUnavailable = unavailable.length
      ? intersectSortedIntervals(unavailable, interval)
      : EMPTY_INTERVALS;
    for (const conflict of localUnavailable.length
      ? intersectIntervals(pieces, localUnavailable)
      : EMPTY_INTERVALS)
      findings.push({
        code: 'outside-availability',
        personId: row.personId,
        engagementId: row.engagementId,
        assignmentIds: [row.id],
        interval: conflict,
      });
    let blocked = blockedByOwner.get(key);
    if (!blocked) {
      blocked = related?.length ? unionIntervals([...unavailable, ...related]) : unavailable;
      blockedByOwner.set(key, blocked);
    }
    if (related?.length) {
      let bucket = exceptionBuckets.get(key);
      if (!bucket) {
        bucket = new IntervalBucket(related);
        exceptionBuckets.set(key, bucket);
      }
      for (const exception of bucket.overlapping(interval)) {
        for (const conflict of intersectSortedIntervals(pieces, exception))
          findings.push({
            code: 'approved-exception-overlap',
            personId: row.personId,
            engagementId: row.engagementId,
            assignmentIds: [row.id],
            exceptionIds: [exception.id],
            interval: conflict,
          });
      }
    }
    const localBlocked = blocked.length
      ? intersectSortedIntervals(blocked, interval)
      : EMPTY_INTERVALS;
    const plan: Plan = {
      ...interval,
      assignment: row,
      pieces,
      eligible: localBlocked.length ? subtractIntervals(pieces, localBlocked) : pieces,
      tags: tags.get(row.personId) ?? EMPTY_CODES,
      codes: row.classificationCodes.length ? new Set(row.classificationCodes) : EMPTY_CODES,
    };
    plans.push(plan);
    if (input.checkOverlaps !== false && row.kind === 'active') add(byPerson, row.personId, plan);
  }
  // Detect overlap of distinct active assignment identities, regardless of
  // engagement. Paused portions and standby do not manufacture a conflict.
  for (const [personId, group] of byPerson) {
    if (group.length < 2) continue;
    // The common chronological disjoint roster needs no endpoint sweep.
    let possible = false,
      previousEnd = -Infinity;
    for (const plan of group) {
      if (plan.startMs < previousEnd) {
        possible = true;
        break;
      }
      previousEnd = plan.endMs;
    }
    if (!possible) continue;
    const edges: Edge[] = [];
    for (const plan of group) addEdges(edges, plan.pieces, period, plan.assignment.id, 1);
    sweep(edges, period, false, (startMs, endMs, active) => {
      if (active.size > 1)
        findings.push({
          code: 'assignment-overlap',
          personId,
          interval: { startMs, endMs },
          assignmentIds: [...active.keys()].sort(compareText),
        });
    });
  }
  const index = new PlanIndex(plans, input);
  const qualificationIds = new Set<string>();
  for (const rule of input.qualifications ?? []) {
    uniqueId(qualificationIds, rule.id, 'qualification requirement');
    for (const plan of index.select(period, rule.select, rule.select?.kind)) {
      const missing = missingCodes(rule.requiredPersonCodes, plan.tags);
      if (!missing.length) continue;
      const a = plan.assignment;
      for (const interval of plan.pieces)
        findings.push({
          code: 'missing-qualification',
          personId: a.personId,
          engagementId: a.engagementId,
          assignmentIds: [a.id],
          requirementId: rule.id,
          missingCodes: missing,
          interval,
        });
      plan.eligible = [];
    }
  }
  const staffingIds = new Set<string>();
  for (const requirement of input.staffing ?? []) {
    uniqueId(staffingIds, requirement.id, 'staffing requirement');
    assertInterval(requirement);
    if (!Number.isSafeInteger(requirement.minimumPeople) || requirement.minimumPeople < 1)
      throw new WorkforceError(
        'INVALID_POLICY',
        'Staffing minimum must be a positive whole number.',
      );
    const interval = clipped(requirement, period);
    if (!interval) continue;
    const result = coverageFor(index, requirement, interval);
    coverage.push(result);
    for (const slice of result.slices)
      if (slice.missingPeople)
        findings.push({
          code: 'staffing-shortfall',
          requirementId: requirement.id,
          interval: { startMs: slice.startMs, endMs: slice.endMs },
          missingPeople: slice.missingPeople,
        });
  }
  findings.sort(
    (a, b) =>
      a.interval.startMs - b.interval.startMs ||
      a.interval.endMs - b.interval.endMs ||
      compareText(a.code, b.code) ||
      compareText(
        'personId' in a ? a.personId : a.requirementId,
        'personId' in b ? b.personId : b.requirementId,
      ),
  );
  inputs.sort((a, b) => compareText(a.table, b.table) || compareText(a.id, b.id));
  return { findings, coverage, inputs };
}

/** Load only overlapping selected assignments and approved exceptions.
 * Availability, tags and staffing requirements remain caller-owned facts. */
export async function checkPlanningFromStore(
  runner: Runner,
  input: PlanningQuery,
): Promise<PlanningResult> {
  assertInterval(input);
  const session = runner.session();
  const common = {
    personIds: input.personIds,
    engagementIds: input.engagementIds,
    overlap: { startMs: input.startMs, endMs: input.endMs },
  };
  const assignmentQuery = {
    table: 'assignments',
    ...common,
    states: input.includeDrafts === false ? ['published'] : ['draft', 'published'],
  } as const;
  if (input.checkExceptions === false) {
    const { assignments } = await session.findBatch({ assignments: assignmentQuery });
    return checkPlanning({ ...input, assignments, exceptions: [] });
  }
  const { assignments, exceptions } = await session.findBatch({
    assignments: assignmentQuery,
    exceptions: { table: 'exceptions', ...common, states: ['approved'] },
  } as const);
  return checkPlanning({ ...input, assignments, exceptions });
}
