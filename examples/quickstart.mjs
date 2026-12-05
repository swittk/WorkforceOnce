import { createWorkforce, createMemoryStore, calculationInputKey } from '../dist/index.js';

const workforce = createWorkforce({
  scopeId: 'workspace-a',
  store: createMemoryStore(),
  actorId: 'supervisor',
  defaultTimeZone: 'Asia/Bangkok',
});

// 1. Schedule someone to work.
const plan = await workforce.assignments.create({
  commandId: 'plan-001',
  id: 'assignment-001',
  personId: 'person-a',
  startMs: Date.parse('2026-12-07T08:00:00+07:00'),
  endMs: Date.parse('2026-12-07T17:00:00+07:00'),
  breaks: [
    {
      startMs: Date.parse('2026-12-07T12:00:00+07:00'),
      endMs: Date.parse('2026-12-07T13:00:00+07:00'),
      paid: false,
    },
  ],
});

const published = await workforce.assignments.publish({
  commandId: 'publish-001',
  id: plan.id,
  expectedRevision: plan.revision,
});

// 2. Confirm only after someone verifies the planned shift actually happened.
const actual = await workforce.attendance.confirmAssignment({
  commandId: 'confirm-001',
  assignmentId: published.id,
  expectedAssignmentRevision: published.revision,
});

// 3. Get the calculated quantities for the requested local day.
const query = {
  personIds: ['person-a'],
  startMs: Date.parse('2026-12-07T00:00:00+07:00'),
  endMs: Date.parse('2026-12-08T00:00:00+07:00'),
};
const result = await workforce.time.calculate(query);

console.log(result.summaries[0].workedMs / 3_600_000); // 8

// There is deliberately no calendar or policy configuration in this example.
if (result.summaries[0].unclassifiedMs !== 8 * 3_600_000)
  throw new Error('Unconfigured work must remain unclassified.');
if (result.summaries[0].workedMs !== 8 * 3_600_000)
  throw new Error('Expected eight elapsed worked hours.');
const approved = await workforce.reviews.approve({
  commandId: 'review-001',
  id: 'review-001',
  query,
  expectedInputKey: calculationInputKey(result),
});
if ((await workforce.reviews.status(approved.id)).stale)
  throw new Error('New review must be current.');
if (actual.endMs === null) throw new Error('Expected a closed confirmation.');
await workforce.attendance.correct({
  commandId: 'correct-001',
  id: actual.id,
  expectedRevision: actual.revision,
  value: { endMs: actual.endMs + 30 * 60_000 },
  reason: 'Observed checkout was 30 minutes later',
});
if (!(await workforce.reviews.status(approved.id)).stale)
  throw new Error('Relevant attendance correction must make the review stale.');
