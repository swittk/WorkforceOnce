import { WorkforceError } from './errors.js';
import { canonicalKey } from './canonical.js';
import type {
  BreakInterval,
  CommandContext,
  CreateInput,
  SourceRef,
  WorkRecord,
  WorkAssignment,
} from './model.js';
import { reconcileWorkEvents } from './events.js';
import { readers, insert, validateReferences, type ReadResource } from './resources.js';
import { dataOf, type Runner, type Session } from './session.js';
import { assertText } from './validation.js';
import { arrangementIndex, resolveSubject, type ArrangementIndex } from './subject.js';
import { localDateAt } from './time.js';
type RecordFields = Omit<
  CreateInput<WorkRecord>,
  | 'personId'
  | 'engagementId'
  | 'endMs'
  | 'kind'
  | 'breaks'
  | 'classificationCodes'
  | 'evidence'
  | 'state'
  | 'issues'
> & {
  readonly engagementId?: string;
  readonly endMs?: number | null;
  readonly kind?: WorkRecord['kind'];
  readonly breaks?: readonly BreakInterval[];
  readonly classificationCodes?: readonly string[];
};
/** A linked assignment supplies ownership and authored attribution, not actual breaks.
 * Ad hoc work needs a person. An optional assignmentRevision checks the linked plan
 * against the version the operator used to record attendance. */
export type RecordInput = RecordFields &
  ({ readonly personId: string } | { readonly assignmentId: string; readonly personId?: string });
/**
 * Partial actual-work correction. Omitted fields are preserved; supported nullable fields
 * explicitly clear optional links.
 */
export type RecordCorrection = Partial<
  Omit<
    RecordFields,
    | 'id'
    | 'assignmentId'
    | 'assignmentRevision'
    | 'activityId'
    | 'locationId'
    | 'pendingBreak'
    | 'dutyId'
  >
> & {
  readonly personId?: string;
  readonly assignmentId?: string | null;
  /** Optional revision check for a changed assignment link; an unchanged historical link is preserved. */
  readonly assignmentRevision?: number;
  readonly activityId?: string | null;
  readonly locationId?: string | null;
  readonly pendingBreak?: WorkRecord['pendingBreak'] | null;
  readonly dutyId?: string | null;
};

async function details(
  session: Session,
  value: RecordInput,
  index?: ArrangementIndex,
  replay?: WorkRecord,
): Promise<CreateInput<WorkRecord>> {
  let plan: WorkAssignment | undefined;
  if (!Number.isSafeInteger(value.startMs))
    throw new WorkforceError('INVALID_RECORD', 'Record start must be integer milliseconds.');
  const linked = value.assignmentId !== undefined;
  if (linked) assertText(value.assignmentId!, 'Assignment identity');
  if (!linked && value.assignmentRevision !== undefined)
    throw new WorkforceError(
      'INVALID_RECORD',
      'An assignment revision needs an assignment identity.',
    );
  // Repeated imported source identities use their original canonical defaults,
  // never repin to a later assignment or arrangement revision.
  if (linked && !replay) {
    plan = await session.get('assignments', value.assignmentId!);
    if (value.assignmentRevision !== undefined && value.assignmentRevision !== plan.revision)
      throw new WorkforceError('REVISION_CONFLICT', 'Assignment revision changed.');
    if (
      (value.personId !== undefined && value.personId !== plan.personId) ||
      (value.engagementId !== undefined && value.engagementId !== plan.engagementId)
    )
      throw new WorkforceError(
        'INVALID_RECORD',
        'Attendance and assignment must have the same owner.',
      );
  }
  const personId = value.personId ?? plan?.personId ?? (linked ? replay?.personId : undefined);
  if (personId === undefined)
    throw new WorkforceError('INVALID_RECORD', 'Supply a person or assignment.');
  const owner = replay
    ? {
        personId,
        engagementId: value.engagementId ?? replay.engagementId,
        timeZone: value.timeZone ?? replay.timeZone ?? session.options.defaultTimeZone ?? 'UTC',
      }
    : await resolveSubject(
        session,
        {
          personId,
          engagementId: value.engagementId ?? plan?.engagementId,
          timeZone: value.timeZone ?? plan?.timeZone,
        },
        value.startMs,
        index,
      );
  const activityId = value.activityId ?? plan?.activityId ?? replay?.activityId;
  const activity =
    activityId === undefined || replay || (plan && plan.activityId === activityId)
      ? undefined
      : await session.get('activities', activityId);
  return {
    ...value,
    ...owner,
    endMs: value.endMs ?? null,
    activityId,
    locationId: value.locationId ?? plan?.locationId ?? replay?.locationId,
    rosterDate:
      value.rosterDate ??
      plan?.rosterDate ??
      replay?.rosterDate ??
      localDateAt(value.startMs, owner.timeZone),
    dutyId: value.dutyId ?? plan?.dutyId ?? replay?.dutyId,
    assignmentRevision:
      value.assignmentRevision ??
      plan?.revision ??
      (linked ? replay?.assignmentRevision : undefined),
    kind: value.kind ?? activity?.kind ?? plan?.kind ?? replay?.kind ?? 'active',
    breaks: value.breaks ?? [],
    classificationCodes:
      value.classificationCodes ??
      activity?.classificationCodes ??
      plan?.classificationCodes ??
      replay?.classificationCodes ??
      [],
    evidence: { kind: 'manual' },
    state: 'current',
  };
}
async function record(session: Session, value: CreateInput<WorkRecord>): Promise<WorkRecord> {
  return insert(session, 'records', value);
}
/**
 * Confirm a published plan at the exact revision the user observed; id may be omitted for a stable
 * confirmation identity.
 */
export interface ConfirmationInput {
  readonly id?: string;
  readonly assignmentId: string;
  /** Revision of the published plan verified as worked; never the attendance record revision. */
  readonly expectedAssignmentRevision: number;
}
const confirmationSource = (id: string) => ({ system: 'workforceonce.confirmation', id });
async function confirmAssignment(
  session: Session,
  input: ConfirmationInput,
  existing?: WorkRecord,
): Promise<WorkRecord> {
  const plan = await session.get('assignments', input.assignmentId);
  if (plan.state !== 'published')
    throw new WorkforceError('INVALID_TRANSITION', 'Only published assignments can be confirmed.');
  if (plan.revision !== input.expectedAssignmentRevision)
    throw new WorkforceError('REVISION_CONFLICT', 'Assignment revision changed.');
  const source = confirmationSource(plan.id);
  if (existing) {
    if (
      existing.evidence.kind !== 'confirmation' ||
      existing.assignmentId !== plan.id ||
      existing.assignmentRevision !== plan.revision ||
      existing.state !== 'current'
    )
      throw new WorkforceError(
        'INVALID_TRANSITION',
        'An earlier confirmation exists; correct it explicitly.',
      );
    return existing;
  }
  return record(session, {
    id: input.id ?? JSON.stringify(['confirmation', plan.id]),
    personId: plan.personId,
    engagementId: plan.engagementId,
    startMs: plan.startMs,
    endMs: plan.endMs,
    kind: plan.kind,
    breaks: plan.breaks,
    classificationCodes: plan.classificationCodes,
    activityId: plan.activityId,
    locationId: plan.locationId,
    rosterDate: plan.rosterDate,
    timeZone: plan.timeZone,
    dutyId: plan.dutyId,
    assignmentId: plan.id,
    assignmentRevision: plan.revision,
    evidence: { kind: 'confirmation', source },
    state: 'current',
  });
}
/** Observed work and the evidence supporting it. */
export function attendanceResource(runner: Runner) {
  return {
    ...readers(runner, 'records'),
    /**
     * Record observed work directly, including an open interval. Supply a person or link an
     * assignment; actual breaks must be supplied rather than copied from the plan.
     */
    record(input: CommandContext & RecordInput) {
      const { commandId, actorId, ...value } = input;
      return runner.run('attendance.record', input, async (session) =>
        record(session, await details(session, value)),
      );
    },
    /** Record several observed work intervals in one recoverable command. */
    recordMany(input: CommandContext & { readonly values: readonly RecordInput[] }) {
      return runner.run('attendance.recordMany', input, async (session) => {
        const people = new Set<string>(),
          plans = new Set<string>(),
          ids = new Set<string>(),
          activities = new Set<string>();
        for (const value of input.values) {
          ids.add(value.id);
          if (value.assignmentId !== undefined) plans.add(value.assignmentId);
          else if (
            value.personId !== undefined &&
            (value.engagementId === undefined || value.timeZone === undefined)
          )
            people.add(value.personId);
          if (value.activityId !== undefined) activities.add(value.activityId);
        }
        await session.prefetch('assignments', plans);
        for (const id of plans) {
          const plan = await session.get('assignments', id);
          if (plan.activityId !== undefined) activities.add(plan.activityId);
        }
        const index = await arrangementIndex(session, people);
        await session.prefetch('activities', activities);
        await session.prefetch('records', ids);
        const result: WorkRecord[] = [];
        for (const value of input.values)
          result.push(await record(session, await details(session, value, index)));
        return result;
      });
    },
    /**
     * Import observed work by stable external source identity. Identical reimports reuse the
     * original record; changed content requires deliberate correction.
     */
    import(input: CommandContext & RecordInput & { readonly source: SourceRef }) {
      return runner.run('attendance.import', input, async (session) => {
        const { commandId, actorId, source, ...value } = input;
        assertText(source.system, 'Source system');
        assertText(source.id, 'Source identity');
        if (
          source.system === 'workforceonce.confirmation' ||
          source.system === 'workforceonce.events'
        )
          throw new WorkforceError(
            'INVALID_RECORD',
            'Internal attendance source identities are reserved.',
          );
        const old = (await session.find('records', { source }))[0];
        const next = {
          ...(await details(session, value, undefined, old)),
          evidence: { kind: 'import' as const, source },
        };
        if (old) {
          const { id, ...data } = next;
          if (canonicalKey(dataOf(old)) !== canonicalKey(data))
            throw new WorkforceError(
              'IDEMPOTENCY_CONFLICT',
              'Imported source identity has different content.',
            );
          return old;
        }
        return record(session, next);
      });
    },
    /**
     * Explicitly accept the exact published assignment as actual attendance, including its breaks
     * and revision. Use record when actual times differ.
     */
    confirmAssignment(input: CommandContext & ConfirmationInput) {
      return runner.run('attendance.confirmAssignment', input, async (session) =>
        confirmAssignment(
          session,
          input,
          (await session.find('records', { source: confirmationSource(input.assignmentId) }))[0],
        ),
      );
    },
    /**
     * Confirm several published assignments at their individual expected revisions; each assignment
     * has one confirmation identity.
     */
    confirmAssignments(input: CommandContext & { readonly values: readonly ConfirmationInput[] }) {
      return runner.run('attendance.confirmAssignments', input, async (session) => {
        const assignments = new Set<string>(),
          ids = new Set<string>();
        const sources: SourceRef[] = [];
        for (const value of input.values) {
          if (assignments.has(value.assignmentId))
            throw new WorkforceError('INVALID_RECORD', 'Duplicate assignment in confirmation.');
          assignments.add(value.assignmentId);
          ids.add(value.id ?? JSON.stringify(['confirmation', value.assignmentId]));
          sources.push(confirmationSource(value.assignmentId));
        }
        await session.prefetch('assignments', assignments);
        const activities = new Set<string>();
        for (const id of assignments) {
          const plan = await session.get('assignments', id);
          if (plan.activityId !== undefined) activities.add(plan.activityId);
        }
        await session.prefetch('activities', activities);
        await session.prefetch('records', ids);
        const existing = new Map<string, WorkRecord>();
        for (const row of await session.find('records', { sources }))
          existing.set(row.evidence.source!.id, row);
        const result: WorkRecord[] = [];
        for (const value of input.values)
          result.push(await confirmAssignment(session, value, existing.get(value.assignmentId)));
        return result;
      });
    },
    /**
     * Revise actual attendance with a reason and expected revision. Unspecified fields and
     * historical evidence remain intact; supported optional links can be cleared with null.
     */
    correct(
      input: CommandContext & {
        readonly id: string;
        /** Revision of the record the caller read; do not substitute a newly fetched revision after a conflict. */
        readonly expectedRevision: number;
        readonly value: RecordCorrection;
        readonly reason: string;
      },
    ) {
      return runner.run(
        'attendance.correct',
        input,
        async (session) => {
          assertText(input.reason, 'reason');
          const old = await session.get('records', input.id);
          if (old.state !== 'current')
            throw new WorkforceError(
              'INVALID_TRANSITION',
              'Voided attendance cannot be corrected.',
            );
          const patch = input.value;
          if (
            (patch.personId !== undefined && patch.personId !== old.personId) ||
            (patch.engagementId !== undefined && patch.engagementId !== old.engagementId)
          )
            throw new WorkforceError(
              'INVALID_TRANSITION',
              'A correction cannot transfer attendance ownership.',
            );
          const {
            personId,
            engagementId,
            assignmentId,
            assignmentRevision,
            activityId,
            locationId,
            pendingBreak,
            dutyId,
            ...fields
          } = patch;
          const next = {
            ...dataOf(old),
            startMs: fields.startMs ?? old.startMs,
            endMs: fields.endMs === undefined ? old.endMs : fields.endMs,
            kind: fields.kind ?? old.kind,
            breaks: fields.breaks ?? old.breaks,
            classificationCodes: fields.classificationCodes ?? old.classificationCodes,
            rosterDate: fields.rosterDate ?? old.rosterDate,
            timeZone: fields.timeZone ?? old.timeZone,
          };
          // Explicit null detaches an optional association. Unspecified fields retain their evidence.
          const newAssignment =
            assignmentId === null ? undefined : (assignmentId ?? old.assignmentId);
          const changedLink = newAssignment !== old.assignmentId;
          let linkedPlan: WorkAssignment | undefined;
          let pin = assignmentRevision ?? (changedLink ? undefined : old.assignmentRevision);
          if (
            newAssignment !== undefined &&
            (changedLink ||
              (assignmentRevision !== undefined && assignmentRevision !== old.assignmentRevision))
          ) {
            assertText(newAssignment, 'Assignment identity');
            const plan = await session.get('assignments', newAssignment);
            linkedPlan = plan;
            if (plan.personId !== old.personId || plan.engagementId !== old.engagementId)
              throw new WorkforceError(
                'INVALID_RECORD',
                'Attendance and assignment must have the same owner.',
              );
            if (pin !== undefined && pin !== plan.revision)
              throw new WorkforceError('REVISION_CONFLICT', 'Assignment revision changed.');
            pin = plan.revision;
          } else if (newAssignment === undefined) {
            if (assignmentRevision !== undefined)
              throw new WorkforceError(
                'INVALID_RECORD',
                'An assignment revision needs an assignment identity.',
              );
            pin = undefined;
          }
          const corrected = {
            ...next,
            assignmentId: newAssignment,
            assignmentRevision: pin,
            rosterDate:
              fields.rosterDate ??
              (changedLink ? linkedPlan?.rosterDate : undefined) ??
              old.rosterDate,
            timeZone:
              fields.timeZone ?? (changedLink ? linkedPlan?.timeZone : undefined) ?? old.timeZone,
            activityId: activityId === null ? undefined : (activityId ?? old.activityId),
            locationId: locationId === null ? undefined : (locationId ?? old.locationId),
            pendingBreak: pendingBreak === null ? undefined : (pendingBreak ?? old.pendingBreak),
            dutyId:
              dutyId === null
                ? undefined
                : (dutyId ?? (changedLink ? linkedPlan?.dutyId : old.dutyId)),
            issues: undefined,
            evidence: { ...old.evidence, kind: 'manual' as const },
          };
          await validateReferences(session, 'records', { ...corrected, id: old.id });
          return session.revise('records', old, input.expectedRevision, corrected);
        },
        input.reason,
      );
    },
    /**
     * Remove a record from current attendance calculations without deleting its history or
     * relinquishing raw event ownership.
     */
    void(
      input: CommandContext & {
        readonly id: string;
        /** Revision of the record the caller read; do not substitute a newly fetched revision after a conflict. */
        readonly expectedRevision: number;
        readonly reason: string;
      },
    ) {
      return runner.run(
        'attendance.void',
        input,
        async (session) => {
          assertText(input.reason, 'reason');
          const old = await session.get('records', input.id);
          if (old.state !== 'current')
            throw new WorkforceError('INVALID_TRANSITION', 'Attendance is already voided.');
          return session.revise('records', old, input.expectedRevision, {
            ...dataOf(old),
            state: 'voided',
          });
        },
        input.reason,
      );
    },
    /**
     * Derive attendance and breaks from raw events belonging to one person and engagement. Include
     * the original events when completing an open record; never overwrite a manual correction or
     * void.
     */
    reconcileEvents(input: CommandContext & { readonly eventIds: readonly string[] }) {
      return runner.run(
        'attendance.reconcileEvents',
        input,
        async (session) => {
          const events = await session.find('events', { ids: input.eventIds });
          const selectedEventIds = new Set(input.eventIds);
          if (events.length !== selectedEventIds.size)
            throw new WorkforceError('NOT_FOUND', 'An event in the selection does not exist.');
          const result = reconcileWorkEvents(events);
          const nextById = new Map<string, CreateInput<WorkRecord>>();
          for (const value of result.records) nextById.set(value.id, value);
          const owners = await session.find('records', { eventIds: input.eventIds });
          for (const owner of owners) {
            const next = nextById.get(owner.id);
            if (!next || owner.evidence.kind !== 'events' || owner.state !== 'current')
              throw new WorkforceError(
                'INVALID_TRANSITION',
                'An event already belongs to attendance that must be corrected explicitly.',
              );
            const nextEventIds = new Set(next.evidence.eventIds);
            if (owner.evidence.eventIds?.some((id) => !nextEventIds.has(id)))
              throw new WorkforceError(
                'INVALID_RECORD',
                'Reconciliation must retain every event already used by its record.',
              );
          }
          const records: WorkRecord[] = [];
          for (const value of result.records) {
            const old = await session.optional('records', value.id);
            if (!old) {
              const normalized = await details(session, value);
              records.push(
                await record(session, {
                  ...normalized,
                  evidence: value.evidence,
                  issues: value.issues,
                }),
              );
              continue;
            }
            if (old.evidence.kind !== 'events' || old.state !== 'current')
              throw new WorkforceError(
                'INVALID_TRANSITION',
                'Attendance was deliberately corrected or voided; reconcile it manually.',
              );
            if (old.evidence.eventIds?.some((id) => !selectedEventIds.has(id)))
              throw new WorkforceError(
                'INVALID_RECORD',
                'Reconciliation must include every event already used by a record.',
              );
            const normalized = await details(session, value, undefined, old);
            const { id, ...data } = {
              ...normalized,
              evidence: value.evidence,
              issues: value.issues,
            };
            records.push(
              canonicalKey(dataOf(old)) === canonicalKey(data)
                ? old
                : session.revise('records', old, old.revision, data),
            );
          }
          return { records, issues: result.issues };
        },
        'Reconcile selected immutable events',
      );
    },
  };
}

/** Observed work and the evidence supporting it. */
export type AttendanceResource = ReadResource<WorkRecord> & ReturnType<typeof attendanceResource>;
