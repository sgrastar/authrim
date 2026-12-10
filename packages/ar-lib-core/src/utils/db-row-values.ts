/**
 * Reading integer and 0/1 flag columns the same way on every database.
 *
 * D1 returns an INTEGER column as a number. A PostgreSQL driver returns BIGINT (and COUNT(*)) as a
 * decimal string, or as a bigint when configured to. Read naively, the string "0" is truthy and
 * two strings compare as text, so a flag reads as set and a later time can compare as earlier.
 */

/**
 * An integer column as the number D1 would have returned. Only a decimal string and a bigint are
 * converted; every other value (a number, null, undefined) passes through untouched, so a D1 read
 * is exactly what it was. Never throws.
 */
export function dbInteger<T>(value: T): Exclude<T, bigint> | number {
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && /^-?\d+$/u.test(value)) return Number(value);
  return value as Exclude<T, bigint>;
}

/**
 * A 0/1 flag column as a boolean. A numeric string and a bigint are read by their value, so "0"
 * is false; anything else is read as `Boolean(value)`, which is what a D1 read always did.
 */
export function dbFlag(value: unknown): boolean {
  if (typeof value === 'bigint') return value !== 0n;
  if (typeof value === 'string' && /^-?\d+$/u.test(value)) return Number(value) !== 0;
  return Boolean(value);
}
