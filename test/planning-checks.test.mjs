import test from 'node:test';
import assert from 'node:assert/strict';
import {
  checkPlanning,
  expandAvailability,
  expandWorkPattern,
  createWorkforce,
  createMemoryStore,
  localDayInterval,
  resolveLocalDateTime,
} from '../dist/index.js';
import { assignment, exception, pattern, MONDAY, HOUR, DAY, MINUTE } from './fixtures.mjs';

const start = MONDAY + 8 * HOUR,
  end = start + 8 * HOUR;
const period = { startMs: start, endMs: end };
const people = ['a', 'b', 'c', 'd'];
const shift = (id, personId, startMs = start, endMs = end, extra = {}) =>
  assignment(id, startMs, endMs, {
    personId,
    engagementId: 'default',
    activityId: 'service',
    locationId: 'site',
    ...extra,
  });
const timeoff = (id, personId, startMs, endMs, extra = {}) =>
  exception(id, startMs, endMs, {
    personId,
    engagementId: 'default',
    ...extra,
  });
function evaluate(assignments, extra = {}) {
  return checkPlanning({ ...period, personIds: people, assignments, exceptions: [], ...extra });
}
function counts(result, id) {
  return result.coverage
    .find((c) => c.requirementId === id)
    .slices.map((s) => [
      (s.startMs - start) / HOUR,
      (s.endMs - start) / HOUR,
      s.plannedPeople,
      s.eligiblePeople,
      s.missingPeople,
    ]);
}

test('staffing counts distinct people, accounts for breaks, availability, leave and qualifications', () => {
  const assignments = [
    shift('a', 'a', start, end, {
      breaks: [{ startMs: start + 4 * HOUR, endMs: start + 5 * HOUR, paid: true }],
    }),
    shift('duplicate-a', 'a', start, start + 4 * HOUR),
    shift('b', 'b'),
    shift('c', 'c', start + 2 * HOUR, end),
    shift('d', 'd', start, end, { kind: 'standby' }),
  ];
  const result = evaluate(assignments, {
    availability: [
      { personId: 'c', unavailable: [{ startMs: start + 4 * HOUR, endMs: start + 6 * HOUR }] },
    ],
    exceptions: [timeoff('leave', 'c', start + 6 * HOUR, start + 7 * HOUR)],
    personTags: [
      { personId: 'a', codes: ['qualified'] },
      { personId: 'c', codes: ['qualified'] },
    ],
    qualifications: [
      {
        id: 'qualification',
        select: { kind: 'active', locationId: 'site' },
        requiredPersonCodes: ['qualified'],
      },
    ],
    staffing: [
      { id: 'coverage', ...period, minimumPeople: 2, select: { locationId: 'site' } },
      { id: 'oncall', ...period, minimumPeople: 1, select: { kind: 'standby' } },
    ],
  });
  assert.deepEqual(counts(result, 'coverage'), [
    [0, 2, 2, 1, 1],
    [2, 4, 3, 2, 0],
    [4, 5, 2, 0, 2],
    [5, 7, 3, 1, 1],
    [7, 8, 3, 2, 0],
  ]);
  assert.deepEqual(counts(result, 'oncall'), [[0, 8, 1, 1, 0]]);
  const overlap = result.findings.find((f) => f.code === 'assignment-overlap');
  assert.equal(overlap.personId, 'a');
  assert.deepEqual(overlap.assignmentIds, ['a', 'duplicate-a']);
  assert.deepEqual(overlap.interval, { startMs: start, endMs: start + 4 * HOUR });
  const unqualified = result.findings.find((f) => f.code === 'missing-qualification');
  assert.equal(unqualified.personId, 'b');
  assert.deepEqual(unqualified.missingCodes, ['qualified']);
  const leave = result.findings.find((f) => f.code === 'approved-exception-overlap');
  assert.deepEqual(leave.exceptionIds, ['leave']);
  assert.deepEqual(leave.interval, { startMs: start + 6 * HOUR, endMs: start + 7 * HOUR });
  const availability = result.findings.find((f) => f.code === 'outside-availability');
  assert.deepEqual(availability.interval, { startMs: start + 4 * HOUR, endMs: start + 6 * HOUR });
  assert.equal(result.findings.filter((f) => f.code === 'staffing-shortfall').length, 3);
  assert.equal(result.inputs.length, 6);
});

test('coverage requirements are independent, tags must match one assignment, qualifications belong to people', () => {
  const assignments = [
    shift('x', 'a', start, end, { classificationCodes: ['triage', 'licensed'], locationId: 'x' }),
    shift('y', 'a', start, end, {
      classificationCodes: ['procedure'],
      locationId: 'y',
      engagementId: 'other',
    }),
    shift('z', 'b', start, end, { classificationCodes: ['licensed', 'triage'], locationId: 'x' }),
  ];
  const result = evaluate(assignments, {
    personTags: [{ personId: 'a', codes: ['licensed'] }],
    staffing: [
      {
        id: 'x',
        ...period,
        minimumPeople: 2,
        select: { locationId: 'x', requiredAssignmentCodes: ['triage'] },
        requiredPersonCodes: ['licensed'],
      },
      {
        id: 'y',
        ...period,
        minimumPeople: 1,
        select: { locationId: 'y' },
        requiredPersonCodes: ['licensed'],
      },
      {
        id: 'same-record',
        ...period,
        minimumPeople: 1,
        select: { requiredAssignmentCodes: ['triage', 'procedure'] },
      },
      { id: 'engagement', ...period, minimumPeople: 1, select: { engagementId: 'other' } },
    ],
  });
  assert.deepEqual(counts(result, 'x'), [[0, 8, 2, 1, 1]]);
  assert.deepEqual(counts(result, 'y'), [[0, 8, 1, 1, 0]]);
  assert.deepEqual(counts(result, 'same-record'), [[0, 8, 0, 0, 1]]);
  assert.deepEqual(counts(result, 'engagement'), [[0, 8, 1, 1, 0]]);
  assert.deepEqual(result.findings.find((f) => f.code === 'assignment-overlap').assignmentIds, [
    'x',
    'y',
  ]);
});

test('person and engagement availability intersect, exclusions win, omitted availability is unrestricted', () => {
  const result = evaluate(
    [
      shift('default', 'a'),
      shift('other', 'a', start, end, { engagementId: 'other' }),
      shift('b', 'b'),
      shift('c', 'c'),
    ],
    {
      availability: [
        { personId: 'a', available: [{ startMs: start, endMs: start + 6 * HOUR }] },
        {
          personId: 'a',
          engagementId: 'other',
          available: [{ startMs: start + 2 * HOUR, endMs: end }],
          unavailable: [{ startMs: start + 3 * HOUR, endMs: start + 4 * HOUR }],
        },
        { personId: 'b', available: [] },
      ],
      staffing: [
        { id: 'default', ...period, minimumPeople: 1, select: { engagementId: 'default' } },
        { id: 'other', ...period, minimumPeople: 1, select: { engagementId: 'other' } },
      ],
    },
  );
  assert.deepEqual(counts(result, 'default'), [
    [0, 6, 3, 2, 0],
    [6, 8, 3, 1, 0],
  ]);
  assert.deepEqual(counts(result, 'other'), [
    [0, 2, 1, 0, 1],
    [2, 3, 1, 1, 0],
    [3, 4, 1, 0, 1],
    [4, 6, 1, 1, 0],
    [6, 8, 1, 0, 1],
  ]);
});

test('published-only selection, half-open clipping, missing staff and disabled checks', () => {
  const assignments = [
    shift('draft', 'a', start, end, { state: 'draft' }),
    shift('cancelled', 'b', start, end, { state: 'cancelled' }),
    shift('before', 'a', start - HOUR, start),
    shift('outside', 'not-selected'),
    shift('published', 'c', start + HOUR, end + HOUR),
  ];
  const options = {
    includeDrafts: false,
    staffing: [
      { id: 'none', startMs: start - HOUR, endMs: start + HOUR, minimumPeople: 1 },
      { id: 'tail', startMs: start + 7 * HOUR, endMs: end + HOUR, minimumPeople: 2 },
      { id: 'not-in-window', startMs: end, endMs: end + HOUR, minimumPeople: 1 },
    ],
  };
  const result = evaluate(assignments, options);
  assert.deepEqual(counts(result, 'none'), [[0, 1, 0, 0, 1]]);
  assert.deepEqual(counts(result, 'tail'), [[7, 8, 1, 1, 1]]);
  assert.equal(result.coverage.length, 2);
  assert.deepEqual(
    result.inputs.map((i) => i.id),
    ['published'],
  );
  const unchecked = evaluate([shift('a', 'a'), shift('duplicate', 'a')], {
    checkExceptions: false,
    checkOverlaps: false,
    exceptions: [timeoff('leave', 'a', start, end)],
    staffing: [{ id: 'all', ...period, minimumPeople: 1 }],
  });
  assert.equal(unchecked.findings.length, 0);
  assert.deepEqual(counts(unchecked, 'all'), [[0, 8, 1, 1, 0]]);
  assert.equal(unchecked.inputs.length, 2);
});

test('overlapping breaks do not count as simultaneous active assignments; standby is independent', () => {
  const result = evaluate(
    [
      shift('first', 'a', start, start + 4 * HOUR, {
        breaks: [{ startMs: start + 2 * HOUR, endMs: start + 3 * HOUR, paid: false }],
      }),
      shift('covers-break', 'a', start + 2 * HOUR, start + 3 * HOUR),
      shift('standby', 'a', start, end, { kind: 'standby' }),
      shift('next', 'a', start + 4 * HOUR, end),
    ],
    { staffing: [{ id: 'active', ...period, minimumPeople: 1 }] },
  );
  assert.equal(result.findings.length, 0);
  assert.deepEqual(counts(result, 'active'), [[0, 8, 1, 1, 0]]);
});

test('approved date exceptions apply only to their own engagement; pending leave does not remove coverage', () => {
  const zone = 'Asia/Bangkok';
  const range = localDayInterval('2026-12-07', zone);
  const midnight = range.startMs;
  const assignments = [
    shift('night', 'a', midnight - HOUR, midnight + 3 * HOUR),
    shift('other', 'a', midnight, midnight + 3 * HOUR, { engagementId: 'other' }),
  ];
  const result = checkPlanning({
    personIds: ['a'],
    startMs: midnight - HOUR,
    endMs: midnight + 3 * HOUR,
    assignments,
    exceptions: [
      timeoff('leave', 'a', midnight, range.endMs, {
        period: { kind: 'dates', startDate: '2026-12-07', endDate: '2026-12-08', timeZone: zone },
      }),
      timeoff('requested', 'a', midnight, midnight + 3 * HOUR, {
        engagementId: 'other',
        state: 'requested',
      }),
    ],
    staffing: [
      {
        id: 'default',
        startMs: midnight - HOUR,
        endMs: midnight + 3 * HOUR,
        minimumPeople: 1,
        select: { engagementId: 'default' },
      },
    ],
  });
  assert.deepEqual(result.coverage[0].slices, [
    {
      startMs: midnight - HOUR,
      endMs: midnight,
      plannedPeople: 1,
      eligiblePeople: 1,
      missingPeople: 0,
    },
    {
      startMs: midnight,
      endMs: midnight + 3 * HOUR,
      plannedPeople: 1,
      eligiblePeople: 0,
      missingPeople: 1,
    },
  ]);
  assert.deepEqual(
    result.findings
      .filter((f) => f.code === 'approved-exception-overlap')
      .map((f) => f.assignmentIds),
    [['night']],
  );
  assert.ok(result.inputs.some((i) => i.id === 'leave'));
  assert.ok(!result.inputs.some((i) => i.id === 'requested'));
});

test('recurring availability reuses exact local segments, overnight offsets, exclusions and overrides', () => {
  const zone = 'Asia/Bangkok';
  const interval = { startMinute: 22 * 60, startDayOffset: 0, endMinute: 6 * 60, endDayOffset: 1 };
  const schedule = {
    timeZone: zone,
    anchorDate: '2026-12-07',
    untilDate: '2026-12-21',
    recurrence: { frequency: 'weekly', weekdays: [1, 3] },
    segments: [interval],
    excludedDates: ['2026-12-09'],
    overrides: { '2026-12-14': [{ ...interval, endMinute: 4 * 60 }] },
  };
  const w = {
    startMs: localDayInterval('2026-12-08', zone).startMs,
    endMs: localDayInterval('2026-12-17', zone).endMs,
  };
  const expanded = expandAvailability(schedule, w);
  const expected = [
    {
      startMs: w.startMs,
      endMs: resolveLocalDateTime({ date: '2026-12-08', minute: 360, timeZone: zone }),
    },
    {
      startMs: resolveLocalDateTime({ date: '2026-12-14', minute: 1320, timeZone: zone }),
      endMs: resolveLocalDateTime({ date: '2026-12-15', minute: 240, timeZone: zone }),
    },
    {
      startMs: resolveLocalDateTime({ date: '2026-12-16', minute: 1320, timeZone: zone }),
      endMs: resolveLocalDateTime({ date: '2026-12-17', minute: 360, timeZone: zone }),
    },
  ];
  assert.deepEqual(expanded, expected);
  const result = checkPlanning({
    personIds: ['a'],
    ...w,
    assignments: [shift('early', 'a', w.startMs, w.startMs + 8 * HOUR)],
    exceptions: [],
    availability: [{ personId: 'a', available: [schedule] }],
  });
  assert.deepEqual(result.findings, [
    {
      code: 'outside-availability',
      personId: 'a',
      engagementId: 'default',
      assignmentIds: ['early'],
      interval: { startMs: w.startMs + 6 * HOUR, endMs: w.startMs + 8 * HOUR },
    },
  ]);
});

test('recurrence DST choices are explicit and identical to existing work-pattern semantics', () => {
  const zone = 'America/New_York';
  const day = localDayInterval('2026-03-08', zone);
  const segment = { startMinute: 60, startDayOffset: 0, endMinute: 240, endDayOffset: 0 };
  const schedule = {
    timeZone: zone,
    anchorDate: '2026-03-08',
    untilDate: '2026-03-09',
    recurrence: { frequency: 'daily' },
    segments: [segment],
  };
  const actual = expandAvailability(schedule, day);
  assert.equal(actual[0].endMs - actual[0].startMs, 2 * HOUR);
  const p = pattern({
    ...schedule,
    recurrence: { frequency: 'daily', interval: 1 },
    segments: [{ ...segment, kind: 'active' }],
  });
  assert.deepEqual(
    actual,
    expandWorkPattern(p, day).map(({ startMs, endMs }) => ({ startMs, endMs })),
  );
  const gap = { ...schedule, segments: [{ ...segment, startMinute: 150 }] };
  assert.throws(() => expandAvailability(gap, day), { code: 'AMBIGUOUS_TIME' });
  assert.equal(
    expandAvailability({ ...gap, disambiguation: 'later' }, day)[0].endMs -
      expandAvailability({ ...gap, disambiguation: 'later' }, day)[0].startMs,
    30 * MINUTE,
  );
});

test('pure proposed roster evaluates without pretending unsaved plans have persisted revisions', () => {
  const proposed = expandWorkPattern(
    pattern({
      personId: 'a',
      anchorDate: '2026-12-07',
      recurrence: { frequency: 'weekly', interval: 1, weekdays: [1] },
    }),
    period,
  );
  const result = evaluate(proposed, {
    staffing: [{ id: 'coverage', ...period, minimumPeople: 1 }],
  });
  assert.deepEqual(result.inputs, []);
  assert.deepEqual(counts(result, 'coverage'), [[0, 8, 1, 1, 0]]);
});

test('facade reads bounded plans and approved exceptions without writes or automatic enforcement', async () => {
  const base = createMemoryStore(),
    reads = [];
  const store = {
    ...base,
    read(scope, queries) {
      reads.push(JSON.parse(JSON.stringify(queries)));
      return base.read(scope, queries);
    },
  };
  const w = createWorkforce({ store, scopeId: 'example', actorId: 'manager' });
  const draft = await w.assignments.create({
    commandId: 'plan',
    id: 'plan',
    personId: 'a',
    startMs: start,
    endMs: end,
  });
  await w.exceptions.record({
    commandId: 'leave',
    id: 'leave',
    personId: 'a',
    type: 'leave',
    paid: true,
    state: 'approved',
    period: { kind: 'interval', startMs: start, endMs: start + HOUR },
  });
  await w.assignments.create({
    commandId: 'outside',
    id: 'outside',
    personId: 'b',
    startMs: start,
    endMs: end,
  });
  reads.length = 0;
  const q = {
    personIds: ['a'],
    ...period,
    staffing: [{ id: 'coverage', ...period, minimumPeople: 1 }],
  };
  const result = await w.constraints.checkPlanning(q);
  assert.deepEqual(counts(result, 'coverage'), [
    [0, 1, 1, 0, 1],
    [1, 8, 1, 1, 0],
  ]);
  assert.equal(result.inputs.length, 2);
  assert.equal(reads.length, 1);
  for (const query of Object.values(reads[0])) {
    assert.deepEqual(query.personIds, ['a']);
    assert.deepEqual(query.overlap, period);
  }
  assert.deepEqual(reads[0].exceptions.states, ['approved']);
  assert.equal((await w.assignments.get(draft.id)).revision, draft.revision);
  // Findings do not enforce product policy.
  const published = await w.assignments.publish({
    commandId: 'publish',
    id: draft.id,
    expectedRevision: draft.revision,
  });
  assert.equal(published.state, 'published');
  assert.deepEqual(await w.constraints.checkPlanning({ ...q, includeDrafts: false }), {
    ...result,
    inputs: result.inputs.map((i) =>
      i.table === 'assignments' ? { ...i, revision: published.revision } : i,
    ),
  });
});

test('invalid duplicate inputs and nonpositive demand reject instead of silently replacing rules', () => {
  assert.throws(() => evaluate([shift('a', 'a'), shift('a', 'a')]), { code: 'INVALID_RECORD' });
  assert.throws(() => evaluate([], { availability: [{ personId: 'a' }, { personId: 'a' }] }), {
    code: 'INVALID_RECORD',
  });
  assert.throws(
    () =>
      evaluate([], {
        personTags: [
          { personId: 'a', codes: [] },
          { personId: 'a', codes: [] },
        ],
      }),
    { code: 'INVALID_RECORD' },
  );
  assert.throws(() => evaluate([], { staffing: [{ id: 'bad', ...period, minimumPeople: 0 }] }), {
    code: 'INVALID_POLICY',
  });
  assert.throws(
    () =>
      evaluate([], {
        staffing: [
          { id: 'bad', ...period, minimumPeople: 1 },
          { id: 'bad', ...period, minimumPeople: 1 },
        ],
      }),
    { code: 'INVALID_RECORD' },
  );
});

test('staffing and overlap slices agree with independent minute-grid evaluation across 150 mixed rosters', () => {
  let seed = 436751;
  const rand = (n) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 8) % n;
  };
  const tiny = { startMs: start, endMs: start + 24 * MINUTE };
  const minute = (n) => start + n * MINUTE;
  const covers = (x, t) => x.startMs <= t && t < x.endMs;
  for (let sample = 0; sample < 150; sample++) {
    const assignments = [],
      exceptions = [],
      availability = [],
      personTags = [];
    for (const personId of people) {
      personTags.push({ personId, codes: rand(2) ? ['qualified'] : [] });
      if (rand(2))
        availability.push({
          personId,
          available: [{ startMs: minute(rand(7)), endMs: minute(18 + rand(7)) }],
          unavailable: [{ startMs: minute(8), endMs: minute(9 + rand(6)) }],
        });
      if (rand(2))
        exceptions.push(
          timeoff('leave-' + personId, personId, minute(7), minute(8 + rand(8)), {
            state: rand(2) ? 'approved' : 'requested',
          }),
        );
      for (let i = 0; i < 5; i++) {
        const a = rand(20),
          b = a + 1 + rand(24 - a),
          pause = rand(b - a);
        const row = shift(personId + '-' + i, personId, minute(a), minute(b), {
          kind: rand(4) ? 'active' : 'standby',
          locationId: rand(2) ? 'x' : 'y',
          classificationCodes: rand(2) ? ['skill'] : [],
          state: rand(4) ? 'published' : 'draft',
          engagementId: rand(2) ? 'default' : 'other',
          breaks: pause
            ? [{ startMs: minute(a), endMs: minute(a + pause), paid: rand(2) === 1 }]
            : [],
        });
        assignments.push(row);
      }
    }
    const includeDrafts = rand(2) === 1;
    const requirements = [
      {
        id: 'x',
        ...tiny,
        minimumPeople: 2,
        select: { locationId: 'x' },
        requiredPersonCodes: ['qualified'],
      },
      {
        id: 'skill',
        startMs: minute(2),
        endMs: minute(22),
        minimumPeople: 1,
        select: { requiredAssignmentCodes: ['skill'] },
      },
      { id: 'standby', ...tiny, minimumPeople: 1, select: { kind: 'standby' } },
    ];
    const result = checkPlanning({
      ...tiny,
      personIds: people,
      assignments,
      exceptions,
      availability,
      personTags,
      includeDrafts,
      staffing: requirements,
    });
    for (let m = 0; m < 24; m++) {
      const t = minute(m);
      const active = assignments.filter(
        (a) =>
          (includeDrafts || a.state === 'published') &&
          covers(a, t) &&
          !a.breaks.some((b) => covers(b, t)),
      );
      const eligible = (a) => {
        const rule = availability.find((v) => v.personId === a.personId);
        if (
          rule &&
          (!rule.available.some((v) => covers(v, t)) || rule.unavailable.some((v) => covers(v, t)))
        )
          return false;
        return !exceptions.some(
          (e) =>
            e.personId === a.personId &&
            e.engagementId === a.engagementId &&
            e.state === 'approved' &&
            covers(e.period, t),
        );
      };
      for (const req of requirements) {
        if (!covers(req, t)) continue;
        const matching = active.filter(
          (a) =>
            a.kind === (req.select.kind ?? 'active') &&
            (!req.select.locationId || a.locationId === req.select.locationId) &&
            (req.select.requiredAssignmentCodes ?? []).every((c) =>
              a.classificationCodes.includes(c),
            ),
        );
        const selected = matching.filter(
          (a) =>
            eligible(a) &&
            (req.requiredPersonCodes ?? []).every((c) =>
              personTags.find((x) => x.personId === a.personId).codes.includes(c),
            ),
        );
        const expectedPlanned = new Set(matching.map((a) => a.personId)).size,
          expectedEligible = new Set(selected.map((a) => a.personId)).size;
        const actual = result.coverage
          .find((c) => c.requirementId === req.id)
          .slices.find((s) => covers(s, t));
        assert.equal(actual.plannedPeople, expectedPlanned, 'planned sample ' + sample);
        assert.equal(actual.eligiblePeople, expectedEligible, 'eligible sample ' + sample);
        assert.equal(actual.missingPeople, Math.max(0, req.minimumPeople - expectedEligible));
      }
      for (const personId of people) {
        const ids = active
          .filter((a) => a.personId === personId && a.kind === 'active')
          .map((a) => a.id)
          .sort();
        const actual = result.findings.find(
          (f) =>
            f.code === 'assignment-overlap' && f.personId === personId && covers(f.interval, t),
        );
        assert.deepEqual(
          actual?.assignmentIds,
          ids.length > 1 ? ids : undefined,
          'overlap sample ' + sample,
        );
      }
    }
  }
});
