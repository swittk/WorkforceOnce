import { WorkforceError } from './errors.js';
import type {
  BreakInterval,
  CreateInput,
  Interval,
  Table,
  Tables,
  WorkArrangement,
} from './model.js';
import { assertLocalDate } from './time.js';
import { validateLocalSegment, validatePattern } from './planning.js';
import { compileOvertime } from './overtime-policy.js';
import { compileDerived } from './derived-time.js';
import { validateLeaveAccount, LEAVE_PREFIX } from './leave-ledger.js';

export function assertInterval(value: Interval): void {
  if (
    !Number.isSafeInteger(value.startMs) ||
    !Number.isSafeInteger(value.endMs) ||
    value.startMs >= value.endMs
  ) {
    throw new WorkforceError(
      'INVALID_INTERVAL',
      'Expected finite integer milliseconds with start before end.',
    );
  }
}
export function assertDate(value: string): void {
  assertLocalDate(value);
}
export function assertText(value: string, name: string): void {
  if (!value.trim()) throw new WorkforceError('INVALID_RECORD', name + ' must not be empty.');
}
function minutes(value: number, name: string): void {
  if (value < 0 || !Number.isSafeInteger(value * 60000))
    throw new WorkforceError('INVALID_POLICY', name + ' must be a nonnegative exact duration.');
}
export function validateBreaks(
  breaks: readonly BreakInterval[],
  startMs: number,
  endMs: number | null,
): void {
  const sorted = [...breaks].sort((a, b) => a.startMs - b.startMs);
  let previousEnd = startMs;
  for (const item of sorted) {
    assertInterval(item);
    if (
      item.startMs < startMs ||
      (endMs !== null && item.endMs > endMs) ||
      item.startMs < previousEnd
    ) {
      throw new WorkforceError(
        'INVALID_RECORD',
        'Breaks must be disjoint and contained within their record.',
      );
    }
    previousEnd = item.endMs;
  }
}
function timezone(value: string): void {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value }).format(0);
  } catch {
    throw new WorkforceError('INVALID_DATE', 'Unknown time zone.');
  }
}
/** Domain validation at the mutation boundary; adapters supply typed plain data. */
export function validateEntity<K extends Table>(table: K, entity: Tables[K]): void {
  const value = entity as Tables[Table];
  assertText(value.id, 'id');
  assertText(value.scopeId, 'scopeId');
  if ('personId' in value) {
    assertText(value.personId, 'personId');
    assertText(value.engagementId, 'engagementId');
  }
  switch (table) {
    case 'activities': {
      const row = value as Tables['activities'];
      assertText(row.code, 'code');
      assertText(row.name, 'name');
      for (const segment of row.defaultSegments ?? []) validateLocalSegment(segment);
      break;
    }
    case 'calendars': {
      const row = value as Tables['calendars'];
      if (row.week.length !== 7)
        throw new WorkforceError('INVALID_POLICY', 'Calendar must define seven weekdays.');
      for (const day of row.week)
        if (day !== 'workday' && day !== 'rest-day' && day !== 'holiday')
          throw new WorkforceError('INVALID_POLICY', 'Unknown calendar day kind.');
      for (const date of Object.keys(row.overrides)) assertDate(date);
      break;
    }
    case 'policies': {
      const row = value as Tables['policies'];
      if (typeof row.creditPaidBreaks !== 'boolean')
        throw new WorkforceError('INVALID_POLICY', 'creditPaidBreaks must be a boolean.');
      if (!Number.isInteger(row.weekStartsOn) || row.weekStartsOn < 0 || row.weekStartsOn > 6)
        throw new WorkforceError('INVALID_POLICY', 'Week start must be 0 through 6.');
      compileOvertime(row);
      compileDerived(row);
      minutes(row.latenessToleranceMinutes, 'Lateness tolerance');
      const codes = new Set<string>();
      for (const window of row.windows) {
        assertText(window.code, 'Window code');
        if (codes.has(window.code))
          throw new WorkforceError('INVALID_POLICY', 'Window codes must be unique.');
        codes.add(window.code);
        if (
          !Number.isInteger(window.startMinute) ||
          window.startMinute < 0 ||
          window.startMinute >= 1440 ||
          !Number.isInteger(window.endMinute) ||
          window.endMinute < 0 ||
          window.endMinute > 1440
        )
          throw new WorkforceError('INVALID_POLICY', 'Window start must be 0–1439 and end 0–1440.');
        if (window.startMinute === window.endMinute)
          throw new WorkforceError(
            'INVALID_POLICY',
            'A window must have different start and end clocks.',
          );
      }
      break;
    }
    case 'arrangements': {
      const row = value as Tables['arrangements'];
      assertDate(row.effectiveFrom);
      timezone(row.timeZone);
      if (row.effectiveTo !== undefined) {
        assertDate(row.effectiveTo);
        if (row.effectiveTo <= row.effectiveFrom)
          throw new WorkforceError(
            'INVALID_DATE',
            'Effective date range must have positive duration.',
          );
      }
      if (row.weeklyTargetMinutes !== undefined) minutes(row.weeklyTargetMinutes, 'Weekly target');
      break;
    }
    case 'patterns': {
      const row = value as Tables['patterns'];
      timezone(row.timeZone);
      validatePattern(row);
      break;
    }
    case 'assignments': {
      const row = value as Tables['assignments'];
      assertInterval(row);
      assertDate(row.rosterDate);
      timezone(row.timeZone);
      validateBreaks(row.breaks, row.startMs, row.endMs);
      if (row.patternId !== undefined) assertText(row.patternId, 'Pattern identity');
      break;
    }
    case 'records': {
      const row = value as Tables['records'];
      if (!Number.isSafeInteger(row.startMs))
        throw new WorkforceError('INVALID_RECORD', 'Record start must be integer milliseconds.');
      if (row.endMs !== null) assertInterval({ startMs: row.startMs, endMs: row.endMs });
      validateBreaks(row.breaks, row.startMs, row.endMs);
      if (
        row.pendingBreak &&
        (row.endMs !== null ||
          row.pendingBreak.startMs < row.startMs ||
          !Number.isSafeInteger(row.pendingBreak.startMs))
      )
        throw new WorkforceError(
          'INVALID_RECORD',
          'An unfinished break belongs to an open record.',
        );
      if (row.rosterDate !== undefined) assertDate(row.rosterDate);
      if (row.timeZone !== undefined) timezone(row.timeZone);
      break;
    }
    case 'events': {
      const row = value as Tables['events'];
      if (!Number.isSafeInteger(row.atMs))
        throw new WorkforceError('INVALID_RECORD', 'Event timestamp must be integer milliseconds.');
      assertText(row.source.system, 'Source system');
      assertText(row.source.id, 'Source identity');
      break;
    }
    case 'leaveAccounts':
      validateLeaveAccount(value as Tables['leaveAccounts']);
      break;
    case 'exceptions': {
      const row = value as Tables['exceptions'];
      assertText(row.code, 'Exception code');
      if (
        row.id.startsWith(LEAVE_PREFIX) !== Boolean(row.leaveBalance) ||
        (row.leaveBalance && row.type !== 'leave')
      )
        throw new WorkforceError(
          'INVALID_RECORD',
          'Tracked leave identity and account link must agree.',
        );
      if (row.period.kind === 'interval') assertInterval(row.period);
      else {
        assertDate(row.period.startDate);
        assertDate(row.period.endDate);
        timezone(row.period.timeZone);
        if (row.period.endDate <= row.period.startDate)
          throw new WorkforceError('INVALID_DATE', 'Exception date range must be nonempty.');
      }
      if (typeof row.paid !== 'boolean')
        throw new WorkforceError('INVALID_RECORD', 'Choose whether the leave or absence is paid.');
      break;
    }
  }
}

/** Used by facade validation and storage while excluding concurrent writes for this engagement. */
export function assertArrangementDoesNotOverlap(
  row: CreateInput<WorkArrangement>,
  others: Iterable<WorkArrangement>,
): void {
  for (const other of others) {
    if (
      other.id !== row.id &&
      other.personId === row.personId &&
      other.engagementId === row.engagementId &&
      (other.effectiveTo === undefined || row.effectiveFrom < other.effectiveTo) &&
      (row.effectiveTo === undefined || other.effectiveFrom < row.effectiveTo)
    )
      throw new WorkforceError(
        'INVALID_RECORD',
        'Working arrangements for one engagement cannot overlap.',
      );
  }
}
