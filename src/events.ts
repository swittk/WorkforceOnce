import { WorkforceError } from './errors.js';
import { canonicalKey } from './canonical.js';
import type {
  CommandContext,
  CreateInput,
  WorkEvent,
  WorkRecord,
  WorkIssue,
  EventIssueCode,
  BreakInterval,
} from './model.js';
import { readers, insert, type ReadResource } from './resources.js';
import { dataOf, type Runner, type Session } from './session.js';
import { arrangementIndex, resolveSubject, type ArrangementIndex } from './subject.js';
import { sourceKey } from './store-selectors.js';

/** Immutable clock evidence; use the external system and source ID for repeat imports. */
export type EventInput = Omit<CreateInput<WorkEvent>, 'engagementId'> & {
  readonly engagementId?: string;
};
async function ingest(
  session: Session,
  value: EventInput,
  old?: WorkEvent,
  index?: ArrangementIndex,
): Promise<WorkEvent> {
  const engagementId =
    value.engagementId ??
    old?.engagementId ??
    (
      await resolveSubject(
        session,
        { personId: value.personId, timeZone: session.options.defaultTimeZone ?? 'UTC' },
        value.atMs,
        index,
      )
    ).engagementId;
  const normalized = { ...value, engagementId };
  if (old) {
    const { id, ...incoming } = normalized;
    if (canonicalKey(dataOf(old)) !== canonicalKey(incoming))
      throw new WorkforceError(
        'IDEMPOTENCY_CONFLICT',
        'Event source identity has different content.',
      );
    return old;
  }
  return insert(session, 'events', normalized);
}
/** Immutable evidence ingestion for external clocks. */
export function eventResource(runner: Runner) {
  return {
    ...readers(runner, 'events'),
    /** Record one immutable clock or break event using a stable external source identity. */
    record(input: CommandContext & EventInput) {
      const { commandId, actorId, ...value } = input;
      return runner.run('events.record', input, async (session) =>
        ingest(session, value, (await session.find('events', { source: value.source }))[0]),
      );
    },
    /** Record a batch of immutable events; exact source reimports are idempotent. */
    recordMany(input: CommandContext & { readonly values: readonly EventInput[] }) {
      return runner.run('events.recordMany', input, async (session) => {
        const people = new Set<string>(),
          ids = new Set<string>(),
          sources = [];
        for (const value of input.values) {
          if (value.engagementId === undefined) people.add(value.personId);
          ids.add(value.id);
          sources.push(value.source);
        }
        const index = await arrangementIndex(session, people);
        await session.prefetch('events', ids);
        const known = new Map<string, WorkEvent>();
        for (const row of await session.find('events', { sources }))
          known.set(sourceKey(row.source), row);
        const result: WorkEvent[] = [];
        for (const value of input.values) {
          const key = sourceKey(value.source);
          const row = await ingest(session, value, known.get(key), index);
          known.set(key, row);
          result.push(row);
        }
        return result;
      });
    },
  };
}
/** Proposed records and unresolved issues derived from an evidence stream. */
export interface EventReconciliation {
  readonly records: readonly CreateInput<WorkRecord>[];
  readonly issues: readonly WorkIssue[];
}
/** Selected events must form one person's single engagement stream. Input events remain immutable. */
export function reconcileWorkEvents(events: readonly WorkEvent[]): EventReconciliation {
  if (!events.length) return { records: [], issues: [] };
  const first = events[0]!;
  const seen = new Set<string>();
  for (const event of events) {
    if (event.personId !== first.personId || event.engagementId !== first.engagementId)
      throw new WorkforceError('INVALID_RECORD', 'Reconcile one person and engagement at a time.');
    if (seen.has(event.id))
      throw new WorkforceError('INVALID_RECORD', 'Event selection contains duplicate identities.');
    seen.add(event.id);
  }
  const rank = { 'break-end': 0, 'check-out': 1, 'check-in': 2, 'break-start': 3 };
  const sorted = [...events].sort(
    (a, b) =>
      a.atMs - b.atMs || rank[a.type] - rank[b.type] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
  );
  const records: CreateInput<WorkRecord>[] = [];
  const issues: WorkIssue[] = [];
  let open:
    | {
        start: WorkEvent;
        ids: string[];
        breaks: BreakInterval[];
        pending?: WorkEvent;
        issues: WorkIssue[];
      }
    | undefined;
  function issue(event: WorkEvent, code: EventIssueCode, message: string) {
    const value: WorkIssue = {
      code,
      message,
      severity: 'blocking',
      personId: first.personId,
      engagementId: first.engagementId,
      sourceIds: [event.id],
    };
    issues.push(value);
    if (open) open.issues.push(value);
  }
  function finish(endMs: number | null) {
    if (!open) return;
    records.push({
      id: 'event-record:' + encodeURIComponent(open.start.id),
      personId: first.personId,
      engagementId: first.engagementId,
      startMs: open.start.atMs,
      endMs,
      kind: 'active',
      breaks: open.breaks,
      ...(open.pending
        ? { pendingBreak: { startMs: open.pending.atMs, paid: open.pending.paid ?? false } }
        : {}),
      classificationCodes: [],
      state: 'current',
      evidence: {
        kind: 'events',
        eventIds: open.ids,
        source: { system: 'workforceonce.events', id: open.start.id },
      },
      issues: open.issues,
    });
    open = undefined;
  }
  for (const event of sorted) {
    if (event.type === 'check-in') {
      if (open) {
        open.ids.push(event.id);
        issue(
          event,
          'DUPLICATE_CHECK_IN',
          'Another check-in arrived before the current work record closed.',
        );
      } else open = { start: event, ids: [event.id], breaks: [], issues: [] };
      continue;
    }
    if (!open) {
      issue(event, 'UNPAIRED_EVENT', 'Event has no preceding check-in.');
      continue;
    }
    open.ids.push(event.id);
    if (event.type === 'break-start') {
      if (open.pending)
        issue(event, 'DUPLICATE_BREAK_START', 'Another break start arrived before its end.');
      else open.pending = event;
    } else if (event.type === 'break-end') {
      if (!open.pending)
        issue(event, 'UNPAIRED_BREAK_END', 'Break end has no preceding break start.');
      else if (event.atMs <= open.pending.atMs) {
        issue(event, 'INVALID_BREAK', 'Break must have positive duration.');
        open.pending = undefined;
      } else {
        open.breaks.push({
          startMs: open.pending.atMs,
          endMs: event.atMs,
          paid: open.pending.paid ?? false,
        });
        open.pending = undefined;
      }
    } else {
      if (event.atMs <= open.start.atMs) {
        issue(event, 'INVALID_CHECK_OUT', 'Check-out must follow check-in.');
        continue;
      }
      if (open.pending) {
        issue(event, 'UNCLOSED_BREAK', 'Break did not end before check-out; reconcile explicitly.');
        // No guessed break end or guessed completed work record.
        finish(null);
      } else finish(event.atMs);
    }
  }
  if (open) finish(null);
  return { records, issues };
}

/** Immutable evidence ingestion for external clocks. */
export type EventResource = ReadResource<WorkEvent> & ReturnType<typeof eventResource>;
