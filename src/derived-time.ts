import type { DerivedTimeCode, DayKind, TimeClass, WorkTimePolicy } from './model.js';
import type { CalendarSegment } from './accounting-calendar.js';
import type { ActiveSpans } from './accounting-sweep.js';
import { canonicalKey } from './canonical.js';
import { WorkforceError } from './errors.js';
import { validateOvertimePeriod } from './time.js';
import { compileSelection, matchesSelection, type CompiledSelection } from './overtime-policy.js';

export interface CompiledDerived {
  readonly source: DerivedTimeCode;
  readonly key: string;
  readonly afterMs: number;
  readonly selection?: CompiledSelection;
  readonly dayKinds?: ReadonlySet<DayKind>;
  readonly tiers?: ReadonlySet<string>;
}
export interface DerivedBucket {
  readonly rule: CompiledDerived;
  readonly index: number;
}
/** Validate and compile once; derived labels never feed back into selection. */
export function compileDerived(policy: WorkTimePolicy): readonly CompiledDerived[] {
  const result: CompiledDerived[] = [];
  const names = new Set<string>();
  for (const source of policy.derivedTimeCodes ?? []) {
    const afterMs = (source.afterMinutes ?? 0) * 60_000;
    if (
      !source.code.trim() ||
      names.has(source.code) ||
      afterMs < 0 ||
      !Number.isSafeInteger(afterMs)
    )
      throw new WorkforceError(
        'INVALID_POLICY',
        'Derived time codes need unique nonempty names and exact nonnegative thresholds.',
      );
    names.add(source.code);
    const period = source.period ?? { kind: 'day' };
    if (period.kind !== 'day') validateOvertimePeriod(period);
    const cls = source.select.timeClass;
    if (
      cls !== undefined &&
      cls !== 'overtime' &&
      cls !== 'regular' &&
      cls !== 'unclassified' &&
      cls !== 'daily-overtime' &&
      cls !== 'period-overtime' &&
      cls !== 'designated-overtime'
    )
      throw new WorkforceError('INVALID_POLICY', 'Unknown derived time class.');
    const selection =
      source.select.categories === undefined
        ? undefined
        : compileSelection(source.select.categories);
    const dayKinds = source.select.dayKinds && new Set(source.select.dayKinds);
    if (dayKinds)
      for (const day of dayKinds)
        if (day !== 'workday' && day !== 'rest-day' && day !== 'holiday')
          throw new WorkforceError('INVALID_POLICY', 'Unknown derived day kind.');
    const tiers = source.select.overtimeTiers && new Set(source.select.overtimeTiers);
    if (tiers)
      for (const tier of tiers)
        if (!tier.trim()) throw new WorkforceError('INVALID_POLICY', 'Empty derived tier.');
    result.push({
      source,
      afterMs,
      selection,
      dayKinds,
      tiers,
      key: canonicalKey({
        ...source,
        period,
        afterMinutes: source.afterMinutes ?? 0,
        weekStartsOn: period.kind === 'week' ? policy.weekStartsOn : undefined,
        // Changes to the underlying code attribution can change selected time.
        windows: selection?.codes ? policy.windows : undefined,
      }),
    });
  }
  return result;
}
export function derivedKey(policy: WorkTimePolicy | undefined): string {
  if (!policy?.derivedTimeCodes?.length) return '';
  const keys: string[] = [];
  for (const rule of compileDerived(policy)) keys.push(rule.key);
  return canonicalKey(keys.sort());
}

/** Independent bucket counters. Emit split labels only for configured matches. */
export class DerivedCounter {
  private readonly counted: Float64Array;
  constructor(count: number) {
    this.counted = new Float64Array(count);
  }
  emit(
    from: number,
    to: number,
    metadata: CalendarSegment,
    spans: ActiveSpans,
    category: number,
    timeClass: TimeClass | null,
    tier: string | undefined,
    output: (from: number, to: number, codes?: readonly string[]) => void,
  ): void {
    if (from >= to) return;
    const hits: { start: number; code: string }[] = [];
    for (const { rule, index } of metadata.derived ?? []) {
      const cls = rule.source.select.timeClass;
      if (
        cls !== undefined &&
        (cls === 'overtime'
          ? timeClass === null || !timeClass.endsWith('-overtime')
          : timeClass !== cls)
      )
        continue;
      if (rule.dayKinds && (metadata.dayKind === null || !rule.dayKinds.has(metadata.dayKind)))
        continue;
      if (rule.tiers && (tier === undefined || !rule.tiers.has(tier))) continue;
      if (
        rule.selection &&
        !matchesSelection(rule.selection, category, 1 << category, spans, metadata.codes)
      )
        continue;
      const before = this.counted[index]!;
      this.counted[index] = before + to - from;
      const start = Math.max(from, from + rule.afterMs - before);
      if (start < to) hits.push({ start, code: rule.source.code });
    }
    if (!hits.length) {
      output(from, to);
      return;
    }
    if (hits.length > 1)
      hits.sort((a, b) => a.start - b.start || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0));
    let cursor = from,
      i = 0;
    const codes: string[] = [];
    while (i < hits.length) {
      const edge = hits[i]!.start;
      if (cursor < edge) output(cursor, edge, codes.length ? [...codes] : undefined);
      while (i < hits.length && hits[i]!.start === edge) codes.push(hits[i++]!.code);
      cursor = edge;
    }
    output(cursor, to, codes);
  }
}
