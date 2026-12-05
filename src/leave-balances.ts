import type {
  CommandContext,
  LeaveAccount,
  LeaveGrant,
  LeaveReservation,
  LeaveUnit,
  LocalDate,
  WorkException,
} from './model.js';
import type { Runner, Session } from './session.js';
import { dataOf } from './session.js';
import { readers, insert, type ReadResource } from './resources.js';
import { resolveSubject } from './subject.js';
import { assertText } from './validation.js';
import { WorkforceError } from './errors.js';
import { addLocalDays, assertLocalDate } from './time.js';
import {
  leaveScale,
  leaveAmount,
  sumLeave,
  validateGrant,
  trackedLeaveId,
  leaveUseDates,
} from './leave-ledger.js';

export interface LeaveBalanceInput {
  readonly id: string;
  readonly personId: string;
  readonly engagementId?: string;
  readonly code: string;
  readonly unit: LeaveUnit;
  readonly timeZone?: string;
}
export interface LeaveLotBalance extends LeaveGrant {
  readonly reservedQuantity: number;
  readonly approvedQuantity: number;
  readonly pendingPublicationQuantity: number;
  readonly remainingQuantity: number;
  readonly status: 'future' | 'available' | 'expired';
}
export interface LeaveBalance {
  readonly accountId: string;
  readonly revision: number;
  readonly unit: LeaveUnit;
  readonly date: LocalDate;
  /** Unallocated quantity in grants valid on date, after future reservations too. */
  readonly availableQuantity: number;
  readonly reservedQuantity: number;
  readonly approvedQuantity: number;
  readonly pendingPublicationQuantity: number;
  readonly expiredQuantity: number;
  readonly futureQuantity: number;
  readonly lots: readonly LeaveLotBalance[];
}
type LotUsage = { reserved: number; approved: number; pending: number };
async function readUsage(session: Session, account: LeaveAccount): Promise<Map<string, LotUsage>> {
  const usage = new Map<string, LotUsage>();
  if (!account.reservations.length) return usage;
  const ids: string[] = [];
  for (const reservation of account.reservations) ids.push(reservation.exceptionId);
  const actual = new Map<string, WorkException>();
  for (const exception of await session.find('exceptions', { ids }))
    actual.set(exception.id, exception);
  for (const claim of account.reservations) {
    const exception = actual.get(claim.exceptionId);
    if (exception && (exception.state === 'cancelled' || exception.state === 'rejected')) continue;
    // A missing exception is a conservative pending reservation. A request
    // may have published its account revision but not its exception yet.
    for (const part of claim.allocations) {
      let lot = usage.get(part.grantId);
      if (!lot) {
        lot = { reserved: 0, approved: 0, pending: 0 };
        usage.set(part.grantId, lot);
      }
      const amount = leaveAmount(account.unit, part.quantity);
      if (exception?.state === 'approved') lot.approved = sumLeave(lot.approved, amount);
      else {
        lot.reserved = sumLeave(lot.reserved, amount);
        if (!exception) lot.pending = sumLeave(lot.pending, amount);
      }
    }
  }
  return usage;
}
function used(usage: LotUsage | undefined): number {
  return usage ? sumLeave(usage.reserved, usage.approved) : 0;
}
function remaining(account: LeaveAccount, grant: LeaveGrant, usage: Map<string, LotUsage>): number {
  const value = leaveAmount(account.unit, grant.quantity, true) - used(usage.get(grant.id));
  if (value < 0)
    throw new WorkforceError('INVALID_RECORD', 'Stored leave grants are over-reserved.');
  return value;
}
async function accountAt(
  session: Session,
  id: string,
  expectedRevision: number,
): Promise<LeaveAccount> {
  const account = await session.get('leaveAccounts', id);
  if (account.revision !== expectedRevision)
    throw new WorkforceError('REVISION_CONFLICT', 'Leave account revision changed.');
  return account;
}
function addGrants(
  session: Session,
  account: LeaveAccount,
  grants: readonly LeaveGrant[],
): LeaveAccount {
  const ids = new Set<string>();
  for (const grant of account.grants) ids.add(grant.id);
  for (const grant of grants) {
    validateGrant(grant, account.unit);
    if (ids.has(grant.id))
      throw new WorkforceError('REVISION_CONFLICT', 'Leave grant already exists.');
    ids.add(grant.id);
  }
  return session.revise('leaveAccounts', account, account.revision, {
    ...dataOf(account),
    grants: [...account.grants, ...grants],
  });
}
function monthDate(anchor: LocalDate, offset: number): LocalDate {
  const date = new Date(anchor + 'T00:00:00Z');
  const day = date.getUTCDate();
  date.setUTCDate(1);
  date.setUTCMonth(date.getUTCMonth() + offset);
  const end = new Date(date.getTime());
  end.setUTCMonth(end.getUTCMonth() + 1, 0);
  date.setUTCDate(Math.min(day, end.getUTCDate()));
  const result = date.toISOString().slice(0, 10);
  assertLocalDate(result);
  return result;
}
export type TrackedLeavePeriod =
  | Extract<WorkException['period'], { kind: 'interval' }>
  | Omit<Extract<WorkException['period'], { kind: 'dates' }>, 'timeZone'>;

/** Leave entitlement and reservation lifecycle. Ordinary exceptions do not
 * require an account. All grants/reservations use one row revision per account. */
export function leaveBalanceResource(runner: Runner) {
  return {
    ...readers(runner, 'leaveAccounts'),
    /** Create an explicit unit-specific entitlement bucket for one working relationship. */
    create(input: CommandContext & LeaveBalanceInput) {
      return runner.run('leaveBalances.create', input, async (session) => {
        const { commandId, actorId, ...value } = input;
        const owner = await resolveSubject(session, value, session.atMs);
        return insert(session, 'leaveAccounts', {
          ...value,
          ...owner,
          grants: [],
          reservations: [],
        });
      });
    },
    /** Add a dated grant. Expiry is exclusive and may be omitted. */
    grant(
      input: CommandContext & {
        readonly id: string;
        /** Revision of the leave account the caller read; rejects competing changes to entitlement capacity. */
        readonly expectedRevision: number;
        readonly grant: LeaveGrant;
        readonly reason: string;
      },
    ) {
      return runner.run(
        'leaveBalances.grant',
        input,
        async (session) => {
          assertText(input.reason, 'Reason');
          return addGrants(session, await accountAt(session, input.id, input.expectedRevision), [
            input.grant,
          ]);
        },
        input.reason,
      );
    },
    /** Materialize dated weekly/monthly accrual lots; no background scheduler
     * is needed. Future lots only fund leave occurring within their validity. */
    accrue(
      input: CommandContext & {
        readonly id: string;
        /** Revision of the leave account the caller read; rejects competing changes to entitlement capacity. */
        readonly expectedRevision: number;
        readonly scheduleId: string;
        readonly quantity: number;
        readonly startDate: LocalDate;
        readonly frequency: 'weekly' | 'monthly';
        readonly occurrences: number;
        readonly expiresOn?: LocalDate;
        readonly expiresAfterDays?: number;
        readonly reason: string;
      },
    ) {
      return runner.run(
        'leaveBalances.accrue',
        input,
        async (session) => {
          assertText(input.reason, 'Reason');
          assertText(input.scheduleId, 'Accrual schedule identity');
          const account = await accountAt(session, input.id, input.expectedRevision);
          assertLocalDate(input.startDate);
          leaveAmount(account.unit, input.quantity);
          if (
            !Number.isSafeInteger(input.occurrences) ||
            input.occurrences < 1 ||
            input.occurrences > 366 ||
            (input.frequency !== 'weekly' && input.frequency !== 'monthly')
          )
            throw new WorkforceError(
              'INVALID_RECORD',
              'Accrual needs 1–366 weekly or monthly occurrences.',
            );
          if (
            input.expiresAfterDays !== undefined &&
            (!Number.isSafeInteger(input.expiresAfterDays) ||
              input.expiresAfterDays < 1 ||
              input.expiresOn !== undefined)
          )
            throw new WorkforceError('INVALID_RECORD', 'Choose one accrual expiration rule.');
          const grants: LeaveGrant[] = [];
          for (let i = 0; i < input.occurrences; i++) {
            const availableFrom =
              input.frequency === 'monthly'
                ? monthDate(input.startDate, i)
                : addLocalDays(input.startDate, i * 7);
            const expiresOn =
              input.expiresAfterDays === undefined
                ? input.expiresOn
                : addLocalDays(availableFrom, input.expiresAfterDays);
            grants.push({
              id: JSON.stringify([input.scheduleId, availableFrom]),
              quantity: input.quantity,
              availableFrom,
              ...(expiresOn ? { expiresOn } : {}),
            });
          }
          return addGrants(session, account, grants);
        },
        input.reason,
      );
    },
    /** Replace a grant's quantity without invalidating existing reservations. */
    adjust(
      input: CommandContext & {
        readonly id: string;
        /** Revision of the leave account the caller read; rejects competing changes to entitlement capacity. */
        readonly expectedRevision: number;
        readonly grantId: string;
        readonly quantity: number;
        readonly reason: string;
      },
    ) {
      return runner.run(
        'leaveBalances.adjust',
        input,
        async (session) => {
          assertText(input.reason, 'Reason');
          const account = await accountAt(session, input.id, input.expectedRevision);
          const quantity = leaveAmount(account.unit, input.quantity, true);
          const usage = await readUsage(session, account);
          if (quantity < used(usage.get(input.grantId)))
            throw new WorkforceError(
              'INSUFFICIENT_LEAVE_BALANCE',
              'Adjustment would invalidate reserved leave.',
            );
          let found = false;
          const grants: LeaveGrant[] = [];
          for (const grant of account.grants) {
            if (grant.id === input.grantId) {
              found = true;
              grants.push({ ...grant, quantity: input.quantity });
            } else grants.push(grant);
          }
          if (!found) throw new WorkforceError('NOT_FOUND', 'Leave grant not found.');
          return session.revise('leaveAccounts', account, account.revision, {
            ...dataOf(account),
            grants,
          });
        },
        input.reason,
      );
    },
    /** Transfer unused quantity from an expiring lot into a new dated lot.
     * Both sides change in the same account revision; no duplicate credit. */
    carryForward(
      input: CommandContext & {
        readonly id: string;
        /** Revision of the leave account the caller read; rejects competing changes to entitlement capacity. */
        readonly expectedRevision: number;
        readonly sourceGrantId: string;
        readonly grantId: string;
        readonly availableFrom: LocalDate;
        readonly expiresOn?: LocalDate;
        readonly maximumQuantity?: number;
        readonly reason: string;
      },
    ) {
      return runner.run(
        'leaveBalances.carryForward',
        input,
        async (session) => {
          assertText(input.reason, 'Reason');
          const account = await accountAt(session, input.id, input.expectedRevision);
          const usage = await readUsage(session, account);
          const source = account.grants.find((g) => g.id === input.sourceGrantId);
          if (!source) throw new WorkforceError('NOT_FOUND', 'Source grant not found.');
          assertLocalDate(input.availableFrom);
          if (input.expiresOn !== undefined) {
            assertLocalDate(input.expiresOn);
            if (input.expiresOn <= input.availableFrom)
              throw new WorkforceError('INVALID_DATE', 'Carry-forward validity must be nonempty.');
          }
          if (!source.expiresOn || input.availableFrom < source.expiresOn)
            throw new WorkforceError(
              'INVALID_DATE',
              'Carry-forward must begin on or after the source expiry.',
            );
          assertText(input.grantId, 'Carry-forward grant id');
          if (account.grants.some((g) => g.id === input.grantId))
            throw new WorkforceError('REVISION_CONFLICT', 'Carry-forward grant already exists.');
          const amount = Math.min(
            remaining(account, source, usage),
            input.maximumQuantity === undefined
              ? Infinity
              : leaveAmount(account.unit, input.maximumQuantity, true),
          );
          if (!amount) return account;
          const scale = leaveScale(account.unit);
          const grant: LeaveGrant = {
            id: input.grantId,
            quantity: amount / scale,
            availableFrom: input.availableFrom,
            ...(input.expiresOn === undefined ? {} : { expiresOn: input.expiresOn }),
            carriedFrom: source.id,
          };
          validateGrant(grant, account.unit);
          const grants: LeaveGrant[] = [];
          for (const lot of account.grants)
            grants.push(
              lot.id === source.id
                ? {
                    ...lot,
                    quantity: (leaveAmount(account.unit, lot.quantity, true) - amount) / scale,
                  }
                : lot,
            );
          grants.push(grant);
          return session.revise('leaveAccounts', account, account.revision, {
            ...dataOf(account),
            grants,
          });
        },
        input.reason,
      );
    },
    /** Reserve entitlement and create a normal requested/approved leave exception.
     * Quantity is explicitly in the account unit, independently of elapsed work.
     * Use exceptions.approve/reject/cancel afterward. */
    request(
      input: CommandContext & {
        readonly accountId: string;
        /** Revision of the leave account the caller read; rejects competing changes to entitlement capacity. */
        readonly expectedRevision: number;
        readonly requestId: string;
        readonly quantity: number;
        readonly paid: boolean;
        readonly period: TrackedLeavePeriod;
        readonly state?: 'requested' | 'approved';
      },
    ) {
      return runner.run('leaveBalances.request', input, async (session) => {
        assertText(input.requestId, 'Leave request identity');
        const account = await accountAt(session, input.accountId, input.expectedRevision);
        const amount = leaveAmount(account.unit, input.quantity);
        const period: WorkException['period'] =
          input.period.kind === 'dates'
            ? { ...input.period, timeZone: account.timeZone }
            : input.period;
        const dates = leaveUseDates(period, account.timeZone);
        const exceptionId = trackedLeaveId(account.id, input.requestId);
        if (
          account.reservations.some((r) => r.exceptionId === exceptionId) ||
          (await session.optional('exceptions', exceptionId))
        )
          throw new WorkforceError('REVISION_CONFLICT', 'Leave request identity already exists.');
        const usage = await readUsage(session, account);
        // Earliest-expiring eligible grant first. A lot must cover the full
        // authored leave date range; split requests at entitlement boundaries.
        const eligible: LeaveGrant[] = [];
        for (const grant of account.grants)
          if (
            grant.availableFrom <= dates.startDate &&
            (!grant.expiresOn || grant.expiresOn >= dates.endDate)
          )
            eligible.push(grant);
        eligible.sort((a, b) => {
          const left = a.expiresOn ?? '9999-99-99',
            right = b.expiresOn ?? '9999-99-99';
          return left < right
            ? -1
            : left > right
              ? 1
              : a.availableFrom < b.availableFrom
                ? -1
                : a.availableFrom > b.availableFrom
                  ? 1
                  : a.id < b.id
                    ? -1
                    : a.id > b.id
                      ? 1
                      : 0;
        });
        const allocations: { grantId: string; quantity: number }[] = [];
        let unallocated = amount;
        const scale = leaveScale(account.unit);
        for (const grant of eligible) {
          const take = Math.min(unallocated, remaining(account, grant, usage));
          if (take) {
            allocations.push({ grantId: grant.id, quantity: take / scale });
            unallocated -= take;
          }
          if (!unallocated) break;
        }
        if (unallocated)
          throw new WorkforceError(
            'INSUFFICIENT_LEAVE_BALANCE',
            'Not enough entitlement valid throughout the leave dates.',
          );
        const reservation: LeaveReservation = {
          exceptionId,
          quantity: input.quantity,
          ...dates,
          allocations,
        };
        // Optimistic safety: reserve before publishing the exception. Missing
        // exception remains reserved on interrupted publication; retry same command.
        const revised = session.revise('leaveAccounts', account, account.revision, {
          ...dataOf(account),
          reservations: [...account.reservations, reservation],
        });
        const exception = session.create('exceptions', {
          id: exceptionId,
          personId: account.personId,
          engagementId: account.engagementId,
          code: account.code,
          type: 'leave',
          paid: input.paid,
          period,
          state: input.state ?? 'requested',
          leaveBalance: { accountId: account.id, quantity: input.quantity },
        });
        return { account: revised, exception };
      });
    },
    /** Current reservations and approvals against dated grants as of a use date.
     * This is a current-state projection, not a replay of a historical revision. */
    async balance(input: { readonly id: string; readonly date: LocalDate }): Promise<LeaveBalance> {
      assertLocalDate(input.date);
      const session = runner.session(),
        account = await session.get('leaveAccounts', input.id);
      const usage = await readUsage(session, account),
        scale = leaveScale(account.unit);
      let available = 0,
        reserved = 0,
        approved = 0,
        pending = 0,
        expired = 0,
        future = 0;
      const lots: LeaveLotBalance[] = [];
      for (const grant of account.grants) {
        const value = usage.get(grant.id),
          rest = remaining(account, grant, usage);
        const status =
          input.date < grant.availableFrom
            ? 'future'
            : grant.expiresOn && input.date >= grant.expiresOn
              ? 'expired'
              : 'available';
        if (status === 'available') available = sumLeave(available, rest);
        else if (status === 'future') future = sumLeave(future, rest);
        else expired = sumLeave(expired, rest);
        reserved = sumLeave(reserved, value?.reserved ?? 0);
        approved = sumLeave(approved, value?.approved ?? 0);
        pending = sumLeave(pending, value?.pending ?? 0);
        lots.push({
          ...grant,
          status,
          reservedQuantity: (value?.reserved ?? 0) / scale,
          approvedQuantity: (value?.approved ?? 0) / scale,
          pendingPublicationQuantity: (value?.pending ?? 0) / scale,
          remainingQuantity: rest / scale,
        });
      }
      return {
        accountId: account.id,
        revision: account.revision,
        unit: account.unit,
        date: input.date,
        availableQuantity: available / scale,
        reservedQuantity: reserved / scale,
        approvedQuantity: approved / scale,
        pendingPublicationQuantity: pending / scale,
        expiredQuantity: expired / scale,
        futureQuantity: future / scale,
        lots,
      };
    },
  };
}
export type LeaveBalanceResource = ReadResource<LeaveAccount> &
  ReturnType<typeof leaveBalanceResource>;
