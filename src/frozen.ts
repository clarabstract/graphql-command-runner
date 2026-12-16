/** `value` with every object and list in it frozen. For plain data only. */
export function deepFrozen<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  for (const v of Object.values(value)) deepFrozen(v);
  return Object.freeze(value);
}
