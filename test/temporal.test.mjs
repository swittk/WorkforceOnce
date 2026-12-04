import test from 'node:test';
import assert from 'node:assert/strict';
import {
  assertInterval,
  overlaps,
  unionIntervals,
  intersectIntervals,
  subtractIntervals,
  clipIntervals,
  sumDurationMs,
  splitInterval,
} from '../dist/intervals.js';
import {
  assertLocalDate,
  localDateAt,
  localDateTimeAt,
  addLocalDays,
  daysBetween,
  weekday,
  startOfWeekDate,
  resolveLocalDateTime,
  localDayInterval,
  expandCalculationContext,
  timeZoneTransitionBoundaries,
} from '../dist/time.js';
import {
  expandWorkPattern,
  patternMatchesDate,
  resolveCalendarDay,
  validateLocalSegment,
} from '../dist/planning.js';

const hour = 3_600_000;
const ms = (value) => Date.parse(value);
const interval = (startMs, endMs) => ({ startMs, endMs });
const physical = (start, end) => interval(ms(start), ms(end));
const errorCode = (expected) => (error) => error.code === expected;
const segment = (startMinute = 480, endMinute = 960, extra = {}) => ({
  startMinute,
  startDayOffset: 0,
  endMinute,
  endDayOffset: 0,
  kind: 'active',
  ...extra,
});
const pattern = (extra) => ({
  id: 'pattern-a',
  scopeId: 'sample',
  revision: 1,
  createdAtMs: 0,
  updatedAtMs: 0,
  personId: 'person-a',
  engagementId: 'engagement-a',
  timeZone: 'Asia/Bangkok',
  anchorDate: '2026-11-30',
  recurrence: { frequency: 'weekly', interval: 2, weekdays: [1] },
  segments: [segment()],
  classificationCodes: ['duty'],
  excludedDates: [],
  overrides: {},
  disambiguation: 'reject',
  ...extra,
});

function coverage(intervals) {
  const result = new Set();
  for (const item of intervals) for (let n = item.startMs; n < item.endMs; n++) result.add(n);
  return [...result].sort((a, b) => a - b);
}

test('half-open interval algebra merges adjacency and subtracts overlapping exclusions only once', () => {
  const input = [interval(10, 20), interval(0, 5), interval(5, 12), interval(30, 40)];
  assert.deepEqual(unionIntervals(input), [interval(0, 20), interval(30, 40)]);
  assert.equal(overlaps(interval(0, 5), interval(5, 8)), false);
  assert.equal(overlaps(interval(5, 5), interval(0, 8)), false);
  assert.deepEqual(unionIntervals([interval(5, 5)]), []);
  assert.deepEqual(intersectIntervals(input, [interval(4, 32)]), [
    interval(4, 20),
    interval(30, 32),
  ]);
  assert.deepEqual(subtractIntervals(input, [interval(3, 8), interval(6, 15), interval(18, 35)]), [
    interval(0, 3),
    interval(15, 18),
    interval(35, 40),
  ]);
  assert.deepEqual(clipIntervals(input, interval(4, 32)), [interval(4, 20), interval(30, 32)]);
  assert.equal(sumDurationMs(unionIntervals(input)), 30);
  assert.deepEqual(input[0], interval(10, 20));
});

test('interval set operations match an independent deterministic grid oracle', () => {
  let seed = 93817;
  const next = (limit) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed % limit;
  };
  const createSet = () =>
    Array.from({ length: next(8) }, () => {
      const start = next(30) - 10;
      return interval(start, start + next(10) + 1);
    });
  for (let sample = 0; sample < 200; sample++) {
    const left = createSet(),
      right = createSet();
    const a = coverage(left),
      b = new Set(coverage(right));
    assert.deepEqual(coverage(unionIntervals(left)), a);
    assert.deepEqual(
      coverage(intersectIntervals(left, right)),
      a.filter((n) => b.has(n)),
    );
    assert.deepEqual(
      coverage(subtractIntervals(left, right)),
      a.filter((n) => !b.has(n)),
    );
    assert.equal(
      sumDurationMs(intersectIntervals(left, right)) +
        sumDurationMs(subtractIntervals(left, right)),
      a.length,
    );
  }
});

test('partitioning ignores duplicate and exterior boundaries', () => {
  assert.deepEqual(splitInterval(interval(0, 12), [12, 5, 5, -1, 8, 0, 20]), [
    interval(0, 5),
    interval(5, 8),
    interval(8, 12),
  ]);
  assert.throws(() => assertInterval(interval(10, 10)), errorCode('INVALID_INTERVAL'));
  assert.throws(() => assertInterval(interval(1.5, 2)), errorCode('INVALID_INTERVAL'));
});

test('Gregorian date arithmetic is independent of host locale', () => {
  assert.equal(addLocalDays('2024-02-28', 1), '2024-02-29');
  assert.equal(addLocalDays('2024-03-01', -1), '2024-02-29');
  assert.equal(daysBetween('2024-02-28', '2024-03-01'), 2);
  assert.equal(weekday('2026-12-06'), 0);
  assert.equal(startOfWeekDate('2026-12-06', 1), '2026-11-30');
  assert.throws(() => assertLocalDate('2026-02-29'), errorCode('INVALID_DATE'));
  assert.throws(() => assertLocalDate('2026-2-09'), errorCode('INVALID_DATE'));
});

test('explicit zones support Bangkok, non-hour offsets and exact milliseconds', () => {
  assert.equal(
    resolveLocalDateTime({ date: '2026-12-07', minute: 1320, timeZone: 'Asia/Bangkok' }),
    ms('2026-12-07T15:00:00Z'),
  );
  assert.equal(
    resolveLocalDateTime({ date: '2026-12-07', minute: 540, timeZone: 'Asia/Kathmandu' }),
    ms('2026-12-07T03:15:00Z'),
  );
  assert.equal(localDateAt(ms('2026-12-06T18:00:00Z'), 'Asia/Bangkok'), '2026-12-07');
  assert.deepEqual(localDateTimeAt(ms('2026-12-06T18:23:45.678Z'), 'Asia/Bangkok'), {
    date: '2026-12-07',
    minute: 83,
    second: 45,
    millisecond: 678,
  });
  assert.throws(
    () => resolveLocalDateTime({ date: '2026-12-07', minute: 1440, timeZone: 'UTC' }),
    errorCode('INVALID_DATE'),
  );
  assert.throws(
    () => resolveLocalDateTime({ date: '2026-12-07', minute: 0, timeZone: 'Unknown/Zone' }),
    errorCode('INVALID_DATE'),
  );
});

test('authored gaps and folds require an explicit earlier or later choice', () => {
  const gap = { date: '2026-03-08', minute: 150, timeZone: 'America/New_York' };
  assert.throws(() => resolveLocalDateTime(gap), errorCode('AMBIGUOUS_TIME'));
  assert.equal(
    resolveLocalDateTime({ ...gap, disambiguation: 'earlier' }),
    ms('2026-03-08T06:30:00Z'),
  );
  assert.equal(
    resolveLocalDateTime({ ...gap, disambiguation: 'later' }),
    ms('2026-03-08T07:30:00Z'),
  );
  const fold = { date: '2026-11-01', minute: 90, timeZone: 'America/New_York' };
  assert.throws(() => resolveLocalDateTime(fold), errorCode('AMBIGUOUS_TIME'));
  assert.equal(
    resolveLocalDateTime({ ...fold, disambiguation: 'earlier' }),
    ms('2026-11-01T05:30:00Z'),
  );
  assert.equal(
    resolveLocalDateTime({ ...fold, disambiguation: 'later' }),
    ms('2026-11-01T06:30:00Z'),
  );
});

test('physical days cover half-hour DST, midnight gaps and skipped dates', () => {
  for (const [date, zone, hours] of [
    ['2026-03-08', 'America/New_York', 23],
    ['2026-11-01', 'America/New_York', 25],
    ['2026-10-04', 'Australia/Lord_Howe', 23.5],
    ['2018-11-04', 'America/Sao_Paulo', 23],
    ['2011-12-30', 'Pacific/Apia', 0],
  ]) {
    const day = localDayInterval(date, zone);
    assert.equal(day.endMs - day.startMs, hours * hour);
  }
  const gap = { date: '2026-10-04', minute: 135, timeZone: 'Australia/Lord_Howe' };
  assert.throws(() => resolveLocalDateTime(gap), errorCode('AMBIGUOUS_TIME'));
  assert.equal(
    resolveLocalDateTime({ ...gap, disambiguation: 'later' }) -
      resolveLocalDateTime({ ...gap, disambiguation: 'earlier' }),
    hour / 2,
  );
});

test('physical transition cuts include clock changes inside time windows', () => {
  assert.deepEqual(
    timeZoneTransitionBoundaries(
      localDayInterval('2026-11-01', 'America/New_York'),
      'America/New_York',
    ),
    [ms('2026-11-01T06:00:00Z')],
  );
  assert.deepEqual(
    timeZoneTransitionBoundaries(
      localDayInterval('2026-10-04', 'Australia/Lord_Howe'),
      'Australia/Lord_Howe',
    ),
    [ms('2026-10-03T15:30:00Z')],
  );
  assert.deepEqual(
    timeZoneTransitionBoundaries(localDayInterval('2026-12-07', 'Asia/Bangkok'), 'Asia/Bangkok'),
    [],
  );
  assert.deepEqual(
    timeZoneTransitionBoundaries(
      physical('2026-11-01T05:00:00Z', '2026-11-01T06:00:00Z'),
      'America/New_York',
    ),
    [],
  );
  assert.deepEqual(
    timeZoneTransitionBoundaries(
      physical('2026-11-01T06:00:00Z', '2026-11-01T07:00:00Z'),
      'America/New_York',
    ),
    [],
  );
});

test('calculation context covers local days or weeks before report clipping', () => {
  const period = physical('2026-03-04T17:00:00Z', '2026-03-05T05:00:00Z');
  assert.deepEqual(
    expandCalculationContext({
      period,
      timeZone: 'America/New_York',
      weekStartsOn: 1,
      weekly: false,
    }),
    physical('2026-03-04T05:00:00Z', '2026-03-05T05:00:00Z'),
  );
  const week = expandCalculationContext({
    period,
    timeZone: 'America/New_York',
    weekStartsOn: 1,
    weekly: true,
  });
  assert.deepEqual(week, physical('2026-03-02T05:00:00Z', '2026-03-09T04:00:00Z'));
  assert.equal(week.endMs - week.startMs, 167 * hour);
});

test('fortnightly recurrence retains original anchor and stable identities across query slices', () => {
  const p = pattern();
  const result = expandWorkPattern(p, physical('2026-12-07T00:00:00Z', '2026-12-21T00:00:00Z'));
  assert.deepEqual(
    result.map((item) => item.rosterDate),
    ['2026-12-14'],
  );
  assert.equal(result[0].startMs, ms('2026-12-14T01:00:00Z'));
  assert.equal(result[0].state, 'draft');
  const same = expandWorkPattern(
    { ...p, revision: 9 },
    physical('2026-12-13T00:00:00Z', '2026-12-15T00:00:00Z'),
    'published',
  );
  assert.equal(result[0].id, same[0].id);
  assert.equal(same[0].state, 'published');
  assert.equal('revision' in same[0], false);
  const wednesday = pattern({ anchorDate: '2026-12-02' });
  assert.equal(patternMatchesDate(wednesday, '2026-12-07'), true);
  assert.equal(patternMatchesDate(wednesday, '2026-12-14'), false);
  assert.equal(patternMatchesDate(wednesday, '2026-12-21'), true);
});

test('exclusions and replacements apply before the exclusive untilDate', () => {
  const p = pattern({
    recurrence: { frequency: 'daily', interval: 1 },
    untilDate: '2026-12-05',
    excludedDates: ['2026-12-01'],
    overrides: { '2026-12-02': [segment(600, 720)], '2026-12-03': null },
  });
  const result = expandWorkPattern(p, physical('2026-12-01T00:00:00Z', '2026-12-06T00:00:00Z'));
  assert.deepEqual(
    result.map((item) => item.rosterDate),
    ['2026-12-02', '2026-12-04'],
  );
  assert.equal(result[0].endMs - result[0].startMs, 2 * hour);
  assert.throws(
    () =>
      expandWorkPattern(
        pattern({ overrides: { '2026-12-07': [segment()] } }),
        physical('2026-12-01T00:00:00Z', '2026-12-20T00:00:00Z'),
      ),
    errorCode('INVALID_POLICY'),
  );
});

test('overnight assignments stay whole when the query only intersects the morning', () => {
  const result = expandWorkPattern(
    pattern({ segments: [segment(1320, 360, { endDayOffset: 1 })] }),
    physical('2026-11-30T20:00:00Z', '2026-11-30T22:00:00Z'),
  );
  assert.equal(result.length, 1);
  assert.equal(result[0].rosterDate, '2026-11-30');
  assert.equal(result[0].startMs, ms('2026-11-30T15:00:00Z'));
  assert.equal(result[0].endMs, ms('2026-11-30T23:00:00Z'));
});

test('roster dates remain separate from positive and negative physical day offsets', () => {
  const p = pattern({
    segments: [
      segment(480, 720, { startDayOffset: 1, endDayOffset: 1 }),
      segment(1200, 1320, { startDayOffset: -1, endDayOffset: -1 }),
    ],
  });
  const nextDay = expandWorkPattern(p, physical('2026-12-01T00:00:00Z', '2026-12-01T08:00:00Z'));
  assert.equal(nextDay.length, 1);
  assert.equal(nextDay[0].rosterDate, '2026-11-30');
  assert.equal(nextDay[0].startMs, ms('2026-12-01T01:00:00Z'));
  const previousDay = expandWorkPattern(
    p,
    physical('2026-11-29T12:00:00Z', '2026-11-29T16:00:00Z'),
  );
  assert.equal(previousDay.length, 1);
  assert.equal(previousDay[0].rosterDate, '2026-11-30');
});

test('split segments and breaks retain exact intervals', () => {
  const p = pattern({
    segments: [
      segment(480, 720, {
        breaks: [
          { startMinute: 600, endMinute: 615, startDayOffset: 0, endDayOffset: 0, paid: true },
        ],
      }),
      segment(840, 1080),
    ],
  });
  const result = expandWorkPattern(p, physical('2026-11-30T00:00:00Z', '2026-12-01T00:00:00Z'));
  assert.equal(result.length, 2);
  assert.equal(result[1].startMs - result[0].endMs, 2 * hour);
  assert.deepEqual(result[0].breaks, [
    { startMs: ms('2026-11-30T03:00:00Z'), endMs: ms('2026-11-30T03:15:00Z'), paid: true },
  ]);
  assert.notEqual(result[0].id, result[1].id);
  assert.throws(() => validateLocalSegment(segment(1320, 360)), errorCode('INVALID_RECORD'));
  assert.throws(
    () =>
      validateLocalSegment(
        segment(480, 720, {
          breaks: [
            { startMinute: 600, endMinute: 630, startDayOffset: 0, endDayOffset: 0, paid: true },
            { startMinute: 615, endMinute: 645, startDayOffset: 0, endDayOffset: 0, paid: false },
          ],
        }),
      ),
    errorCode('INVALID_RECORD'),
  );
});

test('patterns reject relevant missing clocks and do not fail for an outside-query occurrence', () => {
  const p = pattern({
    timeZone: 'America/New_York',
    anchorDate: '2026-03-08',
    recurrence: { frequency: 'daily', interval: 1 },
    segments: [segment(150, 240)],
  });
  const query = physical('2026-03-08T00:00:00Z', '2026-03-09T00:00:00Z');
  assert.throws(() => expandWorkPattern(p, query), errorCode('AMBIGUOUS_TIME'));
  const explicit = expandWorkPattern({ ...p, disambiguation: 'later' }, query);
  assert.equal(explicit[0].endMs - explicit[0].startMs, hour / 2);
  const following = expandWorkPattern(p, physical('2026-03-09T04:00:00Z', '2026-03-10T04:00:00Z'));
  assert.deepEqual(
    following.map((item) => item.rosterDate),
    ['2026-03-09'],
  );
});

test('calendar weekdays are explicit and dated overrides take precedence', () => {
  const calendar = {
    id: 'calendar-a',
    scopeId: 'sample',
    revision: 1,
    createdAtMs: 0,
    updatedAtMs: 0,
    week: ['workday', 'rest-day', 'workday', 'workday', 'workday', 'workday', 'rest-day'],
    overrides: { '2026-12-06': { kind: 'holiday', name: 'Sample holiday' } },
  };
  assert.equal(resolveCalendarDay(calendar, '2026-12-06'), 'holiday');
  assert.equal(resolveCalendarDay(calendar, '2026-12-07'), 'rest-day');
  assert.equal(resolveCalendarDay(calendar, '2026-12-13'), 'workday');
});
