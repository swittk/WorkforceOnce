import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { calculateWork, requiredContext } from '../dist/accounting.js';

// Synthetic UTC baseline. Construction, validation and JSON output are untimed.
// Every calendar day is a workday: 08:00–18:00 with an unpaid 12:00–13:00 break.
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FIRST_DAY = Date.parse('2026-12-07T00:00:00Z');
const cases = [
  { people: 10, days: 7 },
  { people: 50, days: 28 },
  { people: 200, days: 28 },
];
const metadata = (id) => ({
  id,
  scopeId: 'benchmark',
  revision: 1,
  createdAtMs: 0,
  updatedAtMs: 0,
});

function workload(people, days) {
  const facts = {
    activities: [],
    calendars: [{ ...metadata('calendar'), week: Array(7).fill('workday'), overrides: {} }],
    policies: [
      {
        ...metadata('policy'),
        dailyThresholdMinutes: 480,
        weeklyThresholdMinutes: 2400,
        weekStartsOn: 1,
        paidBreaks: 'exclude',
        latenessToleranceMinutes: 0,
        windows: [],
      },
    ],
    arrangements: [],
    assignments: [],
    patterns: [],
    events: [],
    records: [],
    exceptions: [],
  };
  const personIds = [];
  for (let person = 0; person < people; person++) {
    const personId = 'person-' + person;
    const engagementId = 'engagement-' + person;
    personIds.push(personId);
    facts.arrangements.push({
      ...metadata('arrangement-' + person),
      personId,
      engagementId,
      effectiveFrom: '2026-01-01',
      timeZone: 'UTC',
      calendarId: 'calendar',
      policyId: 'policy',
      expectation: { kind: 'assignments' },
    });
    for (let day = 0; day < days; day++) {
      const dayStart = FIRST_DAY + day * DAY;
      const startMs = dayStart + 8 * HOUR;
      const endMs = dayStart + 18 * HOUR;
      const breaks = [{ startMs: dayStart + 12 * HOUR, endMs: dayStart + 13 * HOUR, paid: false }];
      const assignmentId = 'assignment-' + person + '-' + day;
      facts.assignments.push({
        ...metadata(assignmentId),
        personId,
        engagementId,
        startMs,
        endMs,
        rosterDate: new Date(dayStart).toISOString().slice(0, 10),
        timeZone: 'UTC',
        kind: 'active',
        breaks,
        classificationCodes: [],
        state: 'published',
      });
      facts.records.push({
        ...metadata('record-' + person + '-' + day),
        personId,
        engagementId,
        startMs,
        endMs,
        kind: 'active',
        breaks,
        classificationCodes: [],
        state: 'current',
        assignmentId,
        assignmentRevision: 1,
        evidence: { kind: 'manual' },
      });
    }
  }
  const query = { startMs: FIRST_DAY, endMs: FIRST_DAY + days * DAY, personIds };
  const context = requiredContext({
    query,
    arrangements: facts.arrangements,
    policies: facts.policies,
  });
  return { facts, query, context };
}

function verify(result, people, days) {
  assert.equal(result.summaries.length, people);
  assert.equal(result.issues.length, 0);
  const weeks = days / 7;
  const expectedPerson = {
    plannedMs: days * 9 * HOUR,
    workedMs: days * 9 * HOUR,
    creditedMs: days * 9 * HOUR,
    regularMs: weeks * 40 * HOUR,
    dailyOvertimeMs: days * HOUR,
    weeklyOvertimeMs: weeks * 16 * HOUR,
    breakMs: days * HOUR,
    paidBreakMs: 0,
    unexplainedMs: 0,
    outsidePlanMs: 0,
  };
  const totals = Object.fromEntries(Object.keys(expectedPerson).map((key) => [key, 0]));
  for (const summary of result.summaries) {
    for (const [key, expected] of Object.entries(expectedPerson)) {
      assert.equal(summary[key], expected, summary.personId + ': ' + key);
      totals[key] += summary[key];
    }
    assert.equal(summary.assignmentCount, days);
    assert.equal(
      summary.workedMs,
      summary.regularMs + summary.dailyOvertimeMs + summary.weeklyOvertimeMs,
    );
  }
  assert.equal(totals.workedMs, people * days * 9 * HOUR);
  assert.equal(result.personSummaries.length, people);
  for (const person of result.personSummaries) {
    assert.equal(person.engagementIds.length, 1);
    assert.equal(person.workedMs, expectedPerson.workedMs);
    assert.equal(person.plannedMs, expectedPerson.plannedMs);
    assert.equal(person.overlappingWorkedMs, 0);
    assert.equal(person.overlappingPlannedMs, 0);
    assert.equal(person.standbyMs, 0);
  }
  return {
    totals,
    conservation: {
      workedEqualsRegularPlusOvertime:
        totals.workedMs === totals.regularMs + totals.dailyOvertimeMs + totals.weeklyOvertimeMs,
      workedEqualsExpectedPhysicalTime: totals.workedMs === people * days * 9 * HOUR,
      plannedEqualsWorked: totals.plannedMs === totals.workedMs,
      creditedEqualsWorked: totals.creditedMs === totals.workedMs,
      unpaidBreaksExcluded: totals.breakMs === people * days * HOUR && totals.paidBreakMs === 0,
    },
  };
}

const results = [];
for (const { people, days } of cases) {
  const input = workload(people, days);
  verify(calculateWork(input), people, days);
  const samplesMs = [];
  let result;
  let validation;
  for (let sample = 0; sample < 3; sample++) {
    const began = performance.now();
    result = calculateWork(input);
    samplesMs.push(performance.now() - began);
    validation = verify(result, people, days);
  }
  const medianMs = [...samplesMs].sort((a, b) => a - b)[1];
  const inputCounts = Object.fromEntries(
    Object.entries(input.facts).map(([table, values]) => [table, values.length]),
  );
  results.push({
    people,
    days,
    inputCounts,
    outputCounts: {
      entries: result.entries.length,
      summaries: result.summaries.length,
      personSummaries: result.personSummaries.length,
      issues: result.issues.length,
    },
    samplesMs: samplesMs.map((value) => Number(value.toFixed(3))),
    medianMs: Number(medianMs.toFixed(3)),
    ...validation,
  });
}
console.log(
  JSON.stringify(
    {
      benchmark: 'calculateWork',
      node: process.version,
      timeZone: 'UTC',
      warmupRunsPerCase: 1,
      measuredRunsPerCase: 3,
      timingIncludes: 'calculateWork only; excludes fixture creation, assertions and serialization',
      results,
    },
    null,
    2,
  ),
);
