import { createWorkforce, createMemoryStore, resolveLocalDateTime } from '../dist/index.js';
const workforce = createWorkforce({ store: createMemoryStore(), scopeId: 'example' });
let sequence = 0;
const command = () => ({ commandId: 'example-' + ++sequence, actorId: 'supervisor' });
await workforce.calendars.create({
  ...command(),
  id: 'calendar',
  week: ['rest-day', 'workday', 'workday', 'workday', 'workday', 'workday', 'rest-day'],
  overrides: {},
});
await workforce.policies.create({
  ...command(),
  id: 'policy',
  dailyThresholdMinutes: 480,
  weeklyThresholdMinutes: 2400,
  weekStartsOn: 1,
  paidBreaks: 'exclude',
  latenessToleranceMinutes: 5,
  windows: [],
});
await workforce.arrangements.create({
  ...command(),
  id: 'arrangement',
  personId: 'person-a',
  engagementId: 'employment-a',
  effectiveFrom: '2026-01-01',
  timeZone: 'Asia/Bangkok',
  calendarId: 'calendar',
  policyId: 'policy',
  expectation: { kind: 'assignments' },
});
const at = (minute) =>
  resolveLocalDateTime({
    date: '2026-11-02',
    minute,
    timeZone: 'Asia/Bangkok',
    disambiguation: 'reject',
  });
await workforce.assignments.create({
  ...command(),
  id: 'assignment',
  personId: 'person-a',
  engagementId: 'employment-a',
  startMs: at(480),
  endMs: at(1020),
  rosterDate: '2026-11-02',
  timeZone: 'Asia/Bangkok',
  state: 'published',
  breaks: [{ startMs: at(720), endMs: at(780), paid: false }],
});
await workforce.attendance.confirm({
  ...command(),
  id: 'attendance',
  assignmentId: 'assignment',
  expectedAssignmentRevision: 1,
});
const query = {
  personIds: ['person-a'],
  startMs: at(0),
  endMs: resolveLocalDateTime({ date: '2026-11-03', minute: 0, timeZone: 'Asia/Bangkok' }),
};
const approved = await workforce.reviews.approve({ ...command(), id: 'review', query });
const summary = approved.snapshot.summaries[0];
if (
  summary.workedMs !== 8 * 3600000 ||
  summary.creditedMs !== 8 * 3600000 ||
  summary.dailyOvertimeMs !== 0
)
  throw new Error('Example quantity mismatch');
const status = await workforce.reviews.status(approved.id);
if (status.stale) throw new Error('New approval must be current');
console.log(
  JSON.stringify(
    {
      workedHours: summary.workedMs / 3600000,
      creditedHours: summary.creditedMs / 3600000,
      reviewId: approved.id,
      stale: status.stale,
    },
    null,
    2,
  ),
);
