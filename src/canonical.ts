/** Exact deterministic key for typed plain command values. Not a cryptographic digest. */
export function canonicalKey(value: unknown): string {
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value);
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) {
    const entries: string[] = [];
    for (const item of value) entries.push(canonicalKey(item));
    return '[' + entries.join(',') + ']';
  }
  const object = value as Record<string, unknown>,
    keys = Object.keys(object).sort(),
    entries: string[] = [];
  for (const key of keys)
    if (object[key] !== undefined)
      entries.push(JSON.stringify(key) + ':' + canonicalKey(object[key]));
  return '{' + entries.join(',') + '}';
}
