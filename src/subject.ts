import { WorkforceError } from './errors.js';
import type { WorkArrangement } from './model.js';
import type { Session } from './session.js';
import { localDateAt } from './time.js';
import { assertText, assertDate } from './validation.js';

export interface SubjectInput {
  readonly personId: string;
  readonly engagementId?: string;
  readonly timeZone?: string;
}
export interface ResolvedSubject {
  readonly personId: string;
  readonly engagementId: string;
  readonly timeZone: string;
}
export type ArrangementIndex = ReadonlyMap<string, readonly WorkArrangement[]>;
export async function arrangementIndex(
  session: Session,
  people: Iterable<string>,
): Promise<ArrangementIndex> {
  const ids = [...new Set(people)];
  const index = new Map<string, WorkArrangement[]>();
  if (!ids.length) return index;
  for (const row of await session.find('arrangements', { personIds: ids })) {
    let rows = index.get(row.personId);
    if (!rows) {
      rows = [];
      index.set(row.personId, rows);
    }
    rows.push(row);
  }
  return index;
}
/** An inferred engagement must be unambiguous at the work's physical instant or authored date. */
/**
 * Resolve omitted engagement and zone from effective arrangements, then facade defaults. Ambiguous
 * applicable relationships require an explicit choice.
 */
export async function resolveSubject(
  session: Session,
  input: SubjectInput,
  at: number | string,
  index?: ArrangementIndex,
): Promise<ResolvedSubject> {
  assertText(input.personId, 'personId');
  if (input.engagementId !== undefined) assertText(input.engagementId, 'engagementId');
  if (typeof at === 'string') assertDate(at);
  const defaults = session.options;
  let engagementId = input.engagementId;
  let timeZone = input.timeZone;
  if (engagementId === undefined || timeZone === undefined) {
    const rows = index
      ? (index.get(input.personId) ?? [])
      : await session.find('arrangements', { personIds: [input.personId] });
    let applicable: WorkArrangement | undefined;
    for (const row of rows) {
      if (engagementId !== undefined && row.engagementId !== engagementId) continue;
      const date = typeof at === 'string' ? at : localDateAt(at, row.timeZone);
      if (date < row.effectiveFrom || (row.effectiveTo !== undefined && date >= row.effectiveTo))
        continue;
      if (applicable && applicable.engagementId !== row.engagementId)
        throw new WorkforceError(
          'INVALID_RECORD',
          'Multiple engagements apply; select an engagementId.',
        );
      if (applicable && applicable.timeZone !== row.timeZone && timeZone === undefined)
        throw new WorkforceError('INVALID_RECORD', 'Multiple time zones apply; supply a timeZone.');
      applicable = row;
    }
    engagementId ??= applicable?.engagementId;
    timeZone ??= applicable?.timeZone;
  }
  return {
    personId: input.personId,
    engagementId: engagementId ?? defaults.defaultEngagementId ?? 'default',
    timeZone: timeZone ?? defaults.defaultTimeZone ?? 'UTC',
  };
}
