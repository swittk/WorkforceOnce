import type {
  OvertimePeriod,
  OvertimeRule,
  TimeCategory,
  TimeSelection,
  WorkTimePolicy,
} from './model.js';
import { WorkforceError } from './errors.js';
import { validateOvertimePeriod } from './time.js';
import { canonicalKey } from './canonical.js';
import type { ActiveSpans } from './accounting-sweep.js';

/** Numeric category ordinals shared by compilation, counting and output. */
export const categories = [
  'work',
  'standby',
  'paid-break',
  'unpaid-break',
  'paid-leave',
  'unpaid-leave',
  'paid-absence',
  'unpaid-absence',
] as const;
export const WORK = 0;
export const STANDBY = 1;
export const PAID_BREAK = 2;
export const UNPAID_BREAK = 3;
export const PAID_LEAVE = 4;
export const UNPAID_LEAVE = 5;
export const PAID_ABSENCE = 6;
export const UNPAID_ABSENCE = 7;
const categoryIndices = new Map<TimeCategory, number>();
for (let i = 0; i < categories.length; i++) categoryIndices.set(categories[i]!, i);

export interface CompiledSelection {
  readonly allMask: number;
  readonly mask: number;
  readonly codes?: ReadonlyMap<number, ReadonlySet<string>>;
}
export interface CompiledRule {
  readonly limitMs: number;
  readonly planned: boolean;
  readonly count: CompiledSelection;
  readonly eligible: CompiledSelection;
  readonly countOnlyFirst: boolean;
  readonly tiers?: readonly { readonly code: string; readonly limitMs: number }[];
}
export interface CompiledOvertime {
  readonly daily?: CompiledRule;
  readonly period?: CompiledRule;
  readonly designated?: ReadonlySet<string>;
  readonly designatedTier?: string;
  readonly mask: number;
}
const WORK_SELECTION: CompiledSelection = { allMask: 1, mask: 1 };
function fail(message: string): never {
  throw new WorkforceError('INVALID_POLICY', message);
}
function validateCodes(codes: readonly string[], name: string): Set<string> {
  const result = new Set<string>();
  for (const code of codes) {
    if (typeof code !== 'string' || !code.trim()) fail(name + ' requires nonempty codes.');
    result.add(code);
  }
  if (!result.size) fail(name + ' must select at least one code.');
  return result;
}
export function compileSelection(input: readonly TimeSelection[] | undefined): CompiledSelection {
  if (input === undefined) return WORK_SELECTION;
  let allMask = 0,
    mask = 0;
  const codes = new Map<number, Set<string>>();
  for (const item of input) {
    const index = categoryIndices.get(item.category);
    if (index === undefined) fail('Unknown overtime time category.');
    const bit = 1 << index;
    mask |= bit;
    if (item.codes === undefined) {
      allMask |= bit;
      codes.delete(index);
      continue;
    }
    const values = validateCodes(item.codes, 'Time selection');
    if (allMask & bit) continue;
    let current = codes.get(index);
    if (!current) {
      current = new Set();
      codes.set(index, current);
    }
    for (const value of values) current.add(value);
  }
  return { mask, allMask, codes: codes.size ? codes : undefined };
}
/** Whether every match of the second selection also matches the first. */
function covers(first: CompiledSelection, second: CompiledSelection): boolean {
  if (second.mask & ~first.mask) return false;
  if (second.allMask & ~first.allMask) return false;
  if (second.codes)
    for (const [category, codes] of second.codes) {
      if (first.allMask & (1 << category)) continue;
      const allowed = first.codes?.get(category);
      for (const code of codes) if (!allowed?.has(code)) return false;
    }
  return true;
}
function compileRule(rule: OvertimeRule): CompiledRule {
  const planned = rule.thresholdMinutes === 'planned';
  const limitMs = planned ? Infinity : Number(rule.thresholdMinutes) * 60_000;
  if (
    !planned &&
    (typeof rule.thresholdMinutes !== 'number' || limitMs < 0 || !Number.isSafeInteger(limitMs))
  )
    fail('Overtime threshold must be nonnegative exact minutes or planned.');
  const count = compileSelection(rule.count),
    eligible = compileSelection(rule.eligible);
  // Defaults intersect with count. An explicitly specified eligible selection
  // must not introduce a category/code excluded by the counting selection.
  if (rule.eligible !== undefined && eligible.mask & ~count.mask)
    fail('Overtime-eligible categories must be included in counted categories.');
  if (
    rule.countOnlyOrder !== undefined &&
    rule.countOnlyOrder !== 'first' &&
    rule.countOnlyOrder !== 'chronological'
  )
    fail('Unknown count-only time ordering.');
  const countOnlyFirst = rule.countOnlyOrder !== 'chronological' && !covers(eligible, count);
  let tiers: { code: string; limitMs: number }[] | undefined;
  if (rule.tiers !== undefined) {
    if (!rule.tiers.length) fail('Overtime tiers must not be empty.');
    tiers = [];
    const names = new Set<string>();
    let previous = 0;
    for (let i = 0; i < rule.tiers.length; i++) {
      const tier = rule.tiers[i]!,
        last = i === rule.tiers.length - 1;
      if (typeof tier.code !== 'string' || !tier.code.trim() || names.has(tier.code))
        fail('Overtime tier codes must be unique and nonempty.');
      names.add(tier.code);
      const limit = tier.upToMinutes === undefined ? Infinity : tier.upToMinutes * 60_000;
      if (
        last
          ? tier.upToMinutes !== undefined
          : typeof tier.upToMinutes !== 'number' ||
            !Number.isSafeInteger(limit) ||
            limit <= previous
      )
        fail('Overtime tiers need increasing cumulative limits and an unlimited final tier.');
      tiers.push({ code: tier.code, limitMs: limit });
      previous = limit;
    }
  }
  return { limitMs, planned, count, eligible, countOnlyFirst, tiers };
}
/** Compile only once per policy per calculation. No rule traversal for ordinary slices. */
export function compileOvertime(policy: WorkTimePolicy): CompiledOvertime {
  validateOvertimePeriod(policy.periodOvertime?.period);
  const daily = policy.dailyOvertime && compileRule(policy.dailyOvertime);
  const period = policy.periodOvertime && compileRule(policy.periodOvertime);
  const designated =
    policy.designatedOvertime &&
    validateCodes(policy.designatedOvertime.codes, 'Designated overtime');
  const designatedTier = policy.designatedOvertime?.tierCode;
  if (
    designatedTier !== undefined &&
    (typeof designatedTier !== 'string' || !designatedTier.trim())
  )
    fail('Designated overtime tier must be nonempty.');
  return {
    daily,
    period,
    designated,
    designatedTier,
    mask: (daily?.count.mask ?? 0) | (period?.count.mask ?? 0) | (designated ? 1 : 0),
  };
}
export function sourceMatches(codes: ReadonlySet<string>, spans: ActiveSpans): boolean {
  if (spans.size === 1) {
    const source = spans.first!.source;
    if ('code' in source) return codes.has(source.code);
    for (const code of source.classificationCodes) if (codes.has(code)) return true;
    return false;
  }
  for (const span of spans) {
    const source = span.source;
    if ('code' in source) {
      if (codes.has(source.code)) return true;
    } else for (const code of source.classificationCodes) if (codes.has(code)) return true;
  }
  return false;
}
export function matchesSelection(
  selection: CompiledSelection,
  category: number,
  bit: number,
  spans: ActiveSpans,
  labels: readonly string[],
): boolean {
  if (selection.allMask & bit) return true;
  if (!(selection.mask & bit)) return false;
  const codes = selection.codes?.get(category);
  if (!codes) return false;
  for (const code of labels) if (codes.has(code)) return true;
  return sourceMatches(codes, spans);
}
function selectionKey(selection: CompiledSelection) {
  const codes: { category: number; codes: string[] }[] = [];
  if (selection.codes)
    for (const [category, values] of selection.codes)
      codes.push({ category, codes: [...values].sort() });
  codes.sort((a, b) => a.category - b.category);
  return { allMask: selection.allMask, mask: selection.mask, codes };
}
/** Used to detect conflicting policies within one longer counting period. */
export function periodRuleKey(
  policy: WorkTimePolicy | undefined,
  prepared?: CompiledRule,
): string | undefined {
  if (!policy?.periodOvertime) return;
  const rule = policy.periodOvertime,
    compiled = prepared ?? compileRule(rule);
  const period = rule.period ?? { kind: 'week' };
  const designated = policy.designatedOvertime;
  return canonicalKey({
    threshold: rule.thresholdMinutes,
    period,
    count: selectionKey(compiled.count),
    eligible: selectionKey(compiled.eligible),
    countOnlyFirst: compiled.countOnlyFirst,
    tiers: compiled.tiers,
    weekStartsOn: period.kind === 'week' ? policy.weekStartsOn : undefined,
    designatedOvertime: designated
      ? { codes: [...new Set(designated.codes)].sort(), tierCode: designated.tierCode }
      : undefined,
    windows: compiled.count.codes || compiled.eligible.codes ? policy.windows : undefined,
  });
}
