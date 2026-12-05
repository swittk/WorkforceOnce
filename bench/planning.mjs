import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { checkPlanning, resolveLocalDateTime } from '../dist/index.js';

const HOUR = 3600000,
  DAY = 24 * HOUR,
  people = 200,
  days = 28;
const zone = 'Asia/Bangkok',
  anchorDate = '2026-12-07';
const first = resolveLocalDateTime({ date: anchorDate, minute: 0, timeZone: zone });
const personIds = [],
  personTags = [],
  availability = [],
  assignments = [],
  exceptions = [],
  staffing = [];
const recurrent = {
  timeZone: zone,
  anchorDate,
  recurrence: { frequency: 'daily' },
  segments: [{ startMinute: 480, startDayOffset: 0, endMinute: 960, endDayOffset: 0 }],
};
for (let i = 0; i < people; i++) {
  const personId = 'person-' + i,
    site = 'site-' + (i % 4);
  personIds.push(personId);
  personTags.push({ personId, codes: ['trained'] });
  availability.push({ personId, available: [recurrent] });
  for (let d = 0; d < days; d++) {
    const startMs = first + d * DAY + 8 * HOUR,
      endMs = startMs + 8 * HOUR;
    const pause = startMs + (i % 8 < 4 ? 4 : 5) * HOUR;
    assignments.push({
      id: personId + '-' + d,
      personId,
      engagementId: 'default',
      revision: 1,
      startMs,
      endMs,
      kind: 'active',
      locationId: site,
      classificationCodes: ['service'],
      breaks: [{ startMs: pause, endMs: pause + HOUR, paid: false }],
      state: 'published',
    });
  }
}
for (let d = 0; d < days; d++)
  for (let site = 0; site < 4; site++) {
    const startMs = first + d * DAY + 8 * HOUR;
    staffing.push({
      id: site + '-' + d,
      startMs,
      endMs: startMs + 8 * HOUR,
      minimumPeople: 40,
      select: { locationId: 'site-' + site, requiredAssignmentCodes: ['service'] },
      requiredPersonCodes: ['trained'],
    });
  }
const input = {
  personIds,
  startMs: first,
  endMs: first + days * DAY,
  assignments,
  exceptions,
  personTags,
  availability,
  staffing,
};
// Adjacent break periods have identical staffing count and coalesce into
// one two-hour slice; thus one finding per daily location.
function verify(result) {
  assert.equal(result.coverage.length, 4 * days);
  assert.equal(result.findings.length, 4 * days);
  assert.equal(result.inputs.length, people * days);
  for (const c of result.coverage) {
    assert.deepEqual(
      c.slices.map((s) => s.eligiblePeople),
      [50, 25, 50],
    );
    assert.equal(c.slices[1].missingPeople, 15);
    assert.equal(c.slices[1].endMs - c.slices[1].startMs, 2 * HOUR);
  }
}
for (let i = 0; i < 5; i++) verify(checkPlanning(input));
const samples = [];
for (let i = 0; i < 15; i++) {
  const begin = performance.now(),
    result = checkPlanning(input);
  samples.push(performance.now() - begin);
  verify(result);
}
samples.sort((a, b) => a - b);
console.log(
  JSON.stringify(
    {
      people,
      days,
      assignments: assignments.length,
      requirements: staffing.length,
      zone,
      medianMs: samples[samples.length >> 1],
      minMs: samples[0],
      maxMs: samples.at(-1),
    },
    null,
    2,
  ),
);
