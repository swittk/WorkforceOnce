import { createWorkforce, createMemoryStore } from '../dist/index.js';

// The application supplies its existing people, qualifications and staffing
// requirements. None of these input facts has to be saved in WorkforceOnce.
const w = createWorkforce({ store: createMemoryStore(), scopeId: 'example', actorId: 'planner' });
const HOUR = 3_600_000,
  startMs = Date.parse('2026-12-07T08:00:00Z'),
  endMs = startMs + 8 * HOUR;
const personIds = ['a', 'b', 'c'];
await w.assignments.createMany({
  commandId: 'plans',
  values: [
    {
      id: 'a',
      personId: 'a',
      startMs,
      endMs,
      locationId: 'site',
      breaks: [{ startMs: startMs + 4 * HOUR, endMs: startMs + 5 * HOUR, paid: false }],
    },
    { id: 'b', personId: 'b', startMs, endMs, locationId: 'site' },
    { id: 'c', personId: 'c', startMs, endMs, locationId: 'site' },
  ],
});
await w.exceptions.record({
  commandId: 'leave',
  id: 'leave',
  personId: 'b',
  type: 'leave',
  paid: true,
  state: 'approved',
  period: { kind: 'interval', startMs: startMs + 6 * HOUR, endMs },
});
const checked = await w.constraints.checkPlanning({
  personIds,
  startMs,
  endMs,
  availability: [
    {
      personId: 'a',
      available: [
        {
          timeZone: 'UTC',
          anchorDate: '2026-12-07',
          recurrence: { frequency: 'weekly', weekdays: [1, 3, 5] },
          segments: [{ startMinute: 480, startDayOffset: 0, endMinute: 960, endDayOffset: 0 }],
        },
      ],
    },
  ],
  personTags: [
    { personId: 'a', codes: ['trained'] },
    { personId: 'b', codes: ['trained'] },
  ],
  staffing: [
    {
      id: 'service',
      startMs,
      endMs,
      minimumPeople: 2,
      select: { locationId: 'site' },
      requiredPersonCodes: ['trained'],
    },
  ],
});
const slices = checked.coverage[0].slices;
if (
  slices.length !== 4 ||
  slices[0].eligiblePeople !== 2 ||
  slices[1].missingPeople !== 1 ||
  slices[2].eligiblePeople !== 2 ||
  slices[3].missingPeople !== 1
)
  throw new Error('Unexpected staffing coverage.');
console.log('Coverage:', slices);
console.log('Findings:', checked.findings);
// This check does not publish, block or allocate shifts. The product decides
// what to do with the findings; it may adjust its own demand or roster.
