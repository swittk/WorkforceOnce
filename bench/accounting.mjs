import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { calculateWork, calculatePreparedWork, requiredContext } from '../dist/accounting.js';
import { prepareAccountingContext, assignmentContext } from '../dist/accounting-context.js';
import { addLocalDays, resolveLocalDateTime } from '../dist/time.js';

// Synthetic UTC and Bangkok workloads. Construction, assertions and serialization are untimed.
// Every calendar day is a workday: 08:00–18:00 with an unpaid 12:00–13:00 break.
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const FIRST_DATE = '2026-12-07';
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

function workload(people, days, zone) {
  const firstDay = resolveLocalDateTime({ date: FIRST_DATE, minute: 0, timeZone: zone });
  // These two zones have no offset transition in the benchmark period.
  const dates = [];
  for (let d = 0; d < days; d++) dates.push(addLocalDays(FIRST_DATE, d));
  const facts = {
    activities: [],
    calendars: [{ ...metadata('calendar'), week: Array(7).fill('workday'), overrides: {} }],
    policies: [
      {
        ...metadata('policy'),
        dailyOvertime: { thresholdMinutes: 480 },
        periodOvertime: { thresholdMinutes: 2400 },
        weekStartsOn: 1,
        creditPaidBreaks: false,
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
      timeZone: zone,
      calendarId: 'calendar',
      policyId: 'policy',
    });
    for (let day = 0; day < days; day++) {
      const dayStart = firstDay + day * DAY;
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
        rosterDate: dates[day],
        timeZone: zone,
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
  const query = { startMs: firstDay, endMs: firstDay + days * DAY, personIds };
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
    plannedWorkMs: days * 9 * HOUR,
    plannedStandbyMs: 0,
    workedMs: days * 9 * HOUR,
    creditedMs: days * 9 * HOUR,
    regularMs: weeks * 40 * HOUR,
    dailyOvertimeMs: days * HOUR,
    periodOvertimeMs: weeks * 16 * HOUR,
    designatedOvertimeMs: 0,
    workedOvertimeMs: (days + weeks * 16) * HOUR,
    overtimeMs: (days + weeks * 16) * HOUR,
    breakMs: days * HOUR,
    paidBreakMs: 0,
    creditedBreakMs: 0,
    disputedBreakMs: 0,
    paidAbsenceMs: 0,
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
    assert.equal(summary.attendedDutyCount, days);
    assert.equal(summary.workedDutyCount, days);
    assert.equal(summary.overtimeByCategory.work, expectedPerson.workedOvertimeMs);
    assert.equal(
      summary.workedMs,
      summary.regularMs + summary.workedOvertimeMs + summary.unclassifiedMs,
    );
  }
  assert.equal(totals.workedMs, people * days * 9 * HOUR);
  assert.equal(result.personSummaries.length, people);
  for (const person of result.personSummaries) {
    assert.equal(person.engagementIds.length, 1);
    assert.equal(person.workedMs, expectedPerson.workedMs);
    assert.equal(person.plannedWorkMs, expectedPerson.plannedWorkMs);
    assert.equal(person.plannedStandbyMs, 0);
    assert.equal(person.overlappingWorkedMs, 0);
    assert.equal(person.overlappingPlannedWorkMs, 0);
    assert.equal(person.standbyMs, 0);
  }
  return {
    totals,
    conservation: {
      workedEqualsRegularPlusOvertime:
        totals.workedMs === totals.regularMs + totals.dailyOvertimeMs + totals.periodOvertimeMs,
      workedEqualsExpectedPhysicalTime: totals.workedMs === people * days * 9 * HOUR,
      plannedEqualsWorked: totals.plannedWorkMs === totals.workedMs,
      creditedEqualsWorked: totals.creditedMs === totals.workedMs,
      unpaidBreaksExcluded: totals.breakMs === people * days * HOUR && totals.paidBreakMs === 0,
    },
  };
}

function calculateSummary(input, quantitiesOnly = false) {
  const plan = prepareAccountingContext({
    query: input.query,
    arrangements: input.facts.arrangements,
    policies: input.facts.policies,
  });
  return calculatePreparedWork(
    input.facts,
    plan,
    assignmentContext(plan, input.facts.exceptions),
    false,
    quantitiesOnly,
  );
}
const results = [];
const samples = 7;
for (const zone of ['UTC', 'Asia/Bangkok']) {
  for (const { people, days } of cases) {
    const input = workload(people, days, zone);
    const full = calculateWork(input);
    const summary = calculateSummary(input);
    const validation = verify(full, people, days);
    assert.deepEqual(summary, { ...full, entries: [] });
    assert.deepEqual(calculateSummary(input, true), {
      ...full,
      entries: [],
      issues: [],
      inputs: [],
    });
    const samplesMs = [];
    const summarySamplesMs = [];
    const quantitySamplesMs = [];
    for (let sample = 0; sample < samples; sample++) {
      let began = performance.now();
      const detailed = calculateWork(input);
      samplesMs.push(performance.now() - began);
      began = performance.now();
      const summarized = calculateSummary(input);
      summarySamplesMs.push(performance.now() - began);
      began = performance.now();
      const quantities = calculateSummary(input, true);
      quantitySamplesMs.push(performance.now() - began);
      assert.deepEqual(quantities, { ...detailed, entries: [], issues: [], inputs: [] });
      assert.deepEqual(summarized, { ...detailed, entries: [] });
      verify(detailed, people, days);
    }
    const median = (values) =>
      Number([...values].sort((a, b) => a - b)[values.length >> 1].toFixed(3));
    const inputCounts = Object.fromEntries(
      Object.entries(input.facts).map(([table, values]) => [table, values.length]),
    );
    results.push({
      people,
      days,
      timeZone: zone,
      inputCounts,
      outputCounts: {
        entries: full.entries.length,
        summaries: full.summaries.length,
        personSummaries: full.personSummaries.length,
        issues: full.issues.length,
      },
      samplesMs: samplesMs.map((value) => Number(value.toFixed(3))),
      summarySamplesMs: summarySamplesMs.map((value) => Number(value.toFixed(3))),
      medianMs: median(samplesMs),
      summaryMedianMs: median(summarySamplesMs),
      quantitySamplesMs: quantitySamplesMs.map((value) => Number(value.toFixed(3))),
      quantityMedianMs: median(quantitySamplesMs),
      ...validation,
    });
  }
}
console.log(
  JSON.stringify(
    {
      benchmark: 'full, summary with diagnostics, and quantity-only accounting',
      node: process.version,
      warmupRunsPerCase: 1,
      measuredRunsPerCase: samples,
      timingIncludes:
        'fresh accounting context and calculation; excludes fixture creation, assertions and serialization',
      results,
    },
    null,
    2,
  ),
);
