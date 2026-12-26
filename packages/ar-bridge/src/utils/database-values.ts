/** An integer column's value: a PostgreSQL driver returns a BIGINT as a string. */
export function databaseInteger<T extends number | null | undefined>(value: T): T {
  return (typeof value === 'string' ? Number(value) : value) as T;
}
