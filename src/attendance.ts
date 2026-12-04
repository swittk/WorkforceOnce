import { WorkforceError } from './errors.js';
import { canonicalKey } from './canonical.js';
import type { BreakInterval, CommandContext, CreateInput, SourceRef, WorkRecord } from './model.js';
import { reconcileWorkEvents } from './events.js';
import { readers, insert, validateReferences } from './resources.js';
import { dataOf, type Runner, type Session } from './session.js';
import { assertText } from './validation.js';
export type RecordInput = Omit<
  CreateInput<WorkRecord>,
  'kind' | 'breaks' | 'classificationCodes' | 'evidence' | 'state' | 'issues'
> & {
  readonly kind?: WorkRecord['kind'];
  readonly breaks?: readonly BreakInterval[];
  readonly classificationCodes?: readonly string[];
};
function details(value: RecordInput): CreateInput<WorkRecord> {
  return {
    ...value,
    kind: value.kind ?? 'active',
    breaks: value.breaks ?? [],
    classificationCodes: value.classificationCodes ?? [],
    evidence: { kind: 'manual' },
    state: 'current',
  };
}
async function assignmentReference(
  session: Session,
  value: CreateInput<WorkRecord>,
  previous?: WorkRecord,
): Promise<CreateInput<WorkRecord>> {
  if (
    previous &&
    value.assignmentId === previous.assignmentId &&
    value.assignmentRevision === previous.assignmentRevision
  )
    return value;
  if (value.assignmentId === undefined) {
    if (value.assignmentRevision !== undefined)
      throw new WorkforceError(
        'INVALID_RECORD',
        'An assignment revision needs an assignment identity.',
      );
    return value;
  }
  assertText(value.assignmentId, 'Assignment identity');
  const assignment = await session.get('assignments', value.assignmentId);
  if (assignment.personId !== value.personId || assignment.engagementId !== value.engagementId)
    throw new WorkforceError(
      'INVALID_RECORD',
      'Attendance and assignment must have the same owner.',
    );
  if (value.assignmentRevision !== undefined && assignment.revision !== value.assignmentRevision)
    throw new WorkforceError('REVISION_CONFLICT', 'Assignment revision changed.');
  return { ...value, assignmentRevision: assignment.revision };
}
async function record(session: Session, value: CreateInput<WorkRecord>): Promise<WorkRecord> {
  return insert(session, 'records', await assignmentReference(session, value));
}
export function attendanceResource(runner: Runner) {
  return {
    ...readers(runner, 'records'),
    record(input: CommandContext & RecordInput) {
      const { commandId, actorId, ...value } = input;
      return runner.run('attendance.record', input, (session) => record(session, details(value)));
    },
    recordMany(input: CommandContext & { readonly values: readonly RecordInput[] }) {
      return runner.run('attendance.recordMany', input, async (session) => {
        const result: WorkRecord[] = [];
        for (const value of input.values) result.push(await record(session, details(value)));
        return result;
      });
    },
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
        const next = { ...details(value), evidence: { kind: 'import' as const, source } };
        const old = (await session.find('records', { source }))[0];
        if (old) {
          const { id, ...data } = next;
          const original =
            data.assignmentId !== undefined &&
            data.assignmentId === old.assignmentId &&
            data.assignmentRevision === undefined
              ? { ...data, assignmentRevision: old.assignmentRevision }
              : data;
          if (canonicalKey(dataOf(old)) !== canonicalKey(original))
            throw new WorkforceError(
              'IDEMPOTENCY_CONFLICT',
              'Imported source identity has different content.',
            );
          return old;
        }
        return record(session, next);
      });
    },
    confirm(
      input: CommandContext & {
        readonly id: string;
        readonly assignmentId: string;
        readonly expectedAssignmentRevision: number;
      },
    ) {
      return runner.run('attendance.confirm', input, async (session) => {
        const plan = await session.get('assignments', input.assignmentId);
        if (plan.state !== 'published')
          throw new WorkforceError(
            'INVALID_TRANSITION',
            'Only published assignments can be confirmed.',
          );
        if (plan.revision !== input.expectedAssignmentRevision)
          throw new WorkforceError('REVISION_CONFLICT', 'Assignment revision changed.');
        const source = { system: 'workforceonce.confirmation', id: plan.id };
        const old = (await session.find('records', { source }))[0];
        if (old) {
          if (
            old.evidence.kind !== 'confirmation' ||
            old.assignmentId !== plan.id ||
            old.assignmentRevision !== plan.revision ||
            old.state !== 'current'
          )
            throw new WorkforceError(
              'INVALID_TRANSITION',
              'An earlier confirmation exists; correct it explicitly.',
            );
          return old;
        }
        return record(session, {
          id: input.id,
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
          assignmentId: plan.id,
          assignmentRevision: plan.revision,
          evidence: { kind: 'confirmation', source },
          state: 'current',
        });
      });
    },
    correct(
      input: CommandContext & {
        readonly id: string;
        readonly expectedRevision: number;
        readonly value: Omit<RecordInput, 'id'>;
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
          if (
            old.personId !== input.value.personId ||
            old.engagementId !== input.value.engagementId
          )
            throw new WorkforceError(
              'INVALID_TRANSITION',
              'A correction cannot transfer attendance ownership.',
            );
          const { id, ...next } = await assignmentReference(
            session,
            details({ ...input.value, id: old.id }),
            old,
          );
          await validateReferences(session, 'records', { ...next, id: old.id });
          return session.revise('records', old, input.expectedRevision, {
            ...next,
            evidence: { ...old.evidence, kind: 'manual' },
          });
        },
        input.reason,
      );
    },
    void(
      input: CommandContext & {
        readonly id: string;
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
              records.push(await record(session, value));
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
            const { id, ...data } = value;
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
