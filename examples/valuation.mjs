import { createWorkforce, createMemoryStore } from '../dist/index.js';

// The library measures time; these are illustrative contractual rules,
// not statutory thresholds or an instruction to pay a particular rate.
const w = createWorkforce({
  store: createMemoryStore(),
  scopeId: 'example',
  actorId: 'manager',
  defaultTimeZone: 'UTC',
});
const HOUR = 3_600_000,
  DAY = 24 * HOUR;
const monday = Date.parse('2026-12-07T00:00:00Z');
const policy = await w.policies.create({
  commandId: 'policy',
  id: 'policy',
  periodOvertime: {
    thresholdMinutes: 2400,
    count: [{ category: 'work' }, { category: 'paid-leave', codes: ['annual-leave'] }],
    eligible: [{ category: 'work' }],
    tiers: [{ code: 'first-two', upToMinutes: 120 }, { code: 'remaining' }],
  },
});
await w.arrangements.create({
  commandId: 'arrangement',
  id: 'arrangement',
  personId: 'staff',
  effectiveFrom: '2026-12-07',
  policyId: policy.id,
});
const values = [];
for (let day = 0; day < 4; day++) {
  const startMs = monday + day * DAY + 8 * HOUR;
  values.push({ id: 'shift-' + day, personId: 'staff', startMs, endMs: startMs + 9 * HOUR });
}
await w.attendance.recordMany({ commandId: 'attendance', values });
await w.exceptions.record({
  commandId: 'leave',
  id: 'leave',
  personId: 'staff',
  type: 'leave',
  code: 'annual-leave',
  paid: true,
  state: 'approved',
  period: {
    kind: 'interval',
    startMs: monday + 4 * DAY + 8 * HOUR,
    endMs: monday + 4 * DAY + 16 * HOUR,
  },
});
const query = { personIds: ['staff'], startMs: monday, endMs: monday + 7 * DAY };
const review = await w.reviews.approve({ commandId: 'review', id: 'review', query });
const s = review.snapshot.summaries[0];
if (
  s.workedMs !== 36 * HOUR ||
  s.creditedMs !== 44 * HOUR ||
  s.periodOvertimeMs !== 4 * HOUR ||
  s.workedOvertimeMs !== 4 * HOUR ||
  s.overtimeByTier['first-two'] !== 2 * HOUR ||
  s.overtimeByTier.remaining !== 2 * HOUR
)
  throw new Error('Unexpected valuation quantities.');
console.log({
  workedHours: s.workedMs / HOUR,
  creditedHours: s.creditedMs / HOUR,
  overtimeHours: s.workedOvertimeMs / HOUR,
  tiers: s.overtimeByTier,
});
