export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const MONDAY = Date.parse('2026-12-07T00:00:00Z');
export function at(value) {
  return Date.parse(value.endsWith('Z') || /[+-]\d\d:\d\d$/.test(value) ? value : value + 'Z');
}
export function entity(id) {
  return { id, scopeId: 'example', revision: 1, createdAtMs: 0, updatedAtMs: 0 };
}
export function record(id, startMs, endMs, extra = {}) {
  return {
    ...entity(id),
    personId: 'person-a',
    engagementId: 'engagement-a',
    startMs,
    endMs,
    kind: 'active',
    breaks: [],
    classificationCodes: [],
    evidence: { kind: 'manual' },
    state: 'current',
    ...extra,
  };
}
export function assignment(id, startMs, endMs, extra = {}) {
  return {
    ...entity(id),
    personId: 'person-a',
    engagementId: 'engagement-a',
    startMs,
    endMs,
    rosterDate: new Date(startMs).toISOString().slice(0, 10),
    timeZone: 'UTC',
    kind: 'active',
    breaks: [],
    classificationCodes: [],
    state: 'published',
    ...extra,
  };
}
export function exception(id, startMs, endMs, extra = {}) {
  return {
    ...entity(id),
    personId: 'person-a',
    engagementId: 'engagement-a',
    type: 'leave',
    code: 'leave',
    paid: true,
    period: { kind: 'interval', startMs, endMs },
    state: 'approved',
    ...extra,
  };
}
export function facts(extra = {}, policy = {}, arrangement = {}) {
  return {
    activities: [],
    calendars: [
      {
        ...entity('calendar'),
        week: ['rest-day', 'workday', 'workday', 'workday', 'workday', 'workday', 'rest-day'],
        overrides: {},
      },
    ],
    policies: [
      {
        ...entity('policy'),
        weekStartsOn: 1,
        paidBreaks: 'exclude',
        latenessToleranceMinutes: 0,
        windows: [],
        ...policy,
      },
    ],
    arrangements: [
      {
        ...entity('arrangement'),
        personId: 'person-a',
        engagementId: 'engagement-a',
        effectiveFrom: '2026-01-01',
        timeZone: 'UTC',
        calendarId: 'calendar',
        policyId: 'policy',
        expectation: { kind: 'assignments' },
        ...arrangement,
      },
    ],
    assignments: [],
    patterns: [],
    events: [],
    records: [],
    exceptions: [],
    ...extra,
  };
}
export function query(startMs = MONDAY, endMs = MONDAY + 7 * DAY, extra = {}) {
  return { personIds: ['person-a'], startMs, endMs, ...extra };
}
export function pattern(extra = {}) {
  return {
    ...entity('pattern'),
    personId: 'person-a',
    engagementId: 'engagement-a',
    timeZone: 'UTC',
    anchorDate: '2026-11-30',
    recurrence: { frequency: 'weekly', interval: 2, weekdays: [1] },
    segments: [
      { startMinute: 480, startDayOffset: 0, endMinute: 960, endDayOffset: 0, kind: 'active' },
    ],
    classificationCodes: [],
    excludedDates: [],
    overrides: {},
    disambiguation: 'reject',
    ...extra,
  };
}
