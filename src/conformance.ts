/** Test-only, runtime-neutral adapter contract. Imported from the conformance subpath. */
import { canonicalKey } from './canonical.js';
import { executeCommand } from './commands.js';
import {
  WorkforceError,
  WorkforceCommandError,
  WorkforceReviewError,
  type ErrorCode,
} from './errors.js';
import { createWorkforce, calculationInputKey } from './index.js';
import type {
  Entity,
  SourceRef,
  WorkAssignment,
  WorkArrangement,
  WorkEvent,
  WorkException,
  WorkRecord,
} from './model.js';
import type { CommandPlan, StoreChange, StoreQuery, WorkforceStore } from './storage.js';

export interface WorkforceStoreConformanceOptions {
  /** Return an isolated, fresh test store. Never use live application data. */
  readonly createStore: () => WorkforceStore | Promise<WorkforceStore>;
  /** Optional cleanup of the test-owned store, including on failure. */
  readonly disposeStore?: (store: WorkforceStore) => void | Promise<void>;
}
export interface WorkforceStoreConformanceResult {
  readonly guarantee: 'optimistic' | 'atomic';
  readonly passed: readonly string[];
}

const HOUR = 3_600_000;
const DATE = '2026-12-07';
const START = Date.parse(DATE + 'T08:00:00Z');
const PERIOD = { startMs: START, endMs: START + 4 * HOUR };
const PERSON = 'person-a',
  ENGAGEMENT = 'engagement-a';

function expect(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
function equal(actual: unknown, expected: unknown, message: string): void {
  if (actual === undefined || expected === undefined) {
    if (actual !== expected) throw new Error(message);
  } else if (canonicalKey(actual) !== canonicalKey(expected)) throw new Error(message);
}
async function rejects(work: Promise<unknown>, code: ErrorCode): Promise<void> {
  try {
    await work;
  } catch (error) {
    if (error instanceof WorkforceError && error.code === code) return;
    throw new Error('Expected ' + code + ', received ' + String(error), { cause: error });
  }
  throw new Error('Expected rejection: ' + code);
}
function entity(scopeId: string, id: string): Entity {
  return { scopeId, id, revision: 1, createdAtMs: START, updatedAtMs: START };
}
function assignment(
  scopeId: string,
  id: string,
  extra: Partial<WorkAssignment> = {},
): WorkAssignment {
  return {
    ...entity(scopeId, id),
    personId: PERSON,
    engagementId: ENGAGEMENT,
    ...PERIOD,
    rosterDate: DATE,
    timeZone: 'UTC',
    kind: 'active',
    breaks: [],
    classificationCodes: [],
    state: 'published',
    ...extra,
  };
}
function record(scopeId: string, id: string, extra: Partial<WorkRecord> = {}): WorkRecord {
  return {
    ...entity(scopeId, id),
    personId: PERSON,
    engagementId: ENGAGEMENT,
    ...PERIOD,
    kind: 'active',
    breaks: [],
    classificationCodes: [],
    state: 'current',
    evidence: { kind: 'manual' },
    ...extra,
  };
}
function plan(scopeId: string, commandId: string, changes: readonly StoreChange[]): CommandPlan {
  return {
    scopeId,
    audit: { commandId, actorId: 'manager', atMs: START, reason: 'Conformance' },
    payloadKey: canonicalKey(changes),
    changes,
    result: { commandId },
  };
}
function change<K extends StoreChange['table']>(
  table: K,
  value: Extract<StoreChange, { table: K }>['value'],
  expectedRevision: number | null = null,
): StoreChange {
  return { table, value, expectedRevision } as StoreChange;
}
async function rows(
  store: WorkforceStore,
  scopeId: string,
  query: StoreQuery,
): Promise<readonly Entity[]> {
  return (await store.read(scopeId, { selected: query })).pages.selected!.items;
}
function ids(values: readonly Entity[]): string[] {
  const result: string[] = [];
  for (const row of values) result.push(row.id);
  return result;
}
async function oneWinner(operations: readonly Promise<unknown>[], code: ErrorCode): Promise<void> {
  const results = await Promise.allSettled(operations);
  let successes = 0;
  for (const result of results) {
    if (result.status === 'fulfilled') successes++;
    else
      expect(
        result.reason instanceof WorkforceError && result.reason.code === code,
        'Competing mutation failed for the wrong reason: ' + String(result.reason),
      );
  }
  expect(successes === 1, 'Exactly one competing mutation must succeed.');
}

/** Lose an acknowledgement only after the real adapter has durably applied its write.
 * Real transport/process failures and multi-process contention still need host tests.
 */
function loseResponse(store: WorkforceStore): WorkforceStore {
  const common = {
    read: store.read.bind(store),
    command: store.command.bind(store),
    history: store.history.bind(store),
  };
  let armed = true;
  if (store.guarantee === 'atomic')
    return {
      ...common,
      guarantee: 'atomic',
      command: store.command.bind(store),
      async executeAtomic(input) {
        const receipt = await store.executeAtomic(input);
        if (armed) {
          armed = false;
          throw new Error('Lost acknowledgement');
        }
        return receipt;
      },
    };
  return {
    ...common,
    guarantee: 'optimistic',
    prepare: store.prepare.bind(store),
    complete: store.complete.bind(store),
    async write(scopeId, audit, value) {
      await store.write(scopeId, audit, value);
      if (armed) {
        armed = false;
        throw new Error('Lost acknowledgement');
      }
    },
  };
}

/**
 * Canonical behavioral qualification, shared by both guarantees. It writes
 * synthetic facts in dedicated scopes of a fresh test store. It does not prove
 * database query plans, crash durability or distributed lock correctness.
 */
export async function runWorkforceStoreConformance(
  options: WorkforceStoreConformanceOptions,
): Promise<WorkforceStoreConformanceResult> {
  const store = await options.createStore();
  const guarantee = store.guarantee ?? 'optimistic';
  const passed: string[] = [];
  const run = async (name: string, body: (scopeId: string) => Promise<void>): Promise<void> => {
    try {
      await body('workforce-conformance-' + passed.length);
      passed.push(name);
    } catch (error) {
      throw new Error('Workforce store conformance: ' + name + ': ' + String(error), {
        cause: error,
      });
    }
  };
  const save = (scopeId: string, commandId: string, changes: readonly StoreChange[]) =>
    executeCommand(store, plan(scopeId, commandId, changes));
  try {
    await run('scope, selectors and keyset pages', async (scopeId) => {
      const source: SourceRef = { system: 'importer', id: 'a' };
      const a = assignment(scopeId, 'a', {
        activityId: 'activity',
        locationId: 'branch',
        source,
        patternId: 'pattern',
        occurrenceKey: 'first',
      });
      const b = assignment(scopeId, 'b', {
        engagementId: 'engagement-b',
        activityId: 'activity',
        locationId: 'other',
        state: 'draft',
        rosterDate: '2026-12-08',
      });
      const c = assignment(scopeId, 'c', { personId: 'person-b', locationId: 'branch' });
      const unicode = [String.fromCodePoint(0x10000), String.fromCharCode(0xe000)];
      await save(scopeId, 'seed', [
        change('assignments', a),
        change('assignments', b),
        change('assignments', c),
        change('assignments', assignment(scopeId, unicode[0]!)),
        change('assignments', assignment(scopeId, unicode[1]!)),
      ]);
      await save(scopeId + '-other', 'seed', [
        change('assignments', assignment(scopeId + '-other', 'a')),
      ]);
      const read = await store.read(scopeId, {
        exact: { table: 'assignments', ids: ['a'] },
        combined: {
          table: 'assignments',
          personIds: [PERSON],
          engagementIds: [ENGAGEMENT],
          activityIds: ['activity'],
          locationIds: ['branch'],
          states: ['published'],
          patternId: 'pattern',
          source,
          sources: [source],
          rosterDateRange: { startDate: DATE, endDate: '2026-12-08' },
          overlap: PERIOD,
        },
        otherEngagement: { table: 'assignments', engagementIds: ['engagement-b'] },
        otherPerson: { table: 'assignments', personIds: ['person-b'] },
        noSource: { table: 'assignments', source, sources: [] },
        missing: { table: 'assignments', source: { system: 'importer', id: 'missing' } },
        empty: { table: 'assignments', ids: [] },
        noActivity: { table: 'assignments', activityIds: [] },
      });
      equal(read.pages.exact!.items, [a], 'Exact row values changed.');
      equal(read.pages.combined!.items, [a], 'Combined selectors are not ANDed.');
      equal(ids(read.pages.otherEngagement!.items), ['b'], 'Engagement selector.');
      equal(ids(read.pages.otherPerson!.items), ['c'], 'Person selector.');
      for (const name of ['noSource', 'missing', 'empty', 'noActivity'])
        equal(read.pages[name]!.items, [], 'Empty or missing selector: ' + name);
      equal(
        ids(await rows(store, scopeId + '-other', { table: 'assignments' })),
        ['a'],
        'Scope isolation.',
      );
      const allIds = ['a', 'b', 'c', ...unicode];
      const found: string[] = [];
      let afterId: string | undefined;
      do {
        const page = (
          await store.read(scopeId, { p: { table: 'assignments', ids: allIds, limit: 2, afterId } })
        ).pages.p!;
        expect(page.items.length <= 2, 'Page limit exceeded.');
        for (const item of page.items) found.push(item.id);
        if (page.nextCursor !== undefined) {
          expect(
            page.items.length > 0 &&
              page.nextCursor === page.items[page.items.length - 1]!.id &&
              (afterId === undefined || page.nextCursor > afterId),
            'Cursor did not advance.',
          );
        }
        afterId = page.nextCursor;
        expect(found.length <= allIds.length, 'Cursor repeated rows.');
      } while (afterId !== undefined);
      equal(found, allIds, 'Keyset order, membership or cursor is incorrect.');
      await rejects(
        store.read(scopeId, { bad: { table: 'assignments', limit: 0 } }),
        'LIMIT_EXCEEDED',
      );
    });

    await run('half-open interval, event and local-date selectors', async (scopeId) => {
      const before = record(scopeId, 'before', { startMs: START - HOUR, endMs: START });
      const inside = record(scopeId, 'inside', {
        endMs: START + HOUR,
        evidence: { kind: 'events', eventIds: ['in', 'out'] },
      });
      const open = record(scopeId, 'open', { startMs: START + HOUR, endMs: null });
      const after = record(scopeId, 'after', {
        startMs: START + 4 * HOUR,
        endMs: START + 5 * HOUR,
      });
      const event = (id: string, atMs: number): WorkEvent => ({
        ...entity(scopeId, id),
        personId: PERSON,
        engagementId: ENGAGEMENT,
        atMs,
        type: 'check-in',
        source: { system: 'clock', id },
      });
      const localLeave: WorkException = {
        ...entity(scopeId, 'date-leave'),
        personId: PERSON,
        engagementId: ENGAGEMENT,
        type: 'leave',
        code: 'leave',
        paid: true,
        state: 'approved',
        period: { kind: 'dates', startDate: DATE, endDate: '2026-12-08', timeZone: 'Asia/Bangkok' },
      };
      const skipped: WorkException = {
        ...localLeave,
        id: 'skipped-date',
        period: {
          kind: 'dates',
          startDate: '2011-12-30',
          endDate: '2011-12-31',
          timeZone: 'Pacific/Apia',
        },
      };
      await save(scopeId, 'seed', [
        change('records', before),
        change('records', inside),
        change('records', open),
        change('records', after),
        change('events', event('in', START)),
        change('events', event('out', PERIOD.endMs)),
        change('exceptions', localLeave),
        change('exceptions', skipped),
      ]);
      const pages = (
        await store.read(scopeId, {
          records: { table: 'records', overlap: PERIOD },
          owner: { table: 'records', eventIds: ['out', 'missing'], personIds: [PERSON] },
          noOwner: { table: 'records', eventIds: [] },
          wrongOwner: { table: 'records', eventIds: ['in'], personIds: ['other'] },
          events: { table: 'events', overlap: PERIOD },
          leave: { table: 'exceptions', overlap: PERIOD },
          skipped: {
            table: 'exceptions',
            overlap: {
              startMs: Date.parse('2011-12-29T00:00:00Z'),
              endMs: Date.parse('2012-01-01T00:00:00Z'),
            },
          },
        })
      ).pages;
      equal(pages.records!.items, [inside, open], 'Half-open overlap or open attendance.');
      equal(pages.owner!.items, [inside], 'Raw event ownership selector.');
      equal(pages.noOwner!.items, [], 'Empty event selector.');
      equal(pages.wrongOwner!.items, [], 'Event selector must combine with person.');
      equal(ids(pages.events!.items), ['in'], 'Point event half-open boundary.');
      equal(pages.leave!.items, [localLeave], 'Local-date exception overlap.');
      equal(pages.skipped!.items, [], 'Skipped local date has no elapsed time.');
    });

    await run('revision history, idempotency and exact retry', async (scopeId) => {
      const initial = record(scopeId, 'actual');
      const first = plan(scopeId, 'capture', [change('records', initial)]);
      equal(await executeCommand(store, first), first.result, 'Original result.');
      const corrected = {
        ...initial,
        revision: 2,
        endMs: START + 5 * HOUR,
        updatedAtMs: START + HOUR,
      };
      const revision = plan(scopeId, 'correct', [change('records', corrected, 1)]);
      await executeCommand(store, revision);
      equal(await executeCommand(store, first), first.result, 'Retry changed its result.');
      equal(
        await store.command(scopeId, first.audit.commandId),
        { state: 'complete', payloadKey: first.payloadKey, result: first.result },
        'Durable receipt.',
      );
      await rejects(
        executeCommand(store, { ...first, payloadKey: 'changed' }),
        'IDEMPOTENCY_CONFLICT',
      );
      await rejects(
        save(scopeId, 'stale', [change('records', { ...corrected, endMs: START + 6 * HOUR }, 1)]),
        'REVISION_CONFLICT',
      );
      equal(
        await rows(store, scopeId, { table: 'records', ids: ['actual'] }),
        [corrected],
        'Stale mutation changed current.',
      );
      equal(
        await store.history(scopeId, 'records', 'actual'),
        [
          { value: initial, audit: first.audit },
          { value: corrected, audit: revision.audit },
        ],
        'Historical values or audits changed.',
      );
      equal(
        await store.history(scopeId + '-other', 'records', 'actual'),
        [],
        'History scope isolation.',
      );
    });

    await run('concurrent identities and row revisions', async (scopeId) => {
      const initial = record(scopeId, 'actual');
      const first = plan(scopeId, 'same', [change('records', initial)]);
      const [a, b] = await Promise.all([
        executeCommand(store, first),
        executeCommand(store, first),
        save(scopeId, 'independent', [change('records', record(scopeId, 'other'))]),
      ]);
      equal(a, b, 'Concurrent identical command result.');
      expect(
        (await store.history(scopeId, 'records', 'actual')).length === 1,
        'Duplicate command wrote twice.',
      );
      equal(
        ids(await rows(store, scopeId, { table: 'records' })),
        ['actual', 'other'],
        'Independent command was blocked.',
      );
      await oneWinner(
        [
          save(scopeId, 'correct-a', [
            change('records', { ...initial, revision: 2, endMs: START + 5 * HOUR }, 1),
          ]),
          save(scopeId, 'correct-b', [
            change('records', { ...initial, revision: 2, endMs: START + 6 * HOUR }, 1),
          ]),
        ],
        'REVISION_CONFLICT',
      );
      expect(
        (await store.history(scopeId, 'records', 'actual')).length === 2,
        'Concurrent stale write advanced history.',
      );
    });

    await run('source, occurrence, evidence and engagement ownership', async (scopeId) => {
      const source = { system: 'importer', id: 'shared' };
      await oneWinner(
        [
          save(scopeId, 'source-a', [
            change('assignments', assignment(scopeId, 'source-a', { source })),
          ]),
          save(scopeId, 'source-b', [
            change('assignments', assignment(scopeId, 'source-b', { source })),
          ]),
        ],
        'IDEMPOTENCY_CONFLICT',
      );
      expect(
        (await rows(store, scopeId, { table: 'assignments', source })).length === 1,
        'Duplicate source.',
      );
      const occurrence = { patternId: 'pattern', occurrenceKey: 'date:0' };
      await oneWinner(
        [
          save(scopeId, 'occ-a', [change('assignments', assignment(scopeId, 'occ-a', occurrence))]),
          save(scopeId, 'occ-b', [change('assignments', assignment(scopeId, 'occ-b', occurrence))]),
        ],
        'IDEMPOTENCY_CONFLICT',
      );
      expect(
        (await rows(store, scopeId, { table: 'assignments', patternId: 'pattern' })).length === 1,
        'Duplicate occurrence.',
      );
      const evidence = { kind: 'events' as const, eventIds: ['shared-event'] };
      await oneWinner(
        [
          save(scopeId, 'event-a', [change('records', record(scopeId, 'event-a', { evidence }))]),
          save(scopeId, 'event-b', [change('records', record(scopeId, 'event-b', { evidence }))]),
        ],
        'IDEMPOTENCY_CONFLICT',
      );
      const owners = await rows(store, scopeId, { table: 'records', eventIds: ['shared-event'] });
      expect(owners.length === 1, 'Duplicate event ownership.');
      const owned = owners[0] as WorkRecord;
      const voided: WorkRecord = { ...owned, revision: 2, state: 'voided' };
      await save(scopeId, 'void', [change('records', voided, 1)]);
      await rejects(
        save(scopeId, 'discard-evidence', [
          change('records', { ...voided, revision: 3, evidence: { kind: 'manual' } }, 2),
        ]),
        'INVALID_TRANSITION',
      );
      await rejects(
        save(scopeId, 'reuse-evidence', [
          change('records', record(scopeId, 'reuse', { evidence })),
        ]),
        'IDEMPOTENCY_CONFLICT',
      );
      equal(
        await rows(store, scopeId, { table: 'records', eventIds: ['shared-event'] }),
        [voided],
        'Voiding released raw evidence.',
      );
      const arrangement = (id: string, engagementId: string): WorkArrangement => ({
        ...entity(scopeId, id),
        personId: PERSON,
        engagementId,
        effectiveFrom: DATE,
        timeZone: 'UTC',
      });
      await oneWinner(
        [
          save(scopeId, 'arr-a', [change('arrangements', arrangement('arr-a', ENGAGEMENT))]),
          save(scopeId, 'arr-b', [change('arrangements', arrangement('arr-b', ENGAGEMENT))]),
        ],
        'INVALID_RECORD',
      );
      await save(scopeId, 'arr-other', [
        change('arrangements', arrangement('arr-other', 'independent')),
      ]);
      expect(
        (await rows(store, scopeId, { table: 'arrangements', personIds: [PERSON] })).length === 2,
        'Unrelated engagement blocked.',
      );
    });

    await run(
      guarantee === 'atomic' ? 'atomic rollback' : 'optimistic partial publication',
      async (scopeId) => {
        const initial = assignment(scopeId, 'plan', {
          source: { system: 'importer', id: 'original' },
        });
        await save(scopeId, 'seed', [change('assignments', initial)]);
        const revised = { ...initial, revision: 2, source: { system: 'importer', id: 'revised' } };
        const fresh = record(scopeId, 'fresh');
        const missing = { ...initial, id: 'missing', revision: 2 };
        const batch = plan(scopeId, 'batch', [
          change('assignments', revised, 1),
          change('records', fresh),
          change('assignments', missing, 1),
        ]);
        await rejects(executeCommand(store, batch), 'REVISION_CONFLICT');
        if (guarantee === 'atomic') {
          equal(
            await rows(store, scopeId, { table: 'assignments', source: initial.source }),
            [initial],
            'Atomic rollback lost source index.',
          );
          equal(
            await rows(store, scopeId, { table: 'assignments', source: revised.source }),
            [],
            'Rolled-back source remains.',
          );
          equal(
            await rows(store, scopeId, { table: 'records' }),
            [],
            'Atomic batch published a prefix.',
          );
          expect(
            (await store.history(scopeId, 'assignments', 'plan')).length === 1,
            'Atomic failure wrote history.',
          );
          equal(
            await store.history(scopeId, 'records', 'fresh'),
            [],
            'Rolled-back insert history.',
          );
          equal(
            await store.command(scopeId, 'batch'),
            undefined,
            'Atomic rejection persisted receipt.',
          );
        } else {
          equal(
            await rows(store, scopeId, { table: 'assignments', source: revised.source }),
            [revised],
            'Optimistic prefix was rolled back.',
          );
          equal(
            await rows(store, scopeId, { table: 'records' }),
            [fresh],
            'Optimistic prefix missing.',
          );
          expect(
            (await store.history(scopeId, 'assignments', 'plan')).length === 2,
            'Optimistic history missing.',
          );
          equal(
            await store.command(scopeId, 'batch'),
            { state: 'pending', plan: batch },
            'Pending plan was changed.',
          );
        }
      },
    );

    await run('lost acknowledgement and exact recovery after a later revision', async (scopeId) => {
      const first = record(scopeId, 'first'),
        second = record(scopeId, 'second');
      const batch = plan(scopeId, 'batch', [change('records', first), change('records', second)]);
      const unreliable = loseResponse(store);
      let lost = false;
      try {
        await executeCommand(unreliable, batch);
      } catch (error) {
        lost = true;
        if (guarantee === 'optimistic')
          expect(
            error instanceof WorkforceCommandError &&
              error.confirmedWrites === 0 &&
              error.totalWrites === 2,
            'Incorrect interrupted-command metadata.',
          );
        else
          expect(
            error instanceof Error && error.message === 'Lost acknowledgement',
            'Atomic error was replaced.',
          );
      }
      expect(lost, 'Lost acknowledgement was not surfaced.');
      const expectedState = guarantee === 'atomic' ? 'complete' : 'pending';
      expect(
        (await store.command(scopeId, 'batch'))?.state === expectedState,
        'Durable recovery receipt state.',
      );
      equal(
        ids(await rows(store, scopeId, { table: 'records' })),
        guarantee === 'atomic' ? ['first', 'second'] : ['first'],
        'Wrong visible prefix.',
      );
      const corrected = { ...first, revision: 2, endMs: START + 5 * HOUR };
      await save(scopeId, 'correction', [change('records', corrected, 1)]);
      equal(await executeCommand(store, batch), batch.result, 'Recovered result differs.');
      equal(
        await rows(store, scopeId, { table: 'records' }),
        [corrected, second],
        'Recovery overwrote a later revision or lost a row.',
      );
      expect(
        (await store.history(scopeId, 'records', 'first')).length === 2,
        'Recovery repeated first write.',
      );
      expect(
        (await store.history(scopeId, 'records', 'second')).length === 1,
        'Recovery repeated second write.',
      );
      expect(
        (await store.command(scopeId, 'batch'))?.state === 'complete',
        'Recovery did not complete.',
      );
    });

    await run(
      'facade configuration, recurrence, attendance and review round trip',
      async (scopeId) => {
        const w = createWorkforce({
          store,
          scopeId,
          actorId: 'manager',
          defaultTimeZone: 'UTC',
          defaultAssignmentState: 'published',
          clock: () => START,
        });
        const activity = await w.activities.create({
          commandId: 'activity',
          id: 'activity',
          name: 'Work',
          code: 'work',
          defaultSegments: [
            {
              startMinute: 480,
              endMinute: 720,
              startDayOffset: 0,
              endDayOffset: 0,
              kind: 'active',
            },
          ],
        });
        const calendar = await w.calendars.create({
          commandId: 'calendar',
          id: 'calendar',
          week: ['rest-day', 'workday', 'workday', 'workday', 'workday', 'workday', 'rest-day'],
        });
        const policy = await w.policies.create({
          commandId: 'policy',
          id: 'policy',
          dailyOvertime: { thresholdMinutes: 180 },
          periodOvertime: {
            thresholdMinutes: 180,
            period: { kind: 'fixed-weeks', weeks: 2, anchorDate: DATE },
            count: [{ category: 'work' }, { category: 'paid-absence' }],
            eligible: [{ category: 'work' }],
            tiers: [{ code: 'contract-extra', upToMinutes: 60 }, { code: 'contract-extra-rest' }],
          },
          designatedOvertime: { codes: ['manual-ot'], tierCode: 'manual' },
          derivedTimeCodes: [
            {
              code: 'extra',
              select: { timeClass: 'overtime' },
              afterMinutes: 60,
              period: { kind: 'week' },
            },
          ],
          creditPaidBreaks: false,
        });
        const arrangement = await w.arrangements.create({
          commandId: 'arrangement',
          id: 'arrangement',
          personId: PERSON,
          effectiveFrom: DATE,
          calendarId: calendar.id,
          policyId: policy.id,
          weeklyTargetMinutes: 2400,
        });
        const pattern = await w.patterns.create({
          commandId: 'pattern',
          id: 'pattern',
          personId: PERSON,
          activityId: activity.id,
          anchorDate: DATE,
          recurrence: { frequency: 'daily' },
        });
        const materialized = await w.patterns.materialize({
          commandId: 'materialize',
          id: pattern.id,
          expectedRevision: pattern.revision,
          window: PERIOD,
          state: 'published',
        });
        expect(materialized.assignments.length === 1, 'Expected one recurring assignment.');
        const assignment = materialized.assignments[0]!;
        const actual = await w.attendance.confirmAssignment({
          commandId: 'confirm',
          assignmentId: assignment.id,
          expectedAssignmentRevision: assignment.revision,
        });
        await w.arrangements.create({
          commandId: 'second-arrangement',
          id: 'second-arrangement',
          personId: PERSON,
          engagementId: 'second',
          effectiveFrom: DATE,
          calendarId: calendar.id,
          policyId: policy.id,
        });
        const second = await w.assignments.create({
          commandId: 'second-plan',
          id: 'second-plan',
          personId: PERSON,
          engagementId: 'second',
          activityId: activity.id,
          startMs: START + 2 * HOUR,
          endMs: START + 6 * HOUR,
        });
        await w.attendance.confirmAssignment({
          commandId: 'second-confirm',
          assignmentId: second.id,
          expectedAssignmentRevision: second.revision,
        });
        const standby = await w.assignments.create({
          commandId: 'standby-plan',
          id: 'standby-plan',
          personId: PERSON,
          engagementId: arrangement.engagementId,
          kind: 'standby',
          startMs: START + 4 * HOUR,
          endMs: START + 6 * HOUR,
        });
        await w.attendance.confirmAssignment({
          commandId: 'standby-confirm',
          assignmentId: standby.id,
          expectedAssignmentRevision: standby.revision,
        });
        const absence = await w.exceptions.record({
          commandId: 'paid-absence',
          id: 'paid-absence',
          personId: PERSON,
          engagementId: arrangement.engagementId,
          type: 'absence',
          paid: true,
          period: { kind: 'interval', startMs: START + 6 * HOUR, endMs: START + 7 * HOUR },
        });
        equal(await w.exceptions.get(absence.id), absence, 'Explicit paid absence round trip.');
        equal(
          (
            await w.time.summarize({
              personIds: [PERSON],
              engagementIds: [arrangement.engagementId],
              startMs: START + 6 * HOUR,
              endMs: START + 7 * HOUR,
            })
          )[0]?.paidAbsenceMs,
          HOUR,
          'Paid absence quantity.',
        );
        const query = { personIds: [PERSON], startMs: START, endMs: START + 6 * HOUR };
        const preview = await w.time.calculate(query);
        const review = await w.reviews.approve({
          commandId: 'approve',
          id: 'review',
          query,
          expectedInputKey: calculationInputKey(preview),
        });
        expect(review.snapshot.summaries.length === 2, 'Expected two engagement summaries.');
        for (const summary of review.snapshot.summaries) {
          equal(summary.workedMs, 4 * HOUR, 'Reviewed engagement quantity.');
          equal(summary.dailyOvertimeMs, HOUR, 'Reviewed engagement overtime.');
        }
        const first = review.snapshot.summaries.find(
          (value) => value.engagementId === arrangement.engagementId,
        )!;
        equal(first.periodOvertimeMs, HOUR, 'Later paid absence consumes the longer-period quota.');
        equal(
          first.workedOvertimeMs,
          2 * HOUR,
          'Active overtime combines daily and period allocations.',
        );
        equal(first.overtimeByTier['contract-extra'], HOUR, 'Named tier retained in review.');
        equal(first.byDerivedCode?.extra, HOUR, 'Derived code retained in review.');
        equal(first.weeklyTargetMinutes, 2400, 'Weekly target is a scalar persisted value.');
        equal(first.plannedStandbyMs, 2 * HOUR, 'Planned standby quantity.');
        equal(first.standbyMs, 2 * HOUR, 'Observed standby quantity.');
        equal(first.attendedDutyCount, 2, 'Standby is included in attended duty count.');
        equal(first.workedDutyCount, 1, 'Standby remains outside active worked duty count.');
        equal(
          review.snapshot.personSummaries[0]?.plannedStandbyMs,
          2 * HOUR,
          'Person planned standby union.',
        );
        equal(review.snapshot.personSummaries[0]?.workedMs, 6 * HOUR, 'Reviewed person union.');
        equal(
          review.snapshot.personSummaries[0]?.overlappingWorkedMs,
          2 * HOUR,
          'Reviewed overlap quantity.',
        );
        expect(
          review.snapshot.issues.some(
            (issue) =>
              issue.code === 'cross-engagement-work-overlap' && issue.severity === 'warning',
          ),
          'Missing nonblocking cross-engagement advisory.',
        );
        equal(
          await w.time.summarizePeople(query),
          review.snapshot.personSummaries,
          'Summary-only person quantities.',
        );
        equal(await w.reviews.get(review.id), review, 'Review round trip.');
        equal(await w.activities.get(activity.id), activity, 'Activity round trip.');
        equal(await w.calendars.get(calendar.id), calendar, 'Calendar round trip.');
        equal(await w.policies.get(policy.id), policy, 'Policy round trip.');
        equal(await w.arrangements.get(arrangement.id), arrangement, 'Arrangement round trip.');
        equal(await w.patterns.get(pattern.id), pattern, 'Pattern round trip.');
        equal(await w.assignments.get(assignment.id), assignment, 'Assignment round trip.');
        expect(!(await w.reviews.status(review.id)).stale, 'New review unexpectedly stale.');
        await w.attendance.correct({
          commandId: 'correction',
          id: actual.id,
          expectedRevision: actual.revision,
          value: { endMs: START + 3 * HOUR },
          reason: 'Corrected checkout',
        });
        const changed = await w.reviews.status(review.id);
        expect(changed.stale, 'Changed evidence did not stale review.');
        equal(
          changed.currentInputKey,
          calculationInputKey(changed.current),
          'Current key matches current calculation.',
        );
        try {
          await w.reviews.approve({
            commandId: 'stale-approval',
            id: 'stale-review',
            query,
            expectedInputKey: review.inputKey,
          });
          throw new Error('Expected stale displayed calculation to reject.');
        } catch (error) {
          expect(
            error instanceof WorkforceReviewError && error.code === 'REVISION_CONFLICT',
            'Expected structured review rejection.',
          );
          equal(error.inputKey, changed.currentInputKey, 'Rejection current calculation key.');
          equal(error.issues, changed.current.issues, 'Rejection preserves current evidence.');
        }
        equal(await w.reviews.get(review.id), review, 'Saved review changed on correction.');
        // Exact duty identity reads extend a constraint check beyond the
        // report, without scanning unrelated history.
        const midnight = START + 16 * HOUR;
        await w.assignments.createMany({
          commandId: 'split-duty',
          values: [
            {
              id: 'split-before',
              personId: PERSON,
              engagementId: arrangement.engagementId,
              startMs: midnight - HOUR,
              endMs: midnight - 15 * 60_000,
              dutyId: 'split',
              state: 'draft',
            },
            {
              id: 'split-after',
              personId: PERSON,
              engagementId: arrangement.engagementId,
              startMs: midnight,
              endMs: midnight + HOUR,
              dutyId: 'split',
              state: 'draft',
            },
          ],
        });
        const constraint = await w.constraints.check({
          personIds: [PERSON],
          engagementIds: [arrangement.engagementId],
          startMs: midnight,
          endMs: midnight + HOUR,
          source: 'planned',
          rules: { minimumBreak: { afterWorkMinutes: 60, breakMinutes: 30 } },
        });
        expect(
          constraint.findings.some(
            (i) =>
              i.code === 'minimum-break' &&
              i.sourceIds.includes('split-before') &&
              i.sourceIds.includes('split-after'),
          ),
          'Split-duty constraints must use all duty segments.',
        );
        equal(
          constraint.context.startMs,
          midnight - HOUR,
          'Constraint context extends to full target duty.',
        );
        equal(
          (await w.assignments.find({ dutyIds: ['split'], personIds: [PERSON] })).items.length,
          2,
          'Duty identity selector.',
        );
        equal(
          (await w.attendance.find({ assignmentIds: [assignment.id] })).items.length,
          1,
          'Linked assignment selector.',
        );
        // Planning checks consume existing indexed facts, plus caller-owned
        // availability, person tags and demand. No new stored entity is needed.
        const planningLeave = await w.exceptions.record({
          commandId: 'planning-leave',
          id: 'planning-leave',
          personId: PERSON,
          engagementId: arrangement.engagementId,
          type: 'leave',
          paid: false,
          state: 'approved',
          period: { kind: 'interval', startMs: midnight + HOUR / 2, endMs: midnight + HOUR },
        });
        const planning = await w.constraints.checkPlanning({
          personIds: [PERSON],
          engagementIds: [arrangement.engagementId],
          startMs: midnight,
          endMs: midnight + HOUR,
          availability: [
            {
              personId: PERSON,
              unavailable: [{ startMs: midnight + HOUR / 4, endMs: midnight + HOUR / 2 }],
            },
          ],
          personTags: [{ personId: PERSON, codes: ['qualified'] }],
          staffing: [
            {
              id: 'coverage',
              startMs: midnight,
              endMs: midnight + HOUR,
              minimumPeople: 1,
              requiredPersonCodes: ['qualified'],
            },
          ],
        });
        equal(
          planning.coverage[0]?.slices,
          [
            {
              startMs: midnight,
              endMs: midnight + HOUR / 4,
              plannedPeople: 1,
              eligiblePeople: 1,
              missingPeople: 0,
            },
            {
              startMs: midnight + HOUR / 4,
              endMs: midnight + HOUR,
              plannedPeople: 1,
              eligiblePeople: 0,
              missingPeople: 1,
            },
          ],
          'Staffing coverage excludes caller unavailability and approved leave.',
        );
        expect(
          planning.findings.some(
            (f) =>
              f.code === 'approved-exception-overlap' && f.exceptionIds.includes(planningLeave.id),
          ),
          'Planning reads approved exception evidence.',
        );
        expect(
          planning.findings.some(
            (f) => f.code === 'outside-availability' && f.assignmentIds.includes('split-after'),
          ),
          'Planning retains assignment evidence.',
        );
        equal(
          (await w.assignments.get('split-after')).state,
          'draft',
          'A check never changes a plan.',
        );
        const account = await w.leaveBalances.create({
          commandId: 'account',
          id: 'annual',
          personId: PERSON,
          engagementId: arrangement.engagementId,
          code: 'annual',
          unit: 'days',
          timeZone: 'UTC',
        });
        const granted = await w.leaveBalances.grant({
          commandId: 'grant',
          id: account.id,
          expectedRevision: account.revision,
          grant: { id: 'year', quantity: 10, availableFrom: DATE },
          reason: 'Entitlement',
        });
        const leave = await w.leaveBalances.request({
          commandId: 'request',
          accountId: account.id,
          expectedRevision: granted.revision,
          requestId: 'leave',
          quantity: 2,
          paid: true,
          period: { kind: 'interval', startMs: START + 8 * HOUR, endMs: START + 9 * HOUR },
        });
        equal(await w.leaveBalances.get(account.id), leave.account, 'Leave account round trip.');
        equal(
          await w.exceptions.get(leave.exception.id),
          leave.exception,
          'Tracked exception round trip.',
        );
        equal(
          (await w.leaveBalances.balance({ id: account.id, date: DATE })).availableQuantity,
          8,
          'Reserved balance.',
        );
        const approved = await w.exceptions.approve({
          commandId: 'approve-leave',
          id: leave.exception.id,
          expectedRevision: leave.exception.revision,
          reason: 'Approved',
        });
        equal(
          (await w.leaveBalances.balance({ id: account.id, date: DATE })).approvedQuantity,
          2,
          'Approved balance.',
        );
        await w.exceptions.cancel({
          commandId: 'cancel-leave',
          id: approved.id,
          expectedRevision: approved.revision,
          reason: 'Cancelled',
        });
        equal(
          (await w.leaveBalances.balance({ id: account.id, date: DATE })).availableQuantity,
          10,
          'Cancelled leave releases balance.',
        );
        equal(
          (await w.leaveBalances.history(account.id)).length,
          3,
          'Leave account revision history.',
        );
        const competing = (requestId: string) =>
          w.leaveBalances.request({
            commandId: 'competing-' + requestId,
            accountId: account.id,
            expectedRevision: leave.account.revision,
            requestId,
            quantity: 6,
            paid: true,
            period: { kind: 'interval', startMs: START + 9 * HOUR, endMs: START + 10 * HOUR },
          });
        await oneWinner([competing('a'), competing('b')], 'REVISION_CONFLICT');
        equal(
          (await w.leaveBalances.balance({ id: account.id, date: DATE })).availableQuantity,
          4,
          'Concurrent requests cannot overdraw.',
        );
      },
    );

    return { guarantee, passed };
  } finally {
    await options.disposeStore?.(store);
  }
}
