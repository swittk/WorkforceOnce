import { WorkforceCommandError, WorkforceError } from './errors.js';
import type { CommandPlan, CommandReceipt, WorkforceStore } from './storage.js';

/** A reused command must have the original authored inputs. */
export function assertCommandKey(receipt: CommandReceipt, payloadKey: string): void {
  const key = receipt.state === 'pending' ? receipt.plan.payloadKey : receipt.payloadKey;
  if (key !== payloadKey)
    throw new WorkforceError('IDEMPOTENCY_CONFLICT', 'Command key has different input.');
}
/** Reject malformed plans before persisting or applying any row. */
export function validateCommandPlan(plan: CommandPlan): void {
  const changed = new Set<string>();
  for (const change of plan.changes) {
    const value = change.value;
    const key = JSON.stringify([change.table, value.id]);
    if (changed.has(key))
      throw new WorkforceError('INVALID_RECORD', 'A command cannot change one entity twice.');
    changed.add(key);
    if (value.scopeId !== plan.scopeId || value.revision !== (change.expectedRevision ?? 0) + 1)
      throw new WorkforceError(
        'INVALID_RECORD',
        'Scope or next revision does not match the change.',
      );
  }
}
/** Resume the saved plan, not a new calculation of the caller's intent. */
export async function resumeCommand(
  store: WorkforceStore,
  receipt: CommandReceipt,
  payloadKey: string,
): Promise<unknown> {
  assertCommandKey(receipt, payloadKey);
  if (receipt.state === 'complete') return receipt.result;
  if (store.guarantee === 'atomic')
    throw new WorkforceError(
      'INVALID_TRANSITION',
      'An atomic store cannot resume a pending optimistic plan.',
    );
  const plan = receipt.plan;
  let confirmed = 0;
  try {
    for (const change of plan.changes) {
      await store.write(plan.scopeId, plan.audit, change);
      confirmed++;
    }
    await store.complete(plan.scopeId, plan.audit.commandId, payloadKey);
    return plan.result;
  } catch (error) {
    // The failed write may already have reached durable storage. The original
    // prepared plan and record history identify it on the next exact retry.
    throw new WorkforceCommandError(plan.audit.commandId, confirmed, plan.changes.length, error);
  }
}
/** Public adapter/command helper; domain facade prepares the same plan internally. */
export async function executeCommand(store: WorkforceStore, plan: CommandPlan): Promise<unknown> {
  validateCommandPlan(plan);
  if (store.guarantee === 'atomic') {
    const receipt = await store.executeAtomic(plan);
    assertCommandKey(receipt, plan.payloadKey);
    return receipt.result;
  }
  return resumeCommand(store, await store.prepare(plan), plan.payloadKey);
}
