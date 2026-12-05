import type { LeaveAccount, LeaveGrant, LeaveUnit, WorkException, LocalDate } from './model.js';
import { WorkforceError } from './errors.js';
import { assertLocalDate, localDateAt, addLocalDays } from './time.js';
import { assertInterval } from './intervals.js';

export const LEAVE_PREFIX = 'workforceonce.leave:';
export function trackedLeaveId(accountId: string, requestId: string): string {
  return LEAVE_PREFIX + JSON.stringify([accountId, requestId]);
}
/** Exact scaled arithmetic: minute balances are millisecond-exact, day balances
 * allow six decimal places. No implicit conversion between them. */
export function leaveScale(unit: LeaveUnit): number {
  return unit === 'days' ? 1_000_000 : 60_000;
}
export function leaveAmount(unit: LeaveUnit, value: number, allowZero = false): number {
  const scale = leaveScale(unit),
    scaled = Math.round(value * scale);
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(scaled) ||
    scaled < 0 ||
    (!allowZero && scaled === 0) ||
    scaled / scale !== value
  )
    throw new WorkforceError(
      'INVALID_RECORD',
      'Leave quantity must be a nonnegative exact amount in the account unit.',
    );
  return scaled;
}
export function sumLeave(a: number, b: number): number {
  const sum = a + b;
  if (!Number.isSafeInteger(sum))
    throw new WorkforceError('LIMIT_EXCEEDED', 'Leave quantity exceeds exact numeric range.');
  return sum;
}
export function validateGrant(grant: LeaveGrant, unit: LeaveUnit, allowZero = false): void {
  if (!grant.id.trim()) throw new WorkforceError('INVALID_RECORD', 'Grant id must not be empty.');
  leaveAmount(unit, grant.quantity, allowZero);
  assertLocalDate(grant.availableFrom);
  if (grant.expiresOn !== undefined) {
    assertLocalDate(grant.expiresOn);
    if (grant.expiresOn <= grant.availableFrom)
      throw new WorkforceError('INVALID_DATE', 'Grant must be valid for a nonempty date range.');
  }
}
export function validateLeaveAccount(account: LeaveAccount): void {
  if (account.unit !== 'days' && account.unit !== 'minutes')
    throw new WorkforceError('INVALID_RECORD', 'Choose days or minutes for the leave account.');
  if (!account.code.trim())
    throw new WorkforceError('INVALID_RECORD', 'Leave code must not be empty.');
  new Intl.DateTimeFormat('en', { timeZone: account.timeZone });
  const ids = new Set<string>();
  for (const grant of account.grants) {
    validateGrant(grant, account.unit, true);
    if (ids.has(grant.id)) throw new WorkforceError('INVALID_RECORD', 'Duplicate leave grant.');
    ids.add(grant.id);
  }
  const claims = new Set<string>();
  for (const claim of account.reservations) {
    if (claims.has(claim.exceptionId))
      throw new WorkforceError('INVALID_RECORD', 'Duplicate leave reservation.');
    claims.add(claim.exceptionId);
    const total = leaveAmount(account.unit, claim.quantity);
    assertLocalDate(claim.startDate);
    assertLocalDate(claim.endDate);
    if (claim.startDate >= claim.endDate)
      throw new WorkforceError('INVALID_DATE', 'Leave reservation date range must be nonempty.');
    let allocated = 0;
    const lots = new Set<string>();
    for (const part of claim.allocations) {
      if (!ids.has(part.grantId) || lots.has(part.grantId))
        throw new WorkforceError('INVALID_RECORD', 'Invalid reservation grant identity.');
      lots.add(part.grantId);
      allocated = sumLeave(allocated, leaveAmount(account.unit, part.quantity));
    }
    if (allocated !== total)
      throw new WorkforceError(
        'INVALID_RECORD',
        'Leave reservation allocation must equal its quantity.',
      );
  }
}
export function leaveUseDates(
  period: WorkException['period'],
  zone: string,
): { startDate: LocalDate; endDate: LocalDate } {
  if (period.kind === 'dates') {
    assertLocalDate(period.startDate);
    assertLocalDate(period.endDate);
    if (period.timeZone !== zone)
      throw new WorkforceError(
        'INVALID_RECORD',
        'Tracked leave dates must use the account time zone.',
      );
    if (period.startDate >= period.endDate)
      throw new WorkforceError('INVALID_DATE', 'Leave date range must be nonempty.');
    return { startDate: period.startDate, endDate: period.endDate };
  }
  assertInterval(period);
  return {
    startDate: localDateAt(period.startMs, zone),
    endDate: addLocalDays(localDateAt(period.endMs - 1, zone), 1),
  };
}
